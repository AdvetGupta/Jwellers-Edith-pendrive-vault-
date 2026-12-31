const { getDb } = require('../database/connection');

class ReportService {
  getDashboardData() {
    const db = getDb();
    const today = new Date().toISOString().split('T')[0];
    const sevenDaysAgo = new Date(Date.now() - 7 * 86400000).toISOString().split('T')[0];
    const thirtyDaysAgo = new Date(Date.now() - 30 * 86400000).toISOString().split('T')[0];

    const todaySales = db.prepare(`
      SELECT COUNT(*) as bill_count, COALESCE(SUM(grand_total), 0) as total_revenue
      FROM (
        SELECT bill_date, grand_total, status FROM bills
        UNION ALL
        SELECT bill_date, grand_total, status FROM instant_bills
      ) WHERE DATE(bill_date) = ? AND status = 'active'
    `).get(today);

    const totalCustomers = db.prepare(`SELECT COUNT(*) as count FROM customers WHERE is_deleted = 0`).get().count;

    const outstandingKhata = db.prepare(`
      SELECT ROUND(COALESCE(SUM(k.balance), 0), 2) as total
      FROM khata_transactions k
      JOIN customers c ON c.id = k.customer_id
      WHERE k.id IN (SELECT MAX(id) FROM khata_transactions GROUP BY customer_id)
        AND k.balance > 0
        AND c.is_deleted = 0
    `).get().total;

    const lowStock = db.prepare(`
      SELECT COUNT(*) as count FROM products WHERE quantity_in_stock <= 5 AND is_deleted = 0
    `).get().count;

    const recentBills = db.prepare(`
      SELECT * FROM (
        SELECT b.id, b.invoice_number, b.bill_date, b.grand_total, b.payment_status, b.bill_type,
               c.name as customer_name, b.created_at
        FROM bills b LEFT JOIN customers c ON c.id = b.customer_id
        WHERE b.status = 'active'
        UNION ALL
        SELECT ib.id, ib.invoice_number, ib.bill_date, ib.grand_total, ib.payment_status, ib.bill_type,
               ib.customer_name as customer_name, ib.created_at
        FROM instant_bills ib
        WHERE ib.status = 'active'
      )
      ORDER BY created_at DESC LIMIT 10
    `).all();

    const salesTrend = db.prepare(`
      SELECT DATE(bill_date) as date, COUNT(*) as bill_count, COALESCE(SUM(grand_total), 0) as revenue
      FROM (
        SELECT bill_date, grand_total, status FROM bills
        UNION ALL
        SELECT bill_date, grand_total, status FROM instant_bills
      ) WHERE DATE(bill_date) >= ? AND status = 'active'
      GROUP BY DATE(bill_date) ORDER BY date ASC
    `).all(sevenDaysAgo);

    const paymentMethods = db.prepare(`
      SELECT payment_method, COUNT(*) as count, COALESCE(SUM(amount), 0) as total
      FROM (
        SELECT payment_method, amount, payment_date FROM payments
        UNION ALL
        SELECT payment_method, paid_amount as amount, bill_date as payment_date FROM instant_bills WHERE status = 'active'
      ) WHERE DATE(payment_date) >= ?
      GROUP BY payment_method ORDER BY total DESC
    `).all(thirtyDaysAgo);

    const monthlySales = db.prepare(`
      SELECT strftime('%Y-%m', bill_date) as month, COUNT(*) as bill_count, COALESCE(SUM(grand_total), 0) as revenue
      FROM (
        SELECT bill_date, grand_total, status FROM bills
        UNION ALL
        SELECT bill_date, grand_total, status FROM instant_bills
      ) WHERE bill_date >= ? AND status = 'active'
      GROUP BY strftime('%Y-%m', bill_date) ORDER BY month ASC
    `).all(thirtyDaysAgo);

    const topProducts = db.prepare(`
      SELECT p.product_name, SUM(x.quantity) as qty_sold, COALESCE(SUM(x.total), 0) as revenue
      FROM (
        SELECT bi.product_id, bi.quantity, bi.total
        FROM bill_items bi JOIN bills b ON b.id = bi.bill_id
        WHERE b.status = 'active' AND b.bill_date >= ? AND bi.product_id IS NOT NULL
        UNION ALL
        SELECT ibi.product_id, ibi.quantity, ibi.total
        FROM instant_bill_items ibi JOIN instant_bills ib ON ib.id = ibi.instant_bill_id
        WHERE ib.status = 'active' AND ib.bill_date >= ? AND ibi.product_id IS NOT NULL
      ) x
      JOIN products p ON p.id = x.product_id
      GROUP BY x.product_id ORDER BY qty_sold DESC LIMIT 5
    `).all(thirtyDaysAgo, thirtyDaysAgo);

    return {
      todaySales: {
        billCount: todaySales.bill_count,
        totalRevenue: todaySales.total_revenue
      },
      totalCustomers,
      outstandingKhata,
      lowStockCount: lowStock,
      recentBills,
      salesTrend,
      paymentMethods,
      monthlySales,
      topProducts
    };
  }
}

module.exports = new ReportService();
