const { khataRepository, customerRepository } = require('../repositories');
const { AppError } = require('../errors/app-error');
const { validateString, validateOptionalString, validateDate, validateEnum } = require('../validation');
const { VALID_PAYMENT_METHODS } = require('../validation/schemas');
const audit = require('../logging/audit');
const TransactionManager = require('../database/transaction_manager');

const MAX_AMOUNT = 999999999;
const MAX_UNDO_STACK = 50;

function round2(n) {
  return Math.round((Number(n) || 0) * 100) / 100;
}

function todayISO() {
  return new Date().toISOString().split('T')[0];
}

function insertRowWithId(txDb, table, row) {
  const cols = Object.keys(row);
  if (cols.length === 0) return;
  const placeholders = cols.map(() => '?').join(', ');
  txDb.prepare(`INSERT OR REPLACE INTO ${table} (${cols.join(', ')}) VALUES (${placeholders})`)
    .run(...cols.map(c => row[c]));
}

class KhataService {
  constructor() {
    this._historyByCustomer = new Map();
    this._lastDbRef = null;
  }

  _ensureHistoryStore(db) {
    if (this._lastDbRef !== db) {
      this._historyByCustomer = new Map();
      this._lastDbRef = db;
    }
  }

  _getCustomerHistory(db, customerId) {
    this._ensureHistoryStore(db);
    const key = Number(customerId);
    if (!this._historyByCustomer.has(key)) {
      this._historyByCustomer.set(key, { undo: [], redo: [] });
    }
    return this._historyByCustomer.get(key);
  }

  _discoverRelatedIds(db, customerId, extraBillIds = [], extraProductIds = []) {
    const billIdSet = new Set(extraBillIds.filter(Boolean).map(Number));
    const productIdSet = new Set(extraProductIds.filter(Boolean).map(Number));

    const ktBills = db.prepare(
      'SELECT DISTINCT bill_id FROM khata_transactions WHERE customer_id = ? AND bill_id IS NOT NULL'
    ).all(customerId);
    for (const r of ktBills) billIdSet.add(Number(r.bill_id));

    const paBills = db.prepare(`
      SELECT DISTINCT pa.bill_id
      FROM payment_allocations pa
      JOIN payments p ON p.id = pa.payment_id
      WHERE p.customer_id = ? AND pa.bill_id IS NOT NULL
    `).all(customerId);
    for (const r of paBills) billIdSet.add(Number(r.bill_id));

    const billIds = Array.from(billIdSet);
    if (billIds.length > 0) {
      const ph = billIds.map(() => '?').join(',');
      const items = db.prepare(
        `SELECT DISTINCT product_id FROM bill_items WHERE bill_id IN (${ph}) AND item_type = 'inventory' AND product_id IS NOT NULL`
      ).all(...billIds);
      for (const r of items) productIdSet.add(Number(r.product_id));
    }

    return { billIds, productIds: Array.from(productIdSet) };
  }

  captureCustomerSnapshot(db, customerId, related = {}) {
    const cid = Number(customerId);
    const { billIds, productIds } = this._discoverRelatedIds(
      db,
      cid,
      related.billIds || [],
      related.productIds || []
    );

    const khataRows = db.prepare('SELECT * FROM khata_transactions WHERE customer_id = ? ORDER BY id ASC').all(cid);
    const paymentRows = db.prepare('SELECT * FROM payments WHERE customer_id = ? ORDER BY id ASC').all(cid);
    const paymentIds = paymentRows.map(p => p.id);

    let allocationRows = [];
    let commLogPaymentRefs = [];
    if (paymentIds.length > 0) {
      const ph = paymentIds.map(() => '?').join(',');
      allocationRows = db.prepare(`SELECT * FROM payment_allocations WHERE payment_id IN (${ph}) ORDER BY id ASC`).all(...paymentIds);
      commLogPaymentRefs = db.prepare(`SELECT id, payment_id FROM communication_logs WHERE payment_id IN (${ph})`).all(...paymentIds);
    }

    let bills = [];
    let inventoryMovements = [];
    if (billIds.length > 0) {
      const ph = billIds.map(() => '?').join(',');
      bills = db.prepare(
        `SELECT id, paid_amount, balance_amount, payment_status, status, cancellation_reason, updated_at FROM bills WHERE id IN (${ph})`
      ).all(...billIds);
      inventoryMovements = db.prepare(
        `SELECT * FROM inventory_movements WHERE bill_id IN (${ph}) ORDER BY id ASC`
      ).all(...billIds);
    }

    let products = [];
    if (productIds.length > 0) {
      const ph = productIds.map(() => '?').join(',');
      products = db.prepare(
        `SELECT id, quantity_in_stock, updated_at FROM products WHERE id IN (${ph})`
      ).all(...productIds);
    }

    return {
      customerId: cid,
      billIds,
      productIds,
      khataRows,
      paymentRows,
      allocationRows,
      commLogPaymentRefs,
      bills,
      inventoryMovements,
      products
    };
  }

  _applySnapshot(txDb, target, other) {
    const cid = target.customerId;
    const allBillIds = Array.from(new Set([...(target.billIds || []), ...(other.billIds || [])]));
    const allPaymentIds = Array.from(new Set([
      ...(target.paymentRows || []).map(p => p.id),
      ...(other.paymentRows || []).map(p => p.id)
    ]));
    const allCommLogRefs = new Map();
    for (const ref of [...(other.commLogPaymentRefs || []), ...(target.commLogPaymentRefs || [])]) {
      allCommLogRefs.set(ref.id, null);
    }
    for (const ref of (target.commLogPaymentRefs || [])) {
      allCommLogRefs.set(ref.id, ref.payment_id);
    }

    // 1. Delete children before parents (FK-safe)
    if (allCommLogRefs.size > 0) {
      for (const logId of allCommLogRefs.keys()) {
        txDb.prepare('UPDATE communication_logs SET payment_id = NULL WHERE id = ?').run(logId);
      }
    }
    if (allPaymentIds.length > 0) {
      const ph = allPaymentIds.map(() => '?').join(',');
      txDb.prepare(`DELETE FROM payment_allocations WHERE payment_id IN (${ph})`).run(...allPaymentIds);
    }
    txDb.prepare('DELETE FROM khata_transactions WHERE customer_id = ?').run(cid);
    if (allBillIds.length > 0) {
      const ph = allBillIds.map(() => '?').join(',');
      txDb.prepare(`DELETE FROM inventory_movements WHERE bill_id IN (${ph})`).run(...allBillIds);
    }
    txDb.prepare('DELETE FROM payments WHERE customer_id = ?').run(cid);

    // 2. Restore parents before children (FK-safe)
    for (const row of (target.paymentRows || [])) {
      insertRowWithId(txDb, 'payments', row);
    }
    for (const b of (target.bills || [])) {
      txDb.prepare(
        `UPDATE bills SET paid_amount = ?, balance_amount = ?, payment_status = ?, status = ?, cancellation_reason = ?, updated_at = ? WHERE id = ?`
      ).run(b.paid_amount, b.balance_amount, b.payment_status, b.status, b.cancellation_reason, b.updated_at, b.id);
    }
    for (const p of (target.products || [])) {
      txDb.prepare('UPDATE products SET quantity_in_stock = ?, updated_at = ? WHERE id = ?')
        .run(p.quantity_in_stock, p.updated_at, p.id);
    }
    for (const row of (target.allocationRows || [])) {
      insertRowWithId(txDb, 'payment_allocations', row);
    }
    for (const row of (target.inventoryMovements || [])) {
      insertRowWithId(txDb, 'inventory_movements', row);
    }
    for (const row of (target.khataRows || [])) {
      insertRowWithId(txDb, 'khata_transactions', row);
    }
    for (const [logId, paymentId] of allCommLogRefs.entries()) {
      txDb.prepare('UPDATE communication_logs SET payment_id = ? WHERE id = ?').run(paymentId, logId);
    }
  }

  pushUndoSnapshot(db, customerId, label, before, after) {
    const history = this._getCustomerHistory(db, customerId);
    history.undo.push({
      label,
      timestamp: new Date().toISOString(),
      before,
      after
    });
    if (history.undo.length > MAX_UNDO_STACK) {
      history.undo.shift();
    }
    history.redo = [];
  }

  getUndoRedoStatus(customerId) {
    const db = khataRepository.getDb();
    if (!customerId) {
      return { canUndo: false, canRedo: false, undoCount: 0, redoCount: 0, lastUndoLabel: null, lastRedoLabel: null };
    }
    const history = this._getCustomerHistory(db, customerId);
    const lastUndo = history.undo[history.undo.length - 1] || null;
    const lastRedo = history.redo[history.redo.length - 1] || null;
    return {
      canUndo: history.undo.length > 0,
      canRedo: history.redo.length > 0,
      undoCount: history.undo.length,
      redoCount: history.redo.length,
      lastUndoLabel: lastUndo ? lastUndo.label : null,
      lastRedoLabel: lastRedo ? lastRedo.label : null
    };
  }

  undo(customerId, userId) {
    const db = khataRepository.getDb();
    const history = this._getCustomerHistory(db, customerId);
    if (history.undo.length === 0) {
      throw AppError.validation('Nothing to undo for this customer');
    }
    const entry = history.undo[history.undo.length - 1];
    TransactionManager.execute((txDb) => {
      this._applySnapshot(txDb, entry.before, entry.after);
    });
    history.undo.pop();
    history.redo.push(entry);
    audit.log(userId, 'KHATA_UNDO', 'khata_transactions', customerId, `Undid: ${entry.label}`);
    return {
      undone: true,
      label: entry.label,
      balance: khataRepository.getCurrentBalance(customerId),
      ...this.getUndoRedoStatus(customerId)
    };
  }

  redo(customerId, userId) {
    const db = khataRepository.getDb();
    const history = this._getCustomerHistory(db, customerId);
    if (history.redo.length === 0) {
      throw AppError.validation('Nothing to redo for this customer');
    }
    const entry = history.redo[history.redo.length - 1];
    TransactionManager.execute((txDb) => {
      this._applySnapshot(txDb, entry.after, entry.before);
    });
    history.redo.pop();
    history.undo.push(entry);
    audit.log(userId, 'KHATA_REDO', 'khata_transactions', customerId, `Redid: ${entry.label}`);
    return {
      redone: true,
      label: entry.label,
      balance: khataRepository.getCurrentBalance(customerId),
      ...this.getUndoRedoStatus(customerId)
    };
  }

  _requireCustomer(customerId) {
    const customer = customerRepository.findById(customerId);
    if (!customer || customer.is_deleted) {
      throw AppError.notFound('Customer');
    }
    return customer;
  }

  _getAvailableDeposit(db, customerId) {
    const row = db.prepare(`
      SELECT COALESCE(SUM(
        CASE
          WHEN transaction_type = 'deposit' THEN credit
          WHEN transaction_type = 'refund' THEN -debit
          ELSE 0
        END
      ), 0) as available_deposit
      FROM khata_transactions
      WHERE customer_id = ?
    `).get(customerId);
    return round2(row ? row.available_deposit : 0);
  }

  getCustomerKhata(customerId) {
    this._requireCustomer(customerId);
    return khataRepository.getCustomerKhata(customerId);
  }

  getCurrentBalance(customerId) {
    return khataRepository.getCurrentBalance(customerId);
  }

  getOutstandingCustomers() {
    return khataRepository.getOutstandingCustomers();
  }

  getAllCustomersWithBalance() {
    return khataRepository.getAllCustomersWithBalance();
  }

  search(query) {
    return khataRepository.search(query);
  }

  recordPayment(customerId, amount, userId, paymentId = null, notes = null, options = {}) {
    this._requireCustomer(customerId);
    const amt = round2(parseFloat(amount));
    if (isNaN(amt) || amt <= 0) {
      throw AppError.validation('Payment amount must be a positive number');
    }
    if (amt > MAX_AMOUNT) {
      throw AppError.validation('Payment amount exceeds maximum value');
    }
    const txDate = options.transactionDate ? validateDate(options.transactionDate, 'Transaction date') : todayISO();
    const db = khataRepository.getDb();
    const before = this.captureCustomerSnapshot(db, customerId);

    const currentBalance = khataRepository.getCurrentBalance(customerId);
    const newBalance = round2(currentBalance - amt);

    const created = khataRepository.create({
      customer_id: customerId,
      transaction_date: txDate,
      transaction_type: 'payment',
      debit: 0,
      credit: amt,
      balance: newBalance,
      payment_id: paymentId || null,
      bill_id: options.billId || null,
      notes: notes || 'Payment received',
      user_id: userId
    });

    const after = this.captureCustomerSnapshot(db, customerId);
    this.pushUndoSnapshot(db, customerId, `Payment ₹${amt.toFixed(2)}`, before, after);
    return created;
  }

  recordBill(customerId, billAmount, billId, userId, options = {}) {
    this._requireCustomer(customerId);
    const amt = round2(parseFloat(billAmount));
    if (isNaN(amt) || amt < 0) {
      throw AppError.validation('Bill amount must be a non-negative number');
    }
    if (amt > MAX_AMOUNT) {
      throw AppError.validation('Bill amount exceeds maximum value');
    }
    const txDate = options.transactionDate ? validateDate(options.transactionDate, 'Transaction date') : todayISO();
    const currentBalance = khataRepository.getCurrentBalance(customerId);
    const newBalance = round2(currentBalance + amt);

    return khataRepository.create({
      customer_id: customerId,
      transaction_date: txDate,
      transaction_type: 'bill',
      debit: amt,
      credit: 0,
      balance: newBalance,
      bill_id: billId,
      notes: options.notes || 'Bill created',
      user_id: userId
    });
  }

  recordOpeningBalance(customerId, amount, userId, notes = null, transactionDate = null) {
    const customer = this._requireCustomer(customerId);
    const rawAmount = parseFloat(amount);
    if (isNaN(rawAmount) || rawAmount === 0) {
      throw AppError.validation('Opening balance amount must be a non-zero number');
    }
    if (Math.abs(rawAmount) > MAX_AMOUNT) {
      throw AppError.validation('Opening balance amount exceeds maximum value');
    }
    const openingAmount = round2(rawAmount);
    const txDate = transactionDate ? validateDate(transactionDate, 'Transaction date') : todayISO();

    const db = khataRepository.getDb();
    const existingOpening = db.prepare(
      "SELECT id FROM khata_transactions WHERE customer_id = ? AND transaction_type = 'opening_balance' LIMIT 1"
    ).get(customerId);
    if (existingOpening) {
      throw AppError.validation('Opening balance already exists for this customer. Please edit the existing Opening Balance entry or add an Adjustment.');
    }

    const before = this.captureCustomerSnapshot(db, customerId);
    const currentBalance = khataRepository.getCurrentBalance(customerId);
    const newBalance = round2(currentBalance + openingAmount);
    const cleanNotes = validateOptionalString(notes, 500) || (currentBalance === 0 ? 'Opening balance' : 'Previous dues adjustment');

    const result = khataRepository.create({
      customer_id: customerId,
      transaction_date: txDate,
      transaction_type: 'opening_balance',
      debit: openingAmount > 0 ? openingAmount : 0,
      credit: openingAmount < 0 ? Math.abs(openingAmount) : 0,
      balance: newBalance,
      notes: cleanNotes,
      user_id: userId,
      data_source: currentBalance === 0 ? 'migrated' : 'live'
    });

    const after = this.captureCustomerSnapshot(db, customerId);
    this.pushUndoSnapshot(db, customerId, `Opening Balance ₹${openingAmount.toFixed(2)}`, before, after);
    audit.log(userId, 'KHATA_OPENING_BALANCE', 'khata_transactions', result.id,
      `Opening balance of ₹${openingAmount.toFixed(2)} recorded for ${customer.name}`);

    return khataRepository.findById(result.id);
  }

  adjust(customerId, data = {}, userId) {
    const customer = this._requireCustomer(customerId);
    const rawAmount = parseFloat(data.amount);
    if (isNaN(rawAmount) || rawAmount === 0) {
      throw AppError.validation('Adjustment amount must be a non-zero number');
    }
    if (Math.abs(rawAmount) > MAX_AMOUNT) {
      throw AppError.validation('Adjustment amount exceeds maximum value');
    }
    const adjustmentAmount = round2(rawAmount);
    const notes = validateString(data.notes || 'Manual adjustment', 'Notes', 500);
    const txDate = data.transaction_date ? validateDate(data.transaction_date, 'Transaction date') : todayISO();

    const db = khataRepository.getDb();
    const before = this.captureCustomerSnapshot(db, customerId);
    const currentBalance = khataRepository.getCurrentBalance(customerId);

    const isDebit = adjustmentAmount >= 0;
    const absAmt = Math.abs(adjustmentAmount);
    const newBalance = round2(isDebit ? currentBalance + absAmt : currentBalance - absAmt);

    const transaction = khataRepository.create({
      customer_id: customerId,
      transaction_date: txDate,
      transaction_type: isDebit ? 'adjustment_debit' : 'adjustment_credit',
      debit: isDebit ? absAmt : 0,
      credit: isDebit ? 0 : absAmt,
      balance: newBalance,
      notes,
      user_id: userId
    });

    const after = this.captureCustomerSnapshot(db, customerId);
    this.pushUndoSnapshot(db, customerId, `${isDebit ? 'Adj Dr' : 'Adj Cr'} ₹${absAmt.toFixed(2)}`, before, after);

    audit.log(userId, 'KHATA_ADJUSTED', 'khata_transactions', transaction.id,
      `Khata adjusted for ${customer.name}: ${isDebit ? 'debited' : 'credited'} ${absAmt.toFixed(2)}`);

    return { id: transaction.id, balance: newBalance };
  }

  recordDeposit(customerId, amount, userId, notes = null, transactionDate = null) {
    const customer = this._requireCustomer(customerId);
    const depositAmount = round2(parseFloat(amount));
    if (isNaN(depositAmount) || depositAmount <= 0) {
      throw AppError.validation('Deposit amount must be a positive number');
    }
    if (depositAmount > MAX_AMOUNT) {
      throw AppError.validation('Deposit amount exceeds maximum value');
    }
    const txDate = transactionDate ? validateDate(transactionDate, 'Transaction date') : todayISO();

    const db = khataRepository.getDb();
    const before = this.captureCustomerSnapshot(db, customerId);
    const currentBalance = khataRepository.getCurrentBalance(customerId);
    const newBalance = round2(currentBalance - depositAmount);

    const transaction = khataRepository.create({
      customer_id: customerId,
      transaction_date: txDate,
      transaction_type: 'deposit',
      debit: 0,
      credit: depositAmount,
      balance: newBalance,
      notes: validateOptionalString(notes, 500) || 'Advance deposit for future purchase',
      user_id: userId
    });

    const after = this.captureCustomerSnapshot(db, customerId);
    this.pushUndoSnapshot(db, customerId, `Deposit ₹${depositAmount.toFixed(2)}`, before, after);

    audit.log(userId, 'KHATA_DEPOSIT', 'khata_transactions', transaction.id,
      `Deposit of ₹${depositAmount.toFixed(2)} recorded for ${customer.name}`);

    return { id: transaction.id, balance: newBalance };
  }

  reduceDeposit(customerId, amount, userId, notes = null, reason = 'refund', transactionDate = null) {
    const customer = this._requireCustomer(customerId);
    const reduceAmount = round2(parseFloat(amount));
    if (isNaN(reduceAmount) || reduceAmount <= 0) {
      throw AppError.validation('Reduction amount must be a positive number');
    }
    if (reduceAmount > MAX_AMOUNT) {
      throw AppError.validation('Reduction amount exceeds maximum value');
    }
    const txDate = transactionDate ? validateDate(transactionDate, 'Transaction date') : todayISO();

    const db = khataRepository.getDb();
    const availableDeposit = this._getAvailableDeposit(db, customerId);
    if (reduceAmount > availableDeposit) {
      throw AppError.validation(`Cannot reduce ₹${reduceAmount.toFixed(2)}. Current available deposit is ₹${availableDeposit.toFixed(2)}`);
    }

    const before = this.captureCustomerSnapshot(db, customerId);
    const currentBalance = khataRepository.getCurrentBalance(customerId);
    const newBalance = round2(currentBalance + reduceAmount);

    const transaction = khataRepository.create({
      customer_id: customerId,
      transaction_date: txDate,
      transaction_type: 'refund',
      debit: reduceAmount,
      credit: 0,
      balance: newBalance,
      notes: validateOptionalString(notes, 500) || (reason === 'adjustment' ? 'Deposit adjusted / applied' : 'Deposit refund / reduction to customer'),
      user_id: userId
    });

    const after = this.captureCustomerSnapshot(db, customerId);
    this.pushUndoSnapshot(db, customerId, `Refund ₹${reduceAmount.toFixed(2)}`, before, after);

    audit.log(userId, 'KHATA_DEPOSIT_REDUCED', 'khata_transactions', transaction.id,
      `Deposit reduced by ₹${reduceAmount.toFixed(2)} for ${customer.name}`);

    return {
      id: transaction.id,
      balance: newBalance,
      availableDeposit: Math.max(0, round2(availableDeposit - reduceAmount))
    };
  }

  _syncBillPaymentTotals(txDb, billId) {
    const bill = txDb.prepare('SELECT * FROM bills WHERE id = ?').get(billId);
    if (!bill) return;
    const paidRow = txDb.prepare('SELECT COALESCE(SUM(amount), 0) as total FROM payment_allocations WHERE bill_id = ?').get(billId);
    const allocPaid = round2(paidRow ? paidRow.total : 0);
    const newPaid = Math.min(allocPaid, round2(bill.grand_total));
    const newBalance = round2(Math.max(0, bill.grand_total - newPaid));
    const newStatus = newPaid >= bill.grand_total ? 'paid' : (newPaid > 0 ? 'partial' : 'unpaid');
    txDb.prepare('UPDATE bills SET paid_amount = ?, balance_amount = ?, payment_status = ?, updated_at = ? WHERE id = ?')
      .run(newPaid, newBalance, newStatus, new Date().toISOString(), billId);
  }

  deleteTransaction(id, userId) {
    const transaction = khataRepository.findById(id);
    if (!transaction) throw AppError.notFound('Khata transaction');

    const db = khataRepository.getDb();
    const extraBills = transaction.bill_id ? [transaction.bill_id] : [];
    const before = this.captureCustomerSnapshot(db, transaction.customer_id, { billIds: extraBills });

    const labelAmt = transaction.debit > 0 ? transaction.debit : transaction.credit;
    const label = `Delete ${transaction.transaction_type} ₹${round2(labelAmt).toFixed(2)}`;

    return TransactionManager.execute((txDb) => {
      let minAffectedId = Number(id);
      const affectedOtherBillIds = new Set();

      if (transaction.transaction_type === 'bill' && transaction.bill_id) {
        const bill = txDb.prepare('SELECT * FROM bills WHERE id = ?').get(transaction.bill_id);
        if (bill && bill.status === 'active') {
          txDb.prepare(
            `UPDATE bills SET status = 'cancelled', paid_amount = 0, balance_amount = grand_total, payment_status = 'unpaid', cancellation_reason = ?, updated_at = ? WHERE id = ?`
          ).run('Removed from khata', new Date().toISOString(), transaction.bill_id);

          const paymentTxns = txDb.prepare(
            `SELECT * FROM khata_transactions WHERE bill_id = ? AND transaction_type = 'payment' ORDER BY id DESC`
          ).all(transaction.bill_id);

          for (const pt of paymentTxns) {
            minAffectedId = Math.min(minAffectedId, Number(pt.id));
            // Delete khata_transactions row FIRST (FK child of payments)
            txDb.prepare('DELETE FROM khata_transactions WHERE id = ?').run(pt.id);
            if (pt.payment_id) {
              const allocs = txDb.prepare('SELECT * FROM payment_allocations WHERE payment_id = ?').all(pt.payment_id);
              for (const a of allocs) {
                txDb.prepare('DELETE FROM payment_allocations WHERE id = ?').run(a.id);
                if (a.bill_id && a.bill_id !== transaction.bill_id) {
                  affectedOtherBillIds.add(a.bill_id);
                }
              }
              txDb.prepare('UPDATE communication_logs SET payment_id = NULL WHERE payment_id = ?').run(pt.payment_id);
              txDb.prepare('DELETE FROM payments WHERE id = ?').run(pt.payment_id);
            }
          }

          // Also clear any stray allocations still linked to this cancelled bill
          const strayAllocs = txDb.prepare('SELECT * FROM payment_allocations WHERE bill_id = ?').all(transaction.bill_id);
          for (const a of strayAllocs) {
            txDb.prepare('DELETE FROM payment_allocations WHERE id = ?').run(a.id);
          }

          for (const otherBillId of affectedOtherBillIds) {
            this._syncBillPaymentTotals(txDb, otherBillId);
          }

          const items = txDb.prepare('SELECT * FROM bill_items WHERE bill_id = ?').all(transaction.bill_id);
          for (const item of items) {
            if (item.item_type === 'inventory' && item.product_id) {
              const prod = txDb.prepare('SELECT * FROM products WHERE id = ?').get(item.product_id);
              if (prod) {
                const qtyChange = parseFloat(item.quantity) || 0;
                const newQty = round2((prod.quantity_in_stock || 0) + qtyChange);
                txDb.prepare(`
                  INSERT INTO inventory_movements (product_id, movement_type, quantity_before, quantity_change, quantity_after, bill_id, user_id, notes)
                  VALUES (?, 'returned', ?, ?, ?, ?, ?, 'Bill removed from khata')
                `).run(item.product_id, prod.quantity_in_stock, qtyChange, newQty, transaction.bill_id, userId);
                txDb.prepare('UPDATE products SET quantity_in_stock = ?, updated_at = ? WHERE id = ?')
                  .run(newQty, new Date().toISOString(), item.product_id);
              }
            }
          }
        }
      }

      // Delete target khata row FIRST (FK child of payments/bills)
      txDb.prepare('DELETE FROM khata_transactions WHERE id = ?').run(id);

      if (transaction.transaction_type !== 'bill' && transaction.payment_id) {
        const allocations = txDb.prepare('SELECT * FROM payment_allocations WHERE payment_id = ?').all(transaction.payment_id);
        for (const alloc of allocations) {
          txDb.prepare('DELETE FROM payment_allocations WHERE id = ?').run(alloc.id);
          if (alloc.bill_id) {
            this._syncBillPaymentTotals(txDb, alloc.bill_id);
          }
        }
        txDb.prepare('UPDATE communication_logs SET payment_id = NULL WHERE payment_id = ?').run(transaction.payment_id);
        txDb.prepare('DELETE FROM payments WHERE id = ?').run(transaction.payment_id);
      } else if (transaction.transaction_type === 'payment' && transaction.bill_id) {
        // Legacy bill-time payment where payment_id was NULL
        const bill = txDb.prepare('SELECT * FROM bills WHERE id = ?').get(transaction.bill_id);
        if (bill) {
          const newPaid = round2(Math.max(0, (bill.paid_amount || 0) - (transaction.credit || 0)));
          const newBalance = round2(Math.max(0, bill.grand_total - newPaid));
          const newStatus = newPaid >= bill.grand_total ? 'paid' : (newPaid > 0 ? 'partial' : 'unpaid');
          txDb.prepare('UPDATE bills SET paid_amount = ?, balance_amount = ?, payment_status = ?, updated_at = ? WHERE id = ?')
            .run(newPaid, newBalance, newStatus, new Date().toISOString(), transaction.bill_id);
        }
      }

      this._recalculateBalances(txDb, transaction.customer_id, Math.max(0, minAffectedId - 1));

      const after = this.captureCustomerSnapshot(txDb, transaction.customer_id, { billIds: extraBills });
      this.pushUndoSnapshot(txDb, transaction.customer_id, label, before, after);

      audit.log(userId, 'KHATA_TRANSACTION_DELETED', 'khata_transactions', id,
        `Khata transaction deleted: ${transaction.transaction_type} ₹${round2(labelAmt).toFixed(2)}`);

      return { deleted: true };
    });
  }

  updateTransaction(id, data = {}, userId) {
    const transaction = khataRepository.findById(id);
    if (!transaction) throw AppError.notFound('Khata transaction');

    if (transaction.transaction_type === 'bill') {
      throw AppError.invalidOperation('Cannot edit a bill transaction directly. Cancel and recreate the bill instead.');
    }

    const db = khataRepository.getDb();
    const extraBills = transaction.bill_id ? [transaction.bill_id] : [];
    const before = this.captureCustomerSnapshot(db, transaction.customer_id, { billIds: extraBills });

    return TransactionManager.execute((txDb) => {
      const updates = {};
      let amountChanged = false;

      if (data.notes !== undefined) {
        const cleanNotes = validateOptionalString(data.notes, 500);
        if (cleanNotes !== (transaction.notes ?? null)) {
          updates.notes = cleanNotes;
        }
      }
      if (data.transaction_date !== undefined && data.transaction_date !== '') {
        const cleanDate = validateDate(data.transaction_date, 'Transaction date');
        if (cleanDate !== transaction.transaction_date) {
          updates.transaction_date = cleanDate;
        }
      }

      const txType = transaction.transaction_type;
      const isCreditType = txType === 'payment' || txType === 'adjustment_credit' || txType === 'deposit';
      const isDebitType = txType === 'adjustment_debit' || txType === 'refund';
      const isOpeningBal = txType === 'opening_balance';

      if (data.amount !== undefined && data.amount !== null && data.amount !== '') {
        const parsed = parseFloat(data.amount);
        if (isNaN(parsed)) {
          throw AppError.validation('Amount must be a valid number');
        }
        if (Math.abs(parsed) > MAX_AMOUNT) {
          throw AppError.validation('Amount exceeds maximum value');
        }
        const newAmount = round2(parsed);

        if (isOpeningBal) {
          if (newAmount === 0) throw AppError.validation('Opening balance amount must not be zero');
          const newDebit = newAmount > 0 ? newAmount : 0;
          const newCredit = newAmount < 0 ? Math.abs(newAmount) : 0;
          if (newDebit !== transaction.debit || newCredit !== transaction.credit) {
            updates.debit = newDebit;
            updates.credit = newCredit;
            amountChanged = true;
          }
        } else if (isCreditType || isDebitType) {
          if (newAmount <= 0) throw AppError.validation('Amount must be positive');

          // Enforce deposit invariants when editing deposit or refund
          if (txType === 'refund') {
            const availWithoutThis = round2(this._getAvailableDeposit(txDb, transaction.customer_id) + (transaction.debit || 0));
            if (newAmount > availWithoutThis) {
              throw AppError.validation(`Cannot set refund to ₹${newAmount.toFixed(2)}. Available deposit is ₹${availWithoutThis.toFixed(2)}`);
            }
          } else if (txType === 'deposit') {
            const availAfterEdit = round2(this._getAvailableDeposit(txDb, transaction.customer_id) - (transaction.credit || 0) + newAmount);
            if (availAfterEdit < 0) {
              throw AppError.validation(`Cannot reduce deposit to ₹${newAmount.toFixed(2)} because ₹${Math.abs(availAfterEdit).toFixed(2)} has already been refunded.`);
            }
          }

          const oldAmount = isDebitType ? round2(transaction.debit) : round2(transaction.credit);
          if (newAmount !== oldAmount) {
            amountChanged = true;

            if (transaction.payment_id) {
              const allocations = txDb.prepare(
                'SELECT * FROM payment_allocations WHERE payment_id = ? ORDER BY id ASC'
              ).all(transaction.payment_id);

              if (allocations.length > 0) {
                const totalOldAlloc = round2(allocations.reduce((s, a) => s + (a.amount || 0), 0));
                let remaining = newAmount;

                for (let i = 0; i < allocations.length; i++) {
                  const alloc = allocations[i];
                  const bill = txDb.prepare('SELECT * FROM bills WHERE id = ?').get(alloc.bill_id);
                  if (!bill) {
                    txDb.prepare('DELETE FROM payment_allocations WHERE id = ?').run(alloc.id);
                    continue;
                  }
                  const otherPaidRow = txDb.prepare(
                    'SELECT COALESCE(SUM(amount), 0) as total FROM payment_allocations WHERE bill_id = ? AND payment_id != ?'
                  ).get(alloc.bill_id, transaction.payment_id);
                  const otherPaid = round2(otherPaidRow ? otherPaidRow.total : 0);
                  const billRoom = round2(Math.max(0, bill.grand_total - otherPaid));

                  const targetShare = allocations.length === 1
                    ? newAmount
                    : (i === allocations.length - 1
                      ? remaining
                      : round2((totalOldAlloc > 0 ? alloc.amount / totalOldAlloc : 1 / allocations.length) * newAmount));

                  const newAlloc = round2(Math.min(Math.max(0, targetShare), billRoom));
                  remaining = round2(Math.max(0, remaining - newAlloc));

                  if (newAlloc > 0) {
                    txDb.prepare('UPDATE payment_allocations SET amount = ? WHERE id = ?').run(newAlloc, alloc.id);
                  } else {
                    txDb.prepare('DELETE FROM payment_allocations WHERE id = ?').run(alloc.id);
                  }
                  this._syncBillPaymentTotals(txDb, alloc.bill_id);
                }
              }

              txDb.prepare('UPDATE payments SET amount = ? WHERE id = ?')
                .run(newAmount, transaction.payment_id);
            } else if (txType === 'payment' && transaction.bill_id) {
              // Legacy bill-time payment without payment_id
              const bill = txDb.prepare('SELECT * FROM bills WHERE id = ?').get(transaction.bill_id);
              if (bill) {
                const diff = round2(newAmount - oldAmount);
                const newPaid = Math.min(round2(bill.grand_total), round2(Math.max(0, (bill.paid_amount || 0) + diff)));
                const newBalance = round2(Math.max(0, bill.grand_total - newPaid));
                const newStatus = newPaid >= bill.grand_total ? 'paid' : (newPaid > 0 ? 'partial' : 'unpaid');
                txDb.prepare('UPDATE bills SET paid_amount = ?, balance_amount = ?, payment_status = ?, updated_at = ? WHERE id = ?')
                  .run(newPaid, newBalance, newStatus, new Date().toISOString(), transaction.bill_id);
              }
            }

            if (isDebitType) {
              updates.debit = newAmount;
              updates.credit = 0;
            } else {
              updates.credit = newAmount;
              updates.debit = 0;
            }
          }
        }
      }

      let methodUpdated = false;
      if (data.payment_method !== undefined && txType === 'payment') {
        const method = validateEnum(data.payment_method, VALID_PAYMENT_METHODS, 'Payment method');
        if (transaction.payment_id) {
          const curPay = txDb.prepare('SELECT payment_method FROM payments WHERE id = ?').get(transaction.payment_id);
          if (!curPay || curPay.payment_method !== method) {
            txDb.prepare('UPDATE payments SET payment_method = ? WHERE id = ?')
              .run(method, transaction.payment_id);
            methodUpdated = true;
          }
        }
      }

      const hasChanges = Object.keys(updates).length > 0 || methodUpdated;
      if (Object.keys(updates).length > 0) {
        if (updates.transaction_date && transaction.payment_id) {
          txDb.prepare('UPDATE payments SET payment_date = ? WHERE id = ?')
            .run(updates.transaction_date, transaction.payment_id);
        }
        txDb.prepare(`UPDATE khata_transactions SET ${Object.keys(updates).map(k => `${k} = ?`).join(', ')} WHERE id = ?`)
          .run(...Object.values(updates), id);

        if (amountChanged) {
          this._recalculateBalances(txDb, transaction.customer_id, Math.max(0, Number(id) - 1));
        }
      }

      if (hasChanges) {
        const after = this.captureCustomerSnapshot(txDb, transaction.customer_id, { billIds: extraBills });
        this.pushUndoSnapshot(txDb, transaction.customer_id, `Edit ${txType} #${id}`, before, after);

        audit.log(userId, 'KHATA_TRANSACTION_UPDATED', 'khata_transactions', id,
          `Khata transaction ${id} updated`);
      }

      return { updated: hasChanges };
    });
  }

  _recalculateBalances(txDb, customerId, afterTransactionId) {
    const startAfter = Math.max(0, Number(afterTransactionId) || 0);
    const transactions = txDb.prepare(`
      SELECT id, debit, credit FROM khata_transactions
      WHERE customer_id = ? AND id > ?
      ORDER BY id ASC
    `).all(customerId, startAfter);

    const prevTxn = startAfter > 0 ? txDb.prepare(`
      SELECT balance FROM khata_transactions
      WHERE customer_id = ? AND id <= ?
      ORDER BY id DESC LIMIT 1
    `).get(customerId, startAfter) : null;

    let runningBalance = round2(prevTxn ? prevTxn.balance : 0);

    for (const txn of transactions) {
      runningBalance = round2(runningBalance + (txn.debit || 0) - (txn.credit || 0));
      txDb.prepare('UPDATE khata_transactions SET balance = ? WHERE id = ?').run(runningBalance, txn.id);
    }
  }
}

module.exports = new KhataService();
