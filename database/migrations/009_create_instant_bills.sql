-- Migration v9: Instant (Walk-In / Cash) Bills kept cleanly isolated from Customers & Khata

CREATE TABLE IF NOT EXISTS instant_bills (
    id                  INTEGER PRIMARY KEY AUTOINCREMENT,
    invoice_number      TEXT    NOT NULL UNIQUE,
    bill_type           TEXT    NOT NULL CHECK (bill_type IN ('gst', 'non_gst')),
    customer_name       TEXT    NOT NULL DEFAULT 'Walk-in Customer',
    customer_phone      TEXT,
    customer_address    TEXT,
    user_id             INTEGER REFERENCES users(id),
    bill_date           TEXT    NOT NULL,
    subtotal            REAL    NOT NULL DEFAULT 0,
    discount_percentage REAL    DEFAULT 0,
    discount_amount     REAL    DEFAULT 0,
    making_charge_total REAL    DEFAULT 0,
    stone_charge_total  REAL    DEFAULT 0,
    wastage_total       REAL    DEFAULT 0,
    taxable_amount      REAL    DEFAULT 0,
    cgst_rate           REAL    DEFAULT 0,
    sgst_rate           REAL    DEFAULT 0,
    igst_rate           REAL    DEFAULT 0,
    cgst_amount         REAL    DEFAULT 0,
    sgst_amount         REAL    DEFAULT 0,
    igst_amount         REAL    DEFAULT 0,
    tax_total           REAL    DEFAULT 0,
    round_off           REAL    DEFAULT 0,
    grand_total         REAL    NOT NULL DEFAULT 0,
    paid_amount         REAL    NOT NULL DEFAULT 0,
    payment_method      TEXT    NOT NULL DEFAULT 'cash'
                            CHECK (payment_method IN ('cash', 'upi', 'card', 'other')),
    payment_reference   TEXT,
    payment_status      TEXT    NOT NULL DEFAULT 'paid'
                            CHECK (payment_status IN ('paid', 'partial', 'unpaid')),
    notes               TEXT,
    status              TEXT    NOT NULL DEFAULT 'active'
                            CHECK (status IN ('active', 'cancelled')),
    cancellation_reason TEXT,
    created_at          TEXT    NOT NULL DEFAULT (datetime('now', 'localtime')),
    updated_at          TEXT    NOT NULL DEFAULT (datetime('now', 'localtime'))
);

CREATE TABLE IF NOT EXISTS instant_bill_items (
    id                  INTEGER PRIMARY KEY AUTOINCREMENT,
    instant_bill_id     INTEGER NOT NULL REFERENCES instant_bills(id) ON DELETE CASCADE,
    item_type           TEXT    NOT NULL CHECK (item_type IN ('inventory', 'manual')),
    product_id          INTEGER REFERENCES products(id),
    description         TEXT    NOT NULL,
    category_id         INTEGER REFERENCES categories(id),
    hsn_code            TEXT,
    metal               TEXT,
    purity              TEXT,
    gross_weight        REAL,
    net_weight          REAL,
    stone_weight        REAL,
    making_charge       REAL    DEFAULT 0,
    wastage_percentage  REAL    DEFAULT 0,
    wastage_amount      REAL    DEFAULT 0,
    rate                REAL,
    quantity            REAL    NOT NULL DEFAULT 1,
    discount_percentage REAL    DEFAULT 0,
    discount_amount     REAL    DEFAULT 0,
    taxable_amount      REAL    DEFAULT 0,
    cgst_rate           REAL    DEFAULT 0,
    sgst_rate           REAL    DEFAULT 0,
    igst_rate           REAL    DEFAULT 0,
    cgst_amount         REAL    DEFAULT 0,
    sgst_amount         REAL    DEFAULT 0,
    igst_amount         REAL    DEFAULT 0,
    total               REAL    NOT NULL DEFAULT 0,
    sort_order          INTEGER DEFAULT 0,
    created_at          TEXT    NOT NULL DEFAULT (datetime('now', 'localtime'))
);

CREATE INDEX IF NOT EXISTS idx_instant_bills_date ON instant_bills(bill_date);
CREATE INDEX IF NOT EXISTS idx_instant_bills_status ON instant_bills(status);
CREATE INDEX IF NOT EXISTS idx_instant_bills_invoice ON instant_bills(invoice_number);
CREATE INDEX IF NOT EXISTS idx_instant_bills_phone ON instant_bills(customer_phone);
CREATE INDEX IF NOT EXISTS idx_instant_bill_items_bill ON instant_bill_items(instant_bill_id);
CREATE INDEX IF NOT EXISTS idx_instant_bill_items_product ON instant_bill_items(product_id);
