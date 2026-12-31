const { getDb } = require('../database/connection');
const TransactionManager = require('../database/transaction_manager');
const { AppError } = require('../errors/app-error');
const { validateId, validateAmount, validateEnum, validateString, validateOptionalString, validateDate } = require('../validation');
const { VALID_BILL_TYPES, VALID_PAYMENT_METHODS } = require('../validation/schemas');
const { parsePagination, buildMeta } = require('../utils/pagination');
const audit = require('../logging/audit');

function round2(n) {
  return Math.round((Number(n) || 0) * 100) / 100;
}

class InstantBillService {
  generateNextInvoiceNumber() {
    const db = getDb();
    const year = new Date().getFullYear();
    const prefix = `INST-${year}-`;
    let maxNum = 0;

    const rows = db.prepare('SELECT invoice_number FROM instant_bills WHERE invoice_number LIKE ?').all(`${prefix}%`);
    for (const r of rows) {
      const m = String(r.invoice_number || '').match(new RegExp(`^INST-${year}-(\\d+)$`, 'i'));
      if (m) {
        const n = parseInt(m[1], 10);
        if (!isNaN(n) && n > maxNum) maxNum = n;
      }
    }
    return `${prefix}${String(maxNum + 1).padStart(4, '0')}`;
  }

  _validateItems(txDb, items) {
    if (!Array.isArray(items) || items.length === 0) {
      throw AppError.validation('At least one item is required');
    }
    for (let i = 0; i < items.length; i++) {
      const item = items[i];
      if (!item.item_type || !['inventory', 'manual'].includes(item.item_type)) {
        throw AppError.validation(`Item ${i + 1}: invalid item type`);
      }
      if (!item.description || String(item.description).trim().length === 0) {
        throw AppError.validation(`Item ${i + 1}: description is required`);
      }
      const qty = parseFloat(item.quantity) || 0;
      if (qty <= 0) {
        throw AppError.validation(`Item ${i + 1}: quantity must be positive`);
      }
      if (item.item_type === 'inventory') {
        if (!item.product_id) {
          throw AppError.validation(`Item ${i + 1}: inventory items require a product selection`);
        }
        const product = txDb.prepare('SELECT * FROM products WHERE id = ?').get(item.product_id);
        if (!product || product.is_deleted) {
          throw AppError.notFound(`Item ${i + 1} product`);
        }
        if (product.quantity_in_stock !== null && qty > product.quantity_in_stock) {
          throw AppError.validation(`Item ${i + 1}: insufficient stock. Available: ${product.quantity_in_stock}, Required: ${qty}`);
        }
      }
    }
  }

  _insertItemsAndDeductStock(txDb, instantBillId, items, billType, cgstRate, sgstRate, igstRate, invoiceNumber, userId, movementNotePrefix = 'Instant bill sale') {
    for (let i = 0; i < items.length; i++) {
      const item = items[i];
      const product = item.item_type === 'inventory' && item.product_id
        ? txDb.prepare('SELECT * FROM products WHERE id = ?').get(item.product_id)
        : null;
      const qty = parseFloat(item.quantity) || 1;
      const rate = parseFloat(item.rate) || 0;
      const total = parseFloat(item.total) || 0;

      txDb.prepare(`
        INSERT INTO instant_bill_items (
          instant_bill_id, item_type, product_id, description, category_id, hsn_code,
          metal, purity, gross_weight, net_weight, stone_weight,
          making_charge, wastage_percentage, wastage_amount,
          rate, quantity, discount_percentage, discount_amount,
          taxable_amount, cgst_rate, sgst_rate, igst_rate,
          cgst_amount, sgst_amount, igst_amount, total, sort_order
        ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)
      `).run(
        instantBillId,
        item.item_type,
        item.product_id || null,
        String(item.description).trim(),
        item.category_id || (product ? product.category_id : null),
        item.hsn_code || (product ? product.hsn_code : null),
        item.metal || (product ? product.metal : null),
        item.purity || (product ? product.purity : null),
        item.gross_weight !== undefined && item.gross_weight !== '' ? item.gross_weight : (product ? product.gross_weight : null),
        item.net_weight !== undefined && item.net_weight !== '' ? item.net_weight : (product ? product.net_weight : null),
        item.stone_weight || null,
        parseFloat(item.making_charge) || 0,
        parseFloat(item.wastage_percentage) || 0,
        parseFloat(item.wastage_amount) || 0,
        rate,
        qty,
        parseFloat(item.discount_percentage) || 0,
        parseFloat(item.discount_amount) || 0,
        parseFloat(item.taxable_amount) || 0,
        billType === 'gst' ? (parseFloat(item.cgst_rate) || cgstRate) : 0,
        billType === 'gst' ? (parseFloat(item.sgst_rate) || sgstRate) : 0,
        billType === 'gst' ? (parseFloat(item.igst_rate) || igstRate) : 0,
        parseFloat(item.cgst_amount) || 0,
        parseFloat(item.sgst_amount) || 0,
        parseFloat(item.igst_amount) || 0,
        total,
        i + 1
      );

      if (item.item_type === 'inventory' && product) {
        const newQty = round2(Math.max(0, (product.quantity_in_stock || 0) - qty));
        txDb.prepare(`
          INSERT INTO inventory_movements (product_id, movement_type, quantity_before, quantity_change, quantity_after, bill_id, user_id, notes)
          VALUES (?, 'sold', ?, ?, ?, NULL, ?, ?)
        `).run(product.id, product.quantity_in_stock, -qty, newQty, userId, `${movementNotePrefix} ${invoiceNumber}`);
        txDb.prepare('UPDATE products SET quantity_in_stock = ?, updated_at = ? WHERE id = ?')
          .run(newQty, new Date().toISOString(), product.id);
      }
    }
  }

  _restoreStockForBill(txDb, instantBillId, invoiceNumber, userId, notePrefix) {
    const items = txDb.prepare('SELECT * FROM instant_bill_items WHERE instant_bill_id = ?').all(instantBillId);
    for (const item of items) {
      if (item.item_type === 'inventory' && item.product_id) {
        const product = txDb.prepare('SELECT * FROM products WHERE id = ?').get(item.product_id);
        if (product) {
          const qtyChange = parseFloat(item.quantity) || 0;
          const newQty = round2((product.quantity_in_stock || 0) + qtyChange);
          txDb.prepare(`
            INSERT INTO inventory_movements (product_id, movement_type, quantity_before, quantity_change, quantity_after, bill_id, user_id, notes)
            VALUES (?, 'returned', ?, ?, ?, NULL, ?, ?)
          `).run(product.id, product.quantity_in_stock, qtyChange, newQty, userId, `${notePrefix} ${invoiceNumber}`);
          txDb.prepare('UPDATE products SET quantity_in_stock = ?, updated_at = ? WHERE id = ?')
            .run(newQty, new Date().toISOString(), product.id);
        }
      }
    }
  }

  _flushStrict() {
    try {
      const db = getDb();
      if (db && typeof db.flushSync === 'function') {
        db.flushSync({ strict: true });
      }
    } catch (err) {
      throw AppError.internal(`Failed to save instant bill to storage drive: ${err.message}`);
    }
  }

  getById(id) {
    const billId = validateId(id, 'Instant Bill ID');
    const db = getDb();
    const bill = db.prepare('SELECT * FROM instant_bills WHERE id = ?').get(billId);
    if (!bill) throw AppError.notFound('Instant Bill');
    const items = db.prepare('SELECT * FROM instant_bill_items WHERE instant_bill_id = ? ORDER BY sort_order ASC, id ASC').all(billId);
    const settings = db.prepare('SELECT * FROM shop_settings WHERE id = 1').get() || {};
    return { ...bill, items, settings };
  }

  search(query = {}) {
    const { page, pageSize, offset } = parsePagination(query);
    const db = getDb();
    const conditions = [];
    const params = [];

    if (query.status && query.status !== 'all') {
      conditions.push('status = ?');
      params.push(query.status);
    }
    if (query.bill_type && query.bill_type !== 'all') {
      conditions.push('bill_type = ?');
      params.push(query.bill_type);
    }
    if (query.date_from) {
      conditions.push('bill_date >= ?');
      params.push(query.date_from);
    }
    if (query.date_to) {
      conditions.push('bill_date <= ?');
      params.push(query.date_to);
    }
    if (query.search && String(query.search).trim()) {
      const like = `%${String(query.search).trim()}%`;
      conditions.push('(invoice_number LIKE ? OR customer_name LIKE ? OR customer_phone LIKE ? OR customer_address LIKE ? OR notes LIKE ?)');
      params.push(like, like, like, like, like);
    }

    const where = conditions.length > 0 ? `WHERE ${conditions.join(' AND ')}` : '';
    const total = db.prepare(`SELECT COUNT(*) as count FROM instant_bills ${where}`).get(...params).count;
    const data = db.prepare(`
      SELECT * FROM instant_bills ${where}
      ORDER BY id DESC LIMIT ? OFFSET ?
    `).all(...params, pageSize, offset);

    return { data, pagination: buildMeta(total, page, pageSize) };
  }

  create(data = {}, userId = null) {
    const billType = validateEnum(data.bill_type || 'non_gst', VALID_BILL_TYPES, 'Bill type');
    const paymentMethod = validateEnum(data.payment_method || 'cash', VALID_PAYMENT_METHODS, 'Payment method');
    const billDate = data.bill_date ? validateDate(data.bill_date) : new Date().toISOString().split('T')[0];
    const customerName = validateOptionalString(data.customer_name, 120) || 'Walk-in Customer';
    const customerPhone = validateOptionalString(data.customer_phone, 30);
    const customerAddress = validateOptionalString(data.customer_address, 250);
    const paymentReference = validateOptionalString(data.payment_reference, 100);
    const notes = validateOptionalString(data.notes, 500);

    const grandTotal = validateAmount(data.grand_total !== undefined ? data.grand_total : 0, 'Grand total');
    // Instant bills are paid-in-full counter bills (no anonymous Khata dues)
    const paidAmount = grandTotal;
    const cgstRate = billType === 'gst' ? (parseFloat(data.cgst_rate) || 0) : 0;
    const sgstRate = billType === 'gst' ? (parseFloat(data.sgst_rate) || 0) : 0;
    const igstRate = billType === 'gst' ? (parseFloat(data.igst_rate) || 0) : 0;

    const createdId = TransactionManager.execute((txDb) => {
      this._validateItems(txDb, data.items);

      let invoiceNumber = data.invoice_number ? String(data.invoice_number).trim() : this.generateNextInvoiceNumber();
      if (!invoiceNumber) invoiceNumber = this.generateNextInvoiceNumber();
      const dup = txDb.prepare('SELECT id FROM instant_bills WHERE invoice_number = ?').get(invoiceNumber);
      if (dup) {
        throw AppError.validation(`Instant bill number '${invoiceNumber}' already exists`);
      }

      txDb.prepare(`
        INSERT INTO instant_bills (
          invoice_number, bill_type, customer_name, customer_phone, customer_address, user_id, bill_date,
          subtotal, discount_percentage, discount_amount,
          making_charge_total, stone_charge_total, wastage_total,
          taxable_amount, cgst_rate, sgst_rate, igst_rate,
          cgst_amount, sgst_amount, igst_amount,
          tax_total, round_off, grand_total,
          paid_amount, payment_method, payment_reference, payment_status, notes, status
        ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, 'paid', ?, 'active')
      `).run(
        invoiceNumber,
        billType,
        customerName,
        customerPhone,
        customerAddress,
        userId,
        billDate,
        validateAmount(data.subtotal || 0, 'Subtotal'),
        parseFloat(data.discount_percentage) || 0,
        validateAmount(data.discount_amount || 0, 'Discount amount'),
        validateAmount(data.making_charge_total || 0, 'Making charge total'),
        validateAmount(data.stone_charge_total || 0, 'Stone charge total'),
        validateAmount(data.wastage_total || 0, 'Wastage total'),
        validateAmount(data.taxable_amount || 0, 'Taxable amount'),
        cgstRate,
        sgstRate,
        igstRate,
        validateAmount(data.cgst_amount || 0, 'CGST amount'),
        validateAmount(data.sgst_amount || 0, 'SGST amount'),
        validateAmount(data.igst_amount || 0, 'IGST amount'),
        validateAmount(data.tax_total || 0, 'Tax total'),
        parseFloat(data.round_off) || 0,
        grandTotal,
        paidAmount,
        paymentMethod,
        paymentReference,
        notes
      );

      const instantBillId = txDb.lastInsertRowid;
      this._insertItemsAndDeductStock(txDb, instantBillId, data.items, billType, cgstRate, sgstRate, igstRate, invoiceNumber, userId, 'Instant bill sale');
      audit.log(userId, 'INSTANT_BILL_CREATED', 'instant_bill', instantBillId, `Created instant bill ${invoiceNumber} for ${customerName} (₹${grandTotal.toFixed(2)})`);
      return instantBillId;
    });

    this._flushStrict();
    return this.getById(createdId);
  }

  update(id, data = {}, userId = null) {
    const billId = validateId(id, 'Instant Bill ID');
    const billType = validateEnum(data.bill_type || 'non_gst', VALID_BILL_TYPES, 'Bill type');
    const paymentMethod = validateEnum(data.payment_method || 'cash', VALID_PAYMENT_METHODS, 'Payment method');
    const billDate = data.bill_date ? validateDate(data.bill_date) : new Date().toISOString().split('T')[0];
    const customerName = validateOptionalString(data.customer_name, 120) || 'Walk-in Customer';
    const customerPhone = validateOptionalString(data.customer_phone, 30);
    const customerAddress = validateOptionalString(data.customer_address, 250);
    const paymentReference = validateOptionalString(data.payment_reference, 100);
    const notes = validateOptionalString(data.notes, 500);
    const grandTotal = validateAmount(data.grand_total !== undefined ? data.grand_total : 0, 'Grand total');
    const cgstRate = billType === 'gst' ? (parseFloat(data.cgst_rate) || 0) : 0;
    const sgstRate = billType === 'gst' ? (parseFloat(data.sgst_rate) || 0) : 0;
    const igstRate = billType === 'gst' ? (parseFloat(data.igst_rate) || 0) : 0;

    TransactionManager.execute((txDb) => {
      const existing = txDb.prepare('SELECT * FROM instant_bills WHERE id = ?').get(billId);
      if (!existing) throw AppError.notFound('Instant Bill');
      if (existing.status !== 'active') {
        throw AppError.invalidOperation('Cannot edit a cancelled instant bill.');
      }

      // Restore old inventory stock BEFORE validating new quantities so keeping/modifying existing items works accurately
      this._restoreStockForBill(txDb, billId, existing.invoice_number, userId, 'Instant bill edit restore');
      this._validateItems(txDb, data.items);

      txDb.prepare('DELETE FROM instant_bill_items WHERE instant_bill_id = ?').run(billId);
      txDb.prepare(`
        UPDATE instant_bills SET
          bill_type = ?, customer_name = ?, customer_phone = ?, customer_address = ?, bill_date = ?,
          subtotal = ?, discount_percentage = ?, discount_amount = ?,
          making_charge_total = ?, stone_charge_total = ?, wastage_total = ?,
          taxable_amount = ?, cgst_rate = ?, sgst_rate = ?, igst_rate = ?,
          cgst_amount = ?, sgst_amount = ?, igst_amount = ?,
          tax_total = ?, round_off = ?, grand_total = ?,
          paid_amount = ?, payment_method = ?, payment_reference = ?, payment_status = 'paid',
          notes = ?, updated_at = ?
        WHERE id = ?
      `).run(
        billType,
        customerName,
        customerPhone,
        customerAddress,
        billDate,
        validateAmount(data.subtotal || 0, 'Subtotal'),
        parseFloat(data.discount_percentage) || 0,
        validateAmount(data.discount_amount || 0, 'Discount amount'),
        validateAmount(data.making_charge_total || 0, 'Making charge total'),
        validateAmount(data.stone_charge_total || 0, 'Stone charge total'),
        validateAmount(data.wastage_total || 0, 'Wastage total'),
        validateAmount(data.taxable_amount || 0, 'Taxable amount'),
        cgstRate,
        sgstRate,
        igstRate,
        validateAmount(data.cgst_amount || 0, 'CGST amount'),
        validateAmount(data.sgst_amount || 0, 'SGST amount'),
        validateAmount(data.igst_amount || 0, 'IGST amount'),
        validateAmount(data.tax_total || 0, 'Tax total'),
        parseFloat(data.round_off) || 0,
        grandTotal,
        grandTotal,
        paymentMethod,
        paymentReference,
        notes,
        new Date().toISOString(),
        billId
      );

      this._insertItemsAndDeductStock(txDb, billId, data.items, billType, cgstRate, sgstRate, igstRate, existing.invoice_number, userId, 'Instant bill edited sale');
      audit.log(userId, 'INSTANT_BILL_UPDATED', 'instant_bill', billId, `Updated instant bill ${existing.invoice_number} (₹${grandTotal.toFixed(2)})`);
    });

    this._flushStrict();
    return this.getById(billId);
  }

  cancel(id, data = {}, userId = null) {
    const billId = validateId(id, 'Instant Bill ID');
    const reason = data && data.reason ? validateString(data.reason, 'Cancellation reason', 500) : 'Cancelled by user';

    TransactionManager.execute((txDb) => {
      const existing = txDb.prepare('SELECT * FROM instant_bills WHERE id = ?').get(billId);
      if (!existing) throw AppError.notFound('Instant Bill');
      if (existing.status !== 'active') {
        throw AppError.invalidOperation('Instant bill is already ' + existing.status);
      }

      this._restoreStockForBill(txDb, billId, existing.invoice_number, userId, 'Instant bill cancelled');
      txDb.prepare(`UPDATE instant_bills SET status = 'cancelled', cancellation_reason = ?, updated_at = ? WHERE id = ?`)
        .run(reason, new Date().toISOString(), billId);
      audit.log(userId, 'INSTANT_BILL_CANCELLED', 'instant_bill', billId, `Cancelled instant bill ${existing.invoice_number}: ${reason}`);
    });

    this._flushStrict();
    return { cancelled: true };
  }

  delete(id, userId = null) {
    const billId = validateId(id, 'Instant Bill ID');

    TransactionManager.execute((txDb) => {
      const existing = txDb.prepare('SELECT * FROM instant_bills WHERE id = ?').get(billId);
      if (!existing) throw AppError.notFound('Instant Bill');

      if (existing.status === 'active') {
        this._restoreStockForBill(txDb, billId, existing.invoice_number, userId, 'Instant bill deleted');
      }
      txDb.prepare('DELETE FROM instant_bill_items WHERE instant_bill_id = ?').run(billId);
      txDb.prepare('DELETE FROM instant_bills WHERE id = ?').run(billId);
      audit.log(userId, 'INSTANT_BILL_DELETED', 'instant_bill', billId, `Deleted instant bill ${existing.invoice_number} (${existing.customer_name})`);
    });

    this._flushStrict();
    return { deleted: true };
  }
}

module.exports = new InstantBillService();
