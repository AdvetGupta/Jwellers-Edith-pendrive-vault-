const assert = require('assert');
const fs = require('fs');
const os = require('os');
const path = require('path');

const connection = require('../database/connection');
const { initialize } = require('../database/init');
const { instantBillService, productService, reportService } = require('../services');
const vaultSyncService = require('../services/vault_sync.service');

async function run() {
  const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'je-inst-'));
  const dbPath = path.join(tmpDir, 'test.db');
  console.log('\n=== Instant Billing Test Suite ===\n');

  await initialize(dbPath);
  const db = connection.getDb();

  // Seed owner
  db.prepare(`
    INSERT INTO users (username, password_hash, display_name, role_id, is_active)
    VALUES ('owner_inst', 'hash', 'Owner', 1, 1)
  `).run();
  const ownerId = db.prepare("SELECT id FROM users WHERE username = 'owner_inst'").get().id;

  const sv = db.prepare('SELECT schema_version FROM app_settings WHERE id = 1').get().schema_version;
  assert.strictEqual(sv, 9, 'Schema version should be v9');
  console.log('  PASS 1: Schema v9 & instant_bills tables initialized.');

  const cat = db.prepare('SELECT id FROM categories LIMIT 1').get();
  const prod = productService.create({
    product_name: 'Silver Coin 10g',
    category_id: cat ? cat.id : null,
    metal: 'silver',
    purity: '999',
    gross_weight: 10,
    net_weight: 10,
    quantity_in_stock: 10,
    selling_price: 1000
  }, ownerId);

  const customersBefore = db.prepare('SELECT COUNT(*) as c FROM customers').get().c;
  const khataBefore = db.prepare('SELECT COUNT(*) as c FROM khata_transactions').get().c;

  // 2. Create Instant Bill
  const year = new Date().getFullYear();
  const nextNo = instantBillService.generateNextInvoiceNumber();
  assert.strictEqual(nextNo, `INST-${year}-0001`, 'First instant invoice number');

  const bill1 = instantBillService.create({
    bill_type: 'gst',
    customer_name: 'Walk-in Buyer',
    customer_phone: '9876543210',
    customer_address: 'Indore, MP',
    payment_method: 'upi',
    payment_reference: 'UTR-001',
    subtotal: 2000,
    making_charge_total: 200,
    taxable_amount: 2200,
    cgst_rate: 1.5,
    sgst_rate: 1.5,
    cgst_amount: 33,
    sgst_amount: 33,
    tax_total: 66,
    grand_total: 2266,
    items: [{
      item_type: 'inventory',
      product_id: prod.id,
      description: 'Silver Coin 10g',
      quantity: 2,
      rate: 1000,
      making_charge: 200,
      taxable_amount: 2200,
      cgst_amount: 33,
      sgst_amount: 33,
      total: 2266
    }]
  }, ownerId);

  assert.strictEqual(bill1.invoice_number, `INST-${year}-0001`);
  assert.strictEqual(bill1.customer_address, 'Indore, MP');
  assert.strictEqual(bill1.payment_status, 'paid');
  assert.strictEqual(instantBillService.search({ search: 'Indore' }).data.length, 1, 'Search matches customer_address');
  assert.strictEqual(bill1.paid_amount, 2266);
  assert.strictEqual(db.prepare('SELECT COUNT(*) as c FROM customers').get().c, customersBefore, 'No customer row created');
  assert.strictEqual(db.prepare('SELECT COUNT(*) as c FROM khata_transactions').get().c, khataBefore, 'No khata row created');
  assert.strictEqual(db.prepare('SELECT quantity_in_stock FROM products WHERE id = ?').get(prod.id).quantity_in_stock, 8, 'Stock deducted by 2');
  console.log('  PASS 2: Instant bill created, isolated from Customers & Khata, stock deducted.');

  // 3. Reports include active Instant Bill
  const dash = reportService.getDashboardData();
  assert.strictEqual(dash.todaySales.billCount, 1, 'Today sales includes instant bill');
  assert.strictEqual(dash.todaySales.totalRevenue, 2266, 'Today revenue includes instant bill');
  console.log('  PASS 3: Dashboard & reports include active instant bills.');

  // 4. Edit Instant Bill (qty 2 -> 3, verify stock restored & re-deducted properly -> 7 remaining)
  const edited = instantBillService.update(bill1.id, {
    bill_type: 'non_gst',
    customer_name: 'Edited Buyer',
    payment_method: 'cash',
    subtotal: 3000,
    grand_total: 3000,
    items: [{
      item_type: 'inventory',
      product_id: prod.id,
      description: 'Silver Coin 10g',
      quantity: 3,
      rate: 1000,
      total: 3000
    }]
  }, ownerId);
  assert.strictEqual(edited.customer_name, 'Edited Buyer');
  assert.strictEqual(edited.grand_total, 3000);
  assert.strictEqual(db.prepare('SELECT quantity_in_stock FROM products WHERE id = ?').get(prod.id).quantity_in_stock, 7, 'Stock adjusted to 7 after edit');
  console.log('  PASS 4: Instant bill edited cleanly & stock adjusted accurately.');

  // 5. Cancel Instant Bill (restores stock back to 10, excluded from dashboard)
  instantBillService.cancel(bill1.id, { reason: 'Customer changed mind' }, ownerId);
  assert.strictEqual(db.prepare('SELECT status FROM instant_bills WHERE id = ?').get(bill1.id).status, 'cancelled');
  assert.strictEqual(db.prepare('SELECT quantity_in_stock FROM products WHERE id = ?').get(prod.id).quantity_in_stock, 10, 'Stock restored on cancel');
  assert.strictEqual(reportService.getDashboardData().todaySales.billCount, 0, 'Cancelled instant bill excluded from reports');
  console.log('  PASS 5: Instant bill cancel restores stock & excludes from reports.');

  // 6. Delete already-cancelled Instant Bill (must NOT double-restore stock!)
  instantBillService.delete(bill1.id, ownerId);
  assert.strictEqual(db.prepare('SELECT COUNT(*) as c FROM instant_bills').get().c, 0);
  assert.strictEqual(db.prepare('SELECT quantity_in_stock FROM products WHERE id = ?').get(prod.id).quantity_in_stock, 10, 'No double stock restore');
  console.log('  PASS 6: Deleting cancelled instant bill does not double-restore stock.');

  // 7. Create & delete active Instant Bill (must restore stock!)
  const bill2 = instantBillService.create({
    bill_type: 'non_gst',
    subtotal: 1000,
    grand_total: 1000,
    payment_method: 'cash',
    items: [{
      item_type: 'inventory',
      product_id: prod.id,
      description: 'Silver Coin 10g',
      quantity: 1,
      rate: 1000,
      total: 1000
    }]
  }, ownerId);
  assert.strictEqual(db.prepare('SELECT quantity_in_stock FROM products WHERE id = ?').get(prod.id).quantity_in_stock, 9);
  instantBillService.delete(bill2.id, ownerId);
  assert.strictEqual(db.prepare('SELECT quantity_in_stock FROM products WHERE id = ?').get(prod.id).quantity_in_stock, 10, 'Active delete restores stock');
  console.log('  PASS 7: Deleting active instant bill restores stock & flushes to disk.');

  // Verify persisted on disk
  assert.ok(fs.existsSync(dbPath) && fs.statSync(dbPath).size > 0, 'Database file flushed directly to disk');
  connection.close();

  // 8. Two-Way Sync: merge distinct instant bills & items between two drives (idempotent)
  const dirA = path.join(tmpDir, 'driveA');
  const dirB = path.join(tmpDir, 'driveB');
  fs.mkdirSync(dirA, { recursive: true });
  fs.mkdirSync(dirB, { recursive: true });
  const dbPathA = path.join(dirA, 'jwellers_edith.db');
  const dbPathB = path.join(dirB, 'jwellers_edith.db');

  await initialize(dbPathA);
  const dbA = connection.getDb();
  dbA.prepare(`INSERT INTO users (username, password_hash, display_name, role_id, is_active) VALUES ('owner_a', 'h', 'Owner A', 1, 1)`).run();
  const userA = dbA.prepare("SELECT id FROM users WHERE username = 'owner_a'").get().id;
  instantBillService.create({
    invoice_number: `INST-${year}-0101`,
    bill_type: 'non_gst',
    customer_name: 'Drive A Walk-in',
    customer_address: 'Bhopal',
    payment_method: 'cash',
    subtotal: 1500,
    grand_total: 1500,
    items: [{ item_type: 'manual', description: 'Silver Ring A', quantity: 1, rate: 1500, total: 1500 }]
  }, userA);
  // Shared conflicting invoice on A (active, Rs 5000, 1 item)
  instantBillService.create({
    invoice_number: `INST-${year}-0200`,
    bill_type: 'non_gst',
    customer_name: 'Conflict A',
    payment_method: 'cash',
    subtotal: 5000,
    grand_total: 5000,
    items: [{ item_type: 'manual', description: 'Item Only On A', quantity: 1, rate: 5000, total: 5000 }]
  }, userA);
  connection.close();

  await initialize(dbPathB);
  const dbB = connection.getDb();
  dbB.prepare(`INSERT INTO users (username, password_hash, display_name, role_id, is_active) VALUES ('owner_b', 'h', 'Owner B', 1, 1)`).run();
  const userB = dbB.prepare("SELECT id FROM users WHERE username = 'owner_b'").get().id;
  instantBillService.create({
    invoice_number: `INST-${year}-0102`,
    bill_type: 'non_gst',
    customer_name: 'Drive B Walk-in',
    payment_method: 'upi',
    subtotal: 2500,
    grand_total: 2500,
    items: [{ item_type: 'manual', description: 'Gold Stud B', quantity: 1, rate: 2500, total: 2500 }]
  }, userB);
  // Shared conflicting invoice on B (cancelled, Rs 6000, 2 different items)
  const bConflict = instantBillService.create({
    invoice_number: `INST-${year}-0200`,
    bill_type: 'non_gst',
    customer_name: 'Conflict B',
    payment_method: 'card',
    subtotal: 6000,
    grand_total: 6000,
    items: [
      { item_type: 'manual', description: 'Item B1', quantity: 1, rate: 4000, total: 4000 },
      { item_type: 'manual', description: 'Item B2', quantity: 1, rate: 2000, total: 2000 }
    ]
  }, userB);
  instantBillService.cancel(bConflict.id, { reason: 'Returned at counter' }, userB);
  connection.close();

  const preview = await vaultSyncService.previewSync(dbPathA, dbPathB);
  assert.ok(preview.additionsToLocal.some(a => a.table === 'instant_bills' && a.key === `inst-${year}-0102`.toLowerCase()), 'Preview detects B -> A instant bill');
  assert.ok(preview.additionsToRemote.some(a => a.table === 'instant_bills' && a.key === `inst-${year}-0101`.toLowerCase()), 'Preview detects A -> B instant bill');
  assert.ok(preview.conflicts.some(c => c.table === 'instant_bills' && c.key === `inst-${year}-0200`.toLowerCase()), 'Preview detects conflicting instant bill');

  // Sync with skip: both sides receive the other's unique instant bill + item, conflict stays unmixed
  await vaultSyncService.executeSync(dbPathA, dbPathB, { conflictPolicy: 'skip' });

  await initialize(dbPathA);
  let checkA = connection.getDb();
  assert.strictEqual(checkA.prepare('SELECT COUNT(*) as c FROM instant_bills').get().c, 3, 'Drive A has 3 instant bills after sync');
  assert.strictEqual(checkA.prepare('SELECT COUNT(*) as c FROM customers').get().c, 0, 'Sync did not create fake customers on A');
  assert.strictEqual(checkA.prepare('SELECT COUNT(*) as c FROM khata_transactions').get().c, 0, 'Sync did not create khata rows on A');
  const a0102 = checkA.prepare('SELECT id FROM instant_bills WHERE invoice_number = ?').get(`INST-${year}-0102`);
  const a0102Items = checkA.prepare('SELECT description FROM instant_bill_items WHERE instant_bill_id = ?').all(a0102.id);
  assert.strictEqual(a0102Items.length, 1);
  assert.strictEqual(a0102Items[0].description, 'Gold Stud B', 'Item remapped cleanly onto synced instant bill on A');
  const a0200 = checkA.prepare('SELECT id, grand_total, status FROM instant_bills WHERE invoice_number = ?').get(`INST-${year}-0200`);
  const a0200Items = checkA.prepare('SELECT description FROM instant_bill_items WHERE instant_bill_id = ?').all(a0200.id);
  assert.strictEqual(a0200.grand_total, 5000, 'Skip kept A header');
  assert.strictEqual(a0200.status, 'active', 'Skip kept A status');
  assert.strictEqual(a0200Items.length, 1, 'Skip did NOT mix B items into A conflicting bill');
  assert.strictEqual(a0200Items[0].description, 'Item Only On A');
  connection.close();

  await initialize(dbPathB);
  let checkB = connection.getDb();
  assert.strictEqual(checkB.prepare('SELECT COUNT(*) as c FROM instant_bills').get().c, 3, 'Drive B has 3 instant bills after sync');
  const b0101 = checkB.prepare('SELECT id, customer_address FROM instant_bills WHERE invoice_number = ?').get(`INST-${year}-0101`);
  assert.strictEqual(b0101.customer_address, 'Bhopal', 'customer_address synced cleanly across drives');
  assert.strictEqual(checkB.prepare('SELECT description FROM instant_bill_items WHERE instant_bill_id = ?').get(b0101.id).description, 'Silver Ring A');
  const b0200 = checkB.prepare('SELECT id, grand_total, status FROM instant_bills WHERE invoice_number = ?').get(`INST-${year}-0200`);
  assert.strictEqual(b0200.grand_total, 6000, 'Skip kept B header');
  assert.strictEqual(b0200.status, 'cancelled', 'Skip kept B cancelled status');
  assert.strictEqual(checkB.prepare('SELECT COUNT(*) as c FROM instant_bill_items WHERE instant_bill_id = ?').get(b0200.id).c, 2, 'Skip did NOT mix A item into B conflicting bill');
  connection.close();

  // Re-run skip sync -> idempotent (no duplicate bills or items!)
  const resAgain = await vaultSyncService.executeSync(dbPathA, dbPathB, { conflictPolicy: 'skip' });
  assert.strictEqual(resAgain.stats.addedToLocal, 0, 'Idempotent: 0 added to A on re-sync');
  assert.strictEqual(resAgain.stats.addedToRemote, 0, 'Idempotent: 0 added to B on re-sync');
  console.log('  PASS 8: 2-Way Sync merges instant bills & items cleanly and is idempotent.');
  console.log('  PASS 9: Conflict policy "skip" keeps conflicting headers & line items unmixed.');

  // 10. Resolve conflict with keep_remote -> A gets B's cancelled header AND B's 2 items (replacing A's 1 item)
  await vaultSyncService.executeSync(dbPathA, dbPathB, {
    conflictPolicy: 'skip',
    conflictDecisions: { [`instant_bills:inst-${year}-0200`.toLowerCase()]: 'keep_remote' }
  });
  await initialize(dbPathA);
  checkA = connection.getDb();
  const aResolved = checkA.prepare('SELECT id, grand_total, status, cancellation_reason FROM instant_bills WHERE invoice_number = ?').get(`INST-${year}-0200`);
  assert.strictEqual(aResolved.grand_total, 6000, 'Resolved header grand_total updated to remote');
  assert.strictEqual(aResolved.status, 'cancelled', 'Resolved status updated to cancelled');
  assert.strictEqual(aResolved.cancellation_reason, 'Returned at counter');
  const aResolvedItems = checkA.prepare('SELECT description FROM instant_bill_items WHERE instant_bill_id = ? ORDER BY sort_order ASC').all(aResolved.id);
  assert.deepStrictEqual(aResolvedItems.map(r => r.description), ['Item B1', 'Item B2'], 'Resolved items replaced cleanly with winner items');
  connection.close();

  // After resolution, preview shows 0 changes & 0 conflicts
  const cleanPreview = await vaultSyncService.previewSync(dbPathA, dbPathB);
  assert.strictEqual(cleanPreview.summary.totalChanges, 0, 'Both drives fully converged after conflict resolution');
  console.log('  PASS 10: Conflict resolution (keep_remote) replaces header & items cleanly and converges.');

  fs.rmSync(tmpDir, { recursive: true, force: true });
  console.log('\nALL 10/10 INSTANT BILLING TESTS PASSED!\n');
}

run()
  .then(() => process.exit(0))
  .catch((err) => {
    console.error('INSTANT BILLING TEST FAILED:', err);
    process.exit(1);
  });
