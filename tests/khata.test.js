const assert = require('assert');
const fs = require('fs');
const os = require('os');
const path = require('path');

const connection = require('../database/connection');
const { initialize } = require('../database/init');
const {
  khataService,
  customerService,
  billService,
  paymentService,
  productService,
  reportService
} = require('../services');

let passed = 0;
let failed = 0;

function test(name, fn) {
  try {
    fn();
    console.log(`  PASS: ${name}`);
    passed++;
  } catch (err) {
    console.error(`  FAIL: ${name}`);
    console.error(`        ${err.stack || err.message}`);
    failed++;
  }
}

function assertEq(actual, expected, msg) {
  assert.strictEqual(actual, expected, `${msg} (expected ${JSON.stringify(expected)}, got ${JSON.stringify(actual)})`);
}

function assertThrows(fn, msgPart, label) {
  let threw = false;
  let errMsg = '';
  try {
    fn();
  } catch (e) {
    threw = true;
    errMsg = e.message || '';
  }
  assert.ok(threw, `${label}: expected error containing "${msgPart}" but did not throw`);
  if (msgPart) {
    assert.ok(
      errMsg.toLowerCase().includes(msgPart.toLowerCase()),
      `${label}: expected error containing "${msgPart}", got "${errMsg}"`
    );
  }
}

async function run() {
  const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'je-khata-test-'));
  const dbPath = path.join(tmpDir, 'test.db');

  console.log('\n=== Khata Ledger Comprehensive Test Suite ===\n');
  await initialize(dbPath);
  const db = connection.getDb();

  // Seed owner user
  db.prepare(`
    INSERT INTO users (username, password_hash, display_name, role_id, is_active)
    VALUES ('owner_khata', 'hash', 'Owner', 1, 1)
  `).run();
  const ownerId = db.prepare("SELECT id FROM users WHERE username = 'owner_khata'").get().id;

  const cust = customerService.create({ name: 'Ramesh Soni', phone1: '9876543210', city: 'Jaipur' }, ownerId);
  const cust2 = customerService.create({ name: 'Sita Devi', phone1: '9876543211', city: 'Udaipur' }, ownerId);

  const cat = db.prepare('SELECT id FROM categories LIMIT 1').get();
  const product = productService.create({
    product_name: 'Gold Ring 22K',
    category_id: cat ? cat.id : null,
    metal: 'gold',
    purity: '22K',
    gross_weight: 5,
    net_weight: 5,
    quantity_in_stock: 10,
    selling_price: 30000
  }, ownerId);

  const round2 = (n) => Math.round((Number(n) || 0) * 100) / 100;

  function assertLedgerInvariant(customerId, label) {
    const rows = khataService.getCustomerKhata(customerId);
    let running = 0;
    for (const r of rows) {
      running = round2(running + (r.debit || 0) - (r.credit || 0));
      assertEq(round2(r.balance), running, `${label}: row #${r.id} (${r.transaction_type}) running balance mismatch`);
    }
    const cur = khataService.getCurrentBalance(customerId);
    assertEq(cur, running, `${label}: getCurrentBalance mismatch`);
    const summary = customerService.getSummary(customerId);
    assertEq(round2(summary.khata_balance), running, `${label}: summary.khata_balance mismatch`);
  }

  // 1. Opening balance (zero & non-zero existing balance, duplicate guard, data_source CHECK)
  test('Opening balance (positive, zero balance) + duplicate rejection', () => {
    const ob = khataService.recordOpeningBalance(cust.id, 10000.55, ownerId, 'Prev FY balance', '2026-01-01');
    assertEq(ob.debit, 10000.55, 'debit matches');
    assertEq(ob.credit, 0, 'credit is 0');
    assertEq(ob.balance, 10000.55, 'balance matches');
    assertEq(ob.transaction_date, '2026-01-01', 'date preserved');
    assertEq(ob.data_source, 'migrated', 'valid data_source');
    assertThrows(() => khataService.recordOpeningBalance(cust.id, 500, ownerId), 'already exists', 'duplicate opening blocked');
    assertThrows(() => khataService.recordOpeningBalance(cust2.id, 0, ownerId), 'non-zero', 'zero opening blocked');
    assertLedgerInvariant(cust.id, 'opening');
  });

  test('Opening balance allowed when customer already has non-zero balance (no CHECK crash)', () => {
    khataService.adjust(cust2.id, { amount: 2500, notes: 'Init charge' }, ownerId);
    const ob2 = khataService.recordOpeningBalance(cust2.id, -500.25, ownerId, 'Old credit');
    assertEq(ob2.credit, 500.25, 'negative opening creates credit');
    assertEq(ob2.debit, 0, 'debit is 0');
    assertEq(ob2.data_source, 'live', 'uses live (not invalid manual)');
    assertEq(ob2.balance, 1999.75, 'balance is 2500 - 500.25');
    assertLedgerInvariant(cust2.id, 'non-zero opening');
  });

  // 2. Deposit & Reduce Deposit (including blocking refund when deposit is 0!)
  test('Deposit add, refund reduction, and over-refund rejection', () => {
    assertThrows(() => khataService.reduceDeposit(cust.id, 100, ownerId), 'available deposit is ₹0.00', 'refund with 0 deposit blocked');
    const dep = khataService.recordDeposit(cust.id, 3000.33, ownerId, 'Advance bangle', '2026-02-01');
    assertEq(dep.balance, 7000.22, 'deposit reduces balance with exact rounding');
    assertEq(customerService.getSummary(cust.id).advance_deposit, 3000.33, 'summary advance_deposit');

    assertThrows(() => khataService.reduceDeposit(cust.id, 4000, ownerId), 'available deposit', 'over-refund blocked');
    const red = khataService.reduceDeposit(cust.id, 1000.11, ownerId, 'Partial refund', 'refund', '2026-02-02');
    assertEq(red.balance, 8000.33, 'refund adds back to balance');
    assertEq(red.availableDeposit, 2000.22, 'availableDeposit updated');
    assertEq(customerService.getSummary(cust.id).advance_deposit, 2000.22, 'summary advance_deposit after refund');
    assertLedgerInvariant(cust.id, 'deposit+refund');
  });

  // 3. Edit deposit & refund (validating refund edit bug fix!)
  test('Edit refund and deposit amounts enforce invariants and recalculate balances', () => {
    const rows = khataService.getCustomerKhata(cust.id);
    const refundRow = rows.find(r => r.transaction_type === 'refund');
    const depositRow = rows.find(r => r.transaction_type === 'deposit');

    // Inflating refund past deposit must throw
    assertThrows(() => khataService.updateTransaction(refundRow.id, { amount: 5000 }, ownerId), 'available deposit', 'inflate refund blocked');
    // Valid refund edit
    khataService.updateTransaction(refundRow.id, { amount: 1500.11, notes: 'Updated refund', transaction_date: '2026-02-03' }, ownerId);
    const afterRefundEdit = khataService.getCustomerKhata(cust.id).find(r => r.id === refundRow.id);
    assertEq(afterRefundEdit.debit, 1500.11, 'refund debit updated');
    assertEq(afterRefundEdit.notes, 'Updated refund', 'refund notes updated');
    assertEq(afterRefundEdit.transaction_date, '2026-02-03', 'refund date updated');
    assertEq(customerService.getSummary(cust.id).advance_deposit, 1500.22, 'advance_deposit after refund edit');

    // Reducing deposit below refunded amount must throw
    assertThrows(() => khataService.updateTransaction(depositRow.id, { amount: 1000 }, ownerId), 'already been refunded', 'reduce deposit below refund blocked');
    assertLedgerInvariant(cust.id, 'edit refund');
  });

  // 4. Manual adjustments (debit & credit) + edit notes clearing + paise precision
  test('Adjustments (Dr & Cr), clearing notes, and paise precision', () => {
    khataService.adjust(cust.id, { amount: 100.1, notes: 'Extra labour' }, ownerId);
    khataService.adjust(cust.id, { amount: -0.2, notes: 'Rounding rebate' }, ownerId);
    const rows = khataService.getCustomerKhata(cust.id);
    const drRow = rows.find(r => r.transaction_type === 'adjustment_debit');
    assertEq(drRow.debit, 100.1, 'adj debit recorded');

    // Clearing notes should work cleanly (not throw Notes is required)
    khataService.updateTransaction(drRow.id, { notes: '' }, ownerId);
    const refreshed = khataService.getCustomerKhata(cust.id).find(r => r.id === drRow.id);
    assertEq(refreshed.notes, null, 'notes cleared to null');
    assertLedgerInvariant(cust.id, 'adjustments');
  });

  // 5. Bill creation with partial payment (checks payment_id linked in khata_transactions!)
  let billId;
  test('Bill with partial payment links payment_id, invoice_number, and payment_method in Khata', () => {
    const bill = billService.finalize({
      customer_id: cust.id,
      bill_type: 'gst',
      items: [{
        item_type: 'inventory',
        product_id: product.id,
        description: 'Gold Ring 22K',
        quantity: 2,
        rate: 5000,
        total: 10000
      }],
      subtotal: 10000,
      taxable_amount: 10000,
      cgst_rate: 1.5,
      sgst_rate: 1.5,
      cgst_amount: 150,
      sgst_amount: 150,
      tax_total: 300,
      grand_total: 10300,
      paid_amount: 4000,
      payment_method: 'upi'
    }, ownerId);
    billId = bill.id;

    const search = khataService.search({ customer_id: cust.id, pageSize: 50, sortColumn: 'id', sortDirection: 'ASC' });
    const billTxn = search.data.find(r => r.transaction_type === 'bill' && r.bill_id === billId);
    const payTxn = search.data.find(r => r.transaction_type === 'payment' && r.bill_id === billId);
    assert.ok(billTxn, 'bill khata row exists');
    assert.ok(payTxn, 'bill payment khata row exists');
    assert.ok(payTxn.payment_id > 0, 'bill payment khata row now links payment_id!');
    assertEq(payTxn.payment_method, 'upi', 'payment_method joined from payments');
    assertEq(billTxn.invoice_number, bill.invoice_number, 'invoice_number joined from bills');

    // Editing bill-time payment amount & method must NOT crash and MUST sync bills & payments!
    khataService.updateTransaction(payTxn.id, { amount: 6000, payment_method: 'card', transaction_date: '2026-03-10' }, ownerId);
    const updatedBill = billService.getById(billId);
    assertEq(updatedBill.paid_amount, 6000, 'bill paid_amount updated');
    assertEq(updatedBill.balance_amount, 4300, 'bill balance_amount updated');
    assertEq(updatedBill.payment_status, 'partial', 'bill status still partial');

    const payRow = db.prepare('SELECT * FROM payments WHERE id = ?').get(payTxn.payment_id);
    assertEq(payRow.amount, 6000, 'payments.amount synced');
    assertEq(payRow.payment_method, 'card', 'payments.payment_method synced');
    assertEq(payRow.payment_date, '2026-03-10', 'payments.payment_date synced');

    // Direct bill edit must be rejected
    assertThrows(() => khataService.updateTransaction(billTxn.id, { amount: 999 }, ownerId), 'Cannot edit a bill', 'direct bill edit blocked');
    assertLedgerInvariant(cust.id, 'bill+payment edit');
  });

  // 6. PaymentService: cross-customer bill blocked, overpayment keeps signed credit balance (no clamp to 0!)
  test('PaymentService blocks cross-customer bill and allows overpayment credit without clamping to 0', () => {
    assertThrows(() => paymentService.create({
      customer_id: cust2.id,
      amount: 100,
      payment_method: 'cash',
      bill_id: billId
    }, ownerId), 'does not belong', 'cross-customer bill link blocked');

    const overpay = paymentService.create({
      customer_id: cust2.id,
      amount: 5000,
      payment_method: 'upi',
      reference_number: 'UTR123',
      notes: 'Overpayment test'
    }, ownerId);
    assert.ok(overpay.id > 0, 'overpayment recorded');
    const summary2 = customerService.getSummary(cust2.id);
    assertEq(summary2.khata_balance, -3000.25, 'negative balance preserved (no clamp to 0)');
    assertEq(summary2.pending_dues, 0, 'pending_dues is 0 when in credit');
    assertEq(summary2.credit_balance, 3000.25, 'credit_balance accurately surfaces advance');
    assertLedgerInvariant(cust2.id, 'overpayment');

    // Report outstandingKhata must NOT subtract cust2's negative credit from cust1's positive dues!
    const dash = reportService.getDashboardData();
    const cust1Bal = khataService.getCurrentBalance(cust.id);
    assertEq(dash.outstandingKhata, cust1Bal, 'dashboard outstandingKhata sums only positive dues');
  });

  // 7. Multi-bill payment allocation edit math
  test('Multi-bill payment allocation edit distributes proportionally and caps at bill room', () => {
    const c3 = customerService.create({ name: 'Multi Bill Cust', phone1: '9999900001' }, ownerId);
    const b1 = billService.finalize({
      customer_id: c3.id, bill_type: 'non_gst',
      items: [{ item_type: 'manual', description: 'Item A', quantity: 1, rate: 1000, total: 1000 }],
      subtotal: 1000, grand_total: 1000, paid_amount: 0
    }, ownerId);
    const b2 = billService.finalize({
      customer_id: c3.id, bill_type: 'non_gst',
      items: [{ item_type: 'manual', description: 'Item B', quantity: 1, rate: 1000, total: 1000 }],
      subtotal: 1000, grand_total: 1000, paid_amount: 0
    }, ownerId);

    db.prepare(`INSERT INTO payments (customer_id, user_id, payment_date, amount, payment_method, type) VALUES (?, ?, '2026-04-01', 600, 'cash', 'bill_payment')`).run(c3.id, ownerId);
    const payId = db.lastInsertRowid;
    db.prepare(`INSERT INTO payment_allocations (payment_id, bill_id, amount) VALUES (?, ?, 300)`).run(payId, b1.id);
    db.prepare(`INSERT INTO payment_allocations (payment_id, bill_id, amount) VALUES (?, ?, 300)`).run(payId, b2.id);
    db.prepare(`UPDATE bills SET paid_amount = 300, balance_amount = 700, payment_status = 'partial' WHERE id IN (?, ?)`).run(b1.id, b2.id);
    const kRow = khataService.recordPayment(c3.id, 600, ownerId, payId, 'Split payment');

    // Update split payment from 600 -> 1000 (should allocate 500 + 500, NOT 1000 + 1000!)
    khataService.updateTransaction(kRow.id, { amount: 1000 }, ownerId);
    assertEq(billService.getById(b1.id).paid_amount, 500, 'b1 allocated 500');
    assertEq(billService.getById(b2.id).paid_amount, 500, 'b2 allocated 500');
    const sumAlloc = db.prepare('SELECT SUM(amount) as s FROM payment_allocations WHERE payment_id = ?').get(payId).s;
    assertEq(sumAlloc, 1000, 'total allocations equal payment amount');
    assertLedgerInvariant(c3.id, 'multi-bill edit');
  });

  // 8. Undo / Redo across Create, Edit, Delete, and Bill Deletion (with stock restore!)
  test('Undo / Redo restores exact ledger, payment, bill, and product stock across create/edit/delete', () => {
    const c4 = customerService.create({ name: 'Undo Redo Cust', phone1: '9999900002' }, ownerId);
    const stockBefore = db.prepare('SELECT quantity_in_stock FROM products WHERE id = ?').get(product.id).quantity_in_stock;

    // Create bill (qty 2, grand_total 2000, paid 500)
    const b = billService.finalize({
      customer_id: c4.id, bill_type: 'non_gst',
      items: [{ item_type: 'inventory', product_id: product.id, description: 'Ring', quantity: 2, rate: 1000, total: 2000 }],
      subtotal: 2000, grand_total: 2000, paid_amount: 500, payment_method: 'cash'
    }, ownerId);
    const stockAfterBill = db.prepare('SELECT quantity_in_stock FROM products WHERE id = ?').get(product.id).quantity_in_stock;
    assertEq(stockAfterBill, stockBefore - 2, 'stock reduced by 2 on bill');

    // Add deposit + payment
    khataService.recordDeposit(c4.id, 300, ownerId, 'Dep');
    assertEq(khataService.getCurrentBalance(c4.id), 1200, 'balance after deposit');

    // Undo deposit
    let st = khataService.getUndoRedoStatus(c4.id);
    assertEq(st.canUndo, true, 'canUndo deposit');
    khataService.undo(c4.id, ownerId);
    assertEq(khataService.getCurrentBalance(c4.id), 1500, 'balance restored after undo deposit');
    assertEq(khataService.getUndoRedoStatus(c4.id).canRedo, true, 'canRedo deposit');

    // Redo deposit
    khataService.redo(c4.id, ownerId);
    assertEq(khataService.getCurrentBalance(c4.id), 1200, 'balance restored after redo deposit');

    // Delete bill from Khata (cancels bill, deletes bill payment, restores stock!)
    const billKhataRow = khataService.getCustomerKhata(c4.id).find(r => r.transaction_type === 'bill' && r.bill_id === b.id);
    khataService.deleteTransaction(billKhataRow.id, ownerId);
    assertEq(billService.getById(b.id).status, 'cancelled', 'bill cancelled on delete');
    assertEq(db.prepare('SELECT quantity_in_stock FROM products WHERE id = ?').get(product.id).quantity_in_stock, stockBefore, 'stock restored on bill delete');
    assertEq(khataService.getCurrentBalance(c4.id), -300, 'remaining deposit credit preserved');

    // Undo bill delete -> bill active again, bill payment restored, stock reduced again!
    khataService.undo(c4.id, ownerId);
    assertEq(billService.getById(b.id).status, 'active', 'bill restored active on undo');
    assertEq(billService.getById(b.id).paid_amount, 500, 'bill paid_amount restored on undo');
    assertEq(db.prepare('SELECT quantity_in_stock FROM products WHERE id = ?').get(product.id).quantity_in_stock, stockBefore - 2, 'stock reduced again on undo');
    assertEq(khataService.getCurrentBalance(c4.id), 1200, 'balance back to 1200');

    // Redo bill delete -> cancelled again cleanly!
    khataService.redo(c4.id, ownerId);
    assertEq(billService.getById(b.id).status, 'cancelled', 'bill cancelled again on redo');
    assertEq(db.prepare('SELECT quantity_in_stock FROM products WHERE id = ?').get(product.id).quantity_in_stock, stockBefore, 'stock restored again on redo');
    assertEq(khataService.getCurrentBalance(c4.id), -300, 'balance back to -300');
    assertLedgerInvariant(c4.id, 'undo/redo bill delete');
  });

  // 9. PaymentService create is undoable/redoable via Khata Undo!
  test('paymentService.create integrates with Khata Undo/Redo', () => {
    const c5 = customerService.create({ name: 'Pay Undo Cust', phone1: '9999900003' }, ownerId);
    khataService.recordOpeningBalance(c5.id, 5000, ownerId);
    paymentService.create({ customer_id: c5.id, amount: 2000, payment_method: 'upi' }, ownerId);
    assertEq(khataService.getCurrentBalance(c5.id), 3000, 'after payment');
    khataService.undo(c5.id, ownerId);
    assertEq(khataService.getCurrentBalance(c5.id), 5000, 'after undo payment');
    assertEq(db.prepare('SELECT COUNT(*) as c FROM payments WHERE customer_id = ?').get(c5.id).c, 0, 'payment row removed on undo');
    khataService.redo(c5.id, ownerId);
    assertEq(khataService.getCurrentBalance(c5.id), 3000, 'after redo payment');
    assertEq(db.prepare('SELECT COUNT(*) as c FROM payments WHERE customer_id = ?').get(c5.id).c, 1, 'payment row restored on redo');
    assertLedgerInvariant(c5.id, 'paymentService undo/redo');
  });

  // 10. Per-customer isolation & no-op edit check
  test('Undo/Redo stacks are isolated per customer and no-op edit does not pollute stack', () => {
    const cA = customerService.create({ name: 'Cust A', phone1: '9999900010' }, ownerId);
    const cB = customerService.create({ name: 'Cust B', phone1: '9999900011' }, ownerId);
    const obA = khataService.recordOpeningBalance(cA.id, 1000, ownerId);
    khataService.recordOpeningBalance(cB.id, 2000, ownerId);

    const beforeCount = khataService.getUndoRedoStatus(cA.id).undoCount;
    const noop = khataService.updateTransaction(obA.id, { amount: 1000, notes: 'Opening balance' }, ownerId);
    assertEq(noop.updated, false, 'no-op edit returns updated=false');
    assertEq(khataService.getUndoRedoStatus(cA.id).undoCount, beforeCount, 'no-op edit does not push undo entry');

    khataService.undo(cA.id, ownerId);
    assertEq(khataService.getCurrentBalance(cA.id), 0, 'custA undone');
    assertEq(khataService.getCurrentBalance(cB.id), 2000, 'custB untouched');
  });

  console.log(`\nResults: ${passed} passed, ${failed} failed\n`);
  connection.close();
  fs.rmSync(tmpDir, { recursive: true, force: true });
  process.exit(failed > 0 ? 1 : 0);
}

run().catch((err) => {
  console.error('Fatal test error:', err);
  process.exit(1);
});
