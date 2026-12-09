PRAGMA foreign_keys = ON;
CREATE TABLE products (
 id TEXT PRIMARY KEY, name TEXT NOT NULL, sku TEXT NOT NULL UNIQUE,
 amount INTEGER NOT NULL CHECK(amount > 0), currency INTEGER NOT NULL DEFAULT 980 CHECK(currency = 980),
 kind TEXT NOT NULL CHECK(kind IN ('digital','physical')), access_months INTEGER,
 enabled INTEGER NOT NULL DEFAULT 0 CHECK(enabled IN (0,1))
);
INSERT INTO products VALUES
 ('bloom-club','Bloom Club by KA — один календарний місяць','BLOOM-1M',19900,980,'digital',1,1),
 ('nmt-book','Збірник «Практика. Від нуля до НМТ»','NMT-BOOK',49000,980,'physical',NULL,1),
 ('nmt-course','Курс підготовки до НМТ','NMT-COURSE',299000,980,'digital',NULL,0);
CREATE TABLE orders (
 id TEXT PRIMARY KEY, idempotency_key TEXT NOT NULL UNIQUE, request_hash TEXT NOT NULL,
 access_token_hash TEXT NOT NULL, product_id TEXT NOT NULL REFERENCES products(id), product_name TEXT NOT NULL,
 customer_name TEXT NOT NULL, customer_email TEXT, customer_phone TEXT, customer_telegram TEXT,
 delivery_json TEXT, expected_amount INTEGER NOT NULL, currency INTEGER NOT NULL,
 status TEXT NOT NULL DEFAULT 'initializing', created_at TEXT NOT NULL, updated_at TEXT NOT NULL,
 paid_at TEXT, access_until TEXT, fulfillment_status TEXT NOT NULL DEFAULT 'unpaid'
);
CREATE TABLE payments (
 id TEXT PRIMARY KEY, order_id TEXT NOT NULL UNIQUE REFERENCES orders(id), invoice_id TEXT UNIQUE,
 reference TEXT NOT NULL UNIQUE, amount INTEGER NOT NULL, final_amount INTEGER,
 currency INTEGER NOT NULL, status TEXT NOT NULL DEFAULT 'initializing', failure_reason TEXT,
 page_url TEXT, modified_date TEXT, modified_ms INTEGER NOT NULL DEFAULT 0, last_event_hash TEXT,
 created_at TEXT NOT NULL, updated_at TEXT NOT NULL, valid_until TEXT NOT NULL,
 next_check_at TEXT NOT NULL, last_checked_at TEXT, check_attempts INTEGER NOT NULL DEFAULT 0
);
CREATE TABLE payment_events (
 id TEXT PRIMARY KEY, invoice_id TEXT NOT NULL, status TEXT NOT NULL, event_hash TEXT NOT NULL UNIQUE,
 modified_date TEXT, received_at TEXT NOT NULL, processed_at TEXT, processing_result TEXT NOT NULL
);
CREATE TABLE fulfillment_jobs (
 id TEXT PRIMARY KEY, order_id TEXT NOT NULL REFERENCES orders(id), kind TEXT NOT NULL,
 dedupe_key TEXT NOT NULL UNIQUE, status TEXT NOT NULL DEFAULT 'pending', attempts INTEGER NOT NULL DEFAULT 0,
 next_attempt_at TEXT NOT NULL, created_at TEXT NOT NULL, updated_at TEXT NOT NULL,
 lease_until TEXT, last_error TEXT
);
CREATE TABLE monobank_keys (id INTEGER PRIMARY KEY CHECK(id=1), pem TEXT, refresh_after INTEGER NOT NULL DEFAULT 0);
CREATE TABLE rate_limits (key TEXT PRIMARY KEY, hits INTEGER NOT NULL, expires_at INTEGER NOT NULL);
CREATE INDEX payments_due ON payments(status,next_check_at);
CREATE INDEX orders_created ON orders(created_at);
CREATE INDEX events_invoice ON payment_events(invoice_id,received_at);
CREATE INDEX jobs_due ON fulfillment_jobs(status,next_attempt_at);
