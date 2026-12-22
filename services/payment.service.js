const { paymentRepository, billRepository, customerRepository } = require('../repositories');
const { AppError } = require('../errors/app-error');
const { validateId, validateAmount, validateEnum, validateDate, validateOptionalString } = require('../validation');
const { VALID_PAYMENT_METHODS } = require('../validation/schemas');
const TransactionManager = require('../database/transaction_manager');
const audit = require('../logging/audit');

function round2(n) {
  return Math.round((Number(n) || 0) * 100) / 100;
}

class PaymentService {
  create(data, userId) {
    const customerId = validateId(data.customer_id, 'Customer ID');
    const customer = customerRepository.findById(customerId);
    if (!customer || customer.is_deleted) {
      throw AppError.notFound('Customer');
    }

    const amount = validateAmount(data.amount, 'Payment amount');
    if (amount <= 0) {
      throw AppError.validation('Payment amount must be positive');
    }

    const paymentMethod = validateEnum(data.payment_method, VALID_PAYMENT_METHODS, 'Payment method');
    const paymentDate = data.payment_date ? validateDate(data.payment_date) : new Date().toISOString().split('T')[0];
    const referenceNumber = validateOptionalString(data.reference_number, 100);
    const notes = validateOptionalString(data.notes, 500);
    const billId = data.bill_id ? validateId(data.bill_id, 'Bill ID') : null;

    if (billId) {
      const bill = billRepository.findById(billId);
      if (!bill) throw AppError.notFound('Bill');
      if (bill.customer_id !== customerId) {
        throw AppError.validation('Selected bill does not belong to this customer');
      }
      if (bill.status !== 'active') {
        throw AppError.validation('Cannot link payment to a cancelled bill');
      }
    }

    const khataService = require('./khata.service');

    const createdId = TransactionManager.execute((txDb) => {
      const before = khataService.captureCustomerSnapshot(txDb, customerId, {
        billIds: billId ? [billId] : []
      });

      const payResult = txDb.prepare(`
        INSERT INTO payments (customer_id, user_id, payment_date, amount, payment_method, reference_number, notes, type)
        VALUES (?, ?, ?, ?, ?, ?, ?, ?)
      `).run(
        customerId, userId, paymentDate, amount, paymentMethod, referenceNumber, notes,
        billId ? 'bill_payment' : 'khata_payment'
      );
      const paymentId = txDb.lastInsertRowid;

      if (billId) {
        const bill = txDb.prepare('SELECT * FROM bills WHERE id = ?').get(billId);
        const alreadyPaidRow = txDb.prepare(
          'SELECT COALESCE(SUM(amount), 0) as total FROM payment_allocations WHERE bill_id = ?'
        ).get(billId);
        const alreadyPaid = round2(alreadyPaidRow ? alreadyPaidRow.total : 0);
        const remainingRoom = round2(Math.max(0, bill.grand_total - alreadyPaid));
        const allocAmount = round2(Math.min(amount, remainingRoom));

        if (allocAmount > 0) {
          txDb.prepare(`
            INSERT INTO payment_allocations (payment_id, bill_id, amount) VALUES (?, ?, ?)
          `).run(paymentId, billId, allocAmount);
        }

        const totalPaid = round2(alreadyPaid + allocAmount);
        const newPaid = Math.min(totalPaid, round2(bill.grand_total));
        const balance = round2(Math.max(0, bill.grand_total - newPaid));
        const status = newPaid >= bill.grand_total ? 'paid' : (newPaid > 0 ? 'partial' : 'unpaid');

        txDb.prepare(`
          UPDATE bills SET paid_amount = ?, balance_amount = ?, payment_status = ?, updated_at = ? WHERE id = ?
        `).run(newPaid, balance, status, new Date().toISOString(), billId);
      }

      const currentKhata = txDb.prepare(`
        SELECT COALESCE(balance, 0) as balance FROM khata_transactions WHERE customer_id = ? ORDER BY id DESC LIMIT 1
      `).get(customerId);
      const khataBefore = round2(currentKhata ? currentKhata.balance : 0);
      const khataAfter = round2(khataBefore - amount);

      txDb.prepare(`
        INSERT INTO khata_transactions (customer_id, transaction_date, transaction_type, debit, credit, balance, payment_id, bill_id, user_id, notes)
        VALUES (?, ?, 'payment', 0, ?, ?, ?, ?, ?, ?)
      `).run(customerId, paymentDate, amount, khataAfter, paymentId, billId, userId, notes || 'Payment received');

      const after = khataService.captureCustomerSnapshot(txDb, customerId, {
        billIds: billId ? [billId] : []
      });
      khataService.pushUndoSnapshot(txDb, customerId, `Payment ₹${amount.toFixed(2)}`, before, after);

      audit.log(userId, 'PAYMENT_CREATED', 'payment', paymentId,
        `Payment of ₹${amount.toFixed(2)} recorded for ${customer.name} (${paymentMethod})`);

      return paymentId;
    });

    return paymentRepository.findById(createdId);
  }

  search(query) {
    return paymentRepository.search(query);
  }

  getForBill(billId) {
    const bill = billRepository.findById(billId);
    if (!bill) throw AppError.notFound('Bill');

    const allocations = paymentRepository.getDb().prepare(`
      SELECT pa.*, p.payment_date, p.payment_method, p.reference_number, p.notes, p.created_at
      FROM payment_allocations pa
      JOIN payments p ON p.id = pa.payment_id
      WHERE pa.bill_id = ?
      ORDER BY pa.created_at ASC
    `).all(billId);

    return allocations;
  }
}

module.exports = new PaymentService();
