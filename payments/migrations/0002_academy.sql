-- Additive migration. Export the existing D1 database before applying.
-- Users and subscriptions share the existing payment database; PNMT remains in Sheets.
CREATE TABLE ka_users (
 telegram_id INTEGER PRIMARY KEY CHECK(telegram_id>0), username TEXT NOT NULL DEFAULT '', name TEXT NOT NULL DEFAULT '',
 first_source TEXT, last_source TEXT, first_seen INTEGER NOT NULL, last_seen INTEGER NOT NULL,
 nmt INTEGER NOT NULL DEFAULT 0, student INTEGER NOT NULL DEFAULT 0, interested INTEGER NOT NULL DEFAULT 0,
 marketing INTEGER NOT NULL DEFAULT 1, blocked INTEGER NOT NULL DEFAULT 0
);
CREATE TABLE ka_subscriptions (
 telegram_id INTEGER PRIMARY KEY REFERENCES ka_users(telegram_id), end_ms INTEGER,
 lifetime INTEGER NOT NULL DEFAULT 0 CHECK(lifetime IN(0,1)), version INTEGER NOT NULL DEFAULT 0,
 member INTEGER NOT NULL DEFAULT 0, updated_ms INTEGER NOT NULL
);
CREATE TABLE ka_credits (
 id TEXT PRIMARY KEY, telegram_id INTEGER NOT NULL REFERENCES ka_users(telegram_id),
 provider TEXT NOT NULL CHECK(provider IN('mono','stars','admin')), transaction_id TEXT NOT NULL,
 paid_ms INTEGER NOT NULL, duration_ms INTEGER NOT NULL, kind TEXT NOT NULL DEFAULT 'payment',
 amount INTEGER NOT NULL DEFAULT 0, currency TEXT NOT NULL, refunded INTEGER NOT NULL DEFAULT 0,
 UNIQUE(provider,transaction_id)
);
CREATE INDEX ka_credits_user ON ka_credits(telegram_id,paid_ms,id);
CREATE TABLE ka_order_links (
 order_id TEXT PRIMARY KEY REFERENCES orders(id), claim_hash TEXT NOT NULL UNIQUE, telegram_id INTEGER REFERENCES ka_users(telegram_id)
);
CREATE TABLE ka_invites (
 link TEXT PRIMARY KEY, telegram_id INTEGER NOT NULL REFERENCES ka_users(telegram_id), expires_ms INTEGER NOT NULL, revoked INTEGER NOT NULL DEFAULT 0
);
CREATE INDEX ka_invites_user ON ka_invites(telegram_id,revoked);
CREATE TABLE ka_jobs (
 id TEXT PRIMARY KEY, telegram_id INTEGER NOT NULL, kind TEXT NOT NULL, payload TEXT NOT NULL DEFAULT '{}',
 due_ms INTEGER NOT NULL, status TEXT NOT NULL DEFAULT 'pending', attempts INTEGER NOT NULL DEFAULT 0,
 lease_ms INTEGER, last_error TEXT, created_ms INTEGER NOT NULL
);
CREATE INDEX ka_jobs_due ON ka_jobs(status,due_ms,lease_ms);
CREATE TABLE ka_settings (key TEXT PRIMARY KEY, value TEXT NOT NULL);
INSERT INTO ka_settings VALUES('reminder_stages','[-259200000,0,172800000,259200000]');
CREATE TABLE ka_updates (id INTEGER PRIMARY KEY, status TEXT NOT NULL, lease_ms INTEGER NOT NULL);
CREATE TABLE ka_deliveries (id TEXT PRIMARY KEY, status TEXT NOT NULL, message_id INTEGER);
CREATE TABLE ka_audit (
 id TEXT PRIMARY KEY, actor INTEGER, target INTEGER, action TEXT NOT NULL, detail TEXT NOT NULL DEFAULT '{}', created_ms INTEGER NOT NULL
);
CREATE TABLE ka_drafts (
 id TEXT PRIMARY KEY, actor INTEGER NOT NULL, action TEXT NOT NULL, payload TEXT NOT NULL,
 expires_ms INTEGER NOT NULL, confirmed INTEGER NOT NULL DEFAULT 0
);
CREATE TABLE ka_broadcasts (
 id TEXT PRIMARY KEY, actor INTEGER NOT NULL, segment TEXT NOT NULL, payload TEXT NOT NULL,
 due_ms INTEGER NOT NULL, status TEXT NOT NULL DEFAULT 'draft', created_ms INTEGER NOT NULL
);
CREATE TABLE ka_sessions (telegram_id INTEGER PRIMARY KEY, payload TEXT NOT NULL, expires_ms INTEGER NOT NULL);
-- Rebuild access from the ordered, non-refunded ledger. This also handles delayed payments,
-- refunds of earlier renewals and concurrent webhook deliveries in the same D1 transaction.
CREATE TRIGGER ka_credit_insert AFTER INSERT ON ka_credits BEGIN
 INSERT OR IGNORE INTO ka_subscriptions(telegram_id,updated_ms) VALUES(NEW.telegram_id,NEW.paid_ms);
 UPDATE ka_subscriptions SET end_ms=(
  WITH RECURSIVE ordered AS (
   SELECT *, ROW_NUMBER() OVER(ORDER BY paid_ms,id) AS n FROM ka_credits WHERE telegram_id=NEW.telegram_id AND refunded=0
  ), chain(n,until_ms) AS (
   SELECT 0,CAST(NULL AS INTEGER)
   UNION ALL SELECT c.n,CASE WHEN c.kind='adjust' THEN MAX(COALESCE(p.until_ms,c.paid_ms)+c.duration_ms,c.paid_ms)
    ELSE (CASE WHEN p.until_ms IS NOT NULL AND c.paid_ms<p.until_ms+259200000 THEN p.until_ms ELSE c.paid_ms END)+c.duration_ms END
   FROM chain p JOIN ordered c ON c.n=p.n+1
  ) SELECT until_ms FROM chain ORDER BY n DESC LIMIT 1
 ), version=version+1,updated_ms=NEW.paid_ms WHERE telegram_id=NEW.telegram_id;
 INSERT OR IGNORE INTO ka_jobs(id,telegram_id,kind,due_ms,created_ms)
  SELECT 'access:'||telegram_id||':'||version,telegram_id,'access',NEW.paid_ms,NEW.paid_ms FROM ka_subscriptions WHERE telegram_id=NEW.telegram_id;
 INSERT OR IGNORE INTO ka_jobs(id,telegram_id,kind,due_ms,created_ms)
  SELECT 'payment:'||NEW.id,NEW.telegram_id,'payment',NEW.paid_ms,NEW.paid_ms WHERE NEW.kind='payment';
END;
CREATE TRIGGER ka_credit_refund AFTER UPDATE OF refunded ON ka_credits WHEN NEW.refunded<>OLD.refunded BEGIN
 UPDATE ka_subscriptions SET end_ms=(
  WITH RECURSIVE ordered AS (
   SELECT *, ROW_NUMBER() OVER(ORDER BY paid_ms,id) AS n FROM ka_credits WHERE telegram_id=NEW.telegram_id AND refunded=0
  ), chain(n,until_ms) AS (
   SELECT 0,CAST(NULL AS INTEGER)
   UNION ALL SELECT c.n,CASE WHEN c.kind='adjust' THEN MAX(COALESCE(p.until_ms,c.paid_ms)+c.duration_ms,c.paid_ms)
    ELSE (CASE WHEN p.until_ms IS NOT NULL AND c.paid_ms<p.until_ms+259200000 THEN p.until_ms ELSE c.paid_ms END)+c.duration_ms END
   FROM chain p JOIN ordered c ON c.n=p.n+1
  ) SELECT until_ms FROM chain ORDER BY n DESC LIMIT 1
 ),version=version+1 WHERE telegram_id=NEW.telegram_id;
 INSERT OR IGNORE INTO ka_jobs(id,telegram_id,kind,due_ms,created_ms)
  SELECT 'access:'||telegram_id||':'||version,telegram_id,'access',NEW.paid_ms,NEW.paid_ms FROM ka_subscriptions WHERE telegram_id=NEW.telegram_id;
END;
UPDATE products SET name='Bloom Club by KA — 30 днів' WHERE id='bloom-club';
CREATE VIEW ka_credit_periods AS
 WITH RECURSIVE ordered AS (
  SELECT *,ROW_NUMBER() OVER(PARTITION BY telegram_id ORDER BY paid_ms,id) n FROM ka_credits WHERE refunded=0
 ), chain(telegram_id,n,end_ms) AS (
  SELECT DISTINCT telegram_id,0,CAST(NULL AS INTEGER) FROM ordered
  UNION ALL SELECT c.telegram_id,c.n,CASE WHEN c.kind='adjust' THEN MAX(COALESCE(p.end_ms,c.paid_ms)+c.duration_ms,c.paid_ms)
   ELSE (CASE WHEN p.end_ms IS NOT NULL AND c.paid_ms<p.end_ms+259200000 THEN p.end_ms ELSE c.paid_ms END)+c.duration_ms END
  FROM chain p JOIN ordered c ON c.telegram_id=p.telegram_id AND c.n=p.n+1
 ) SELECT c.*,p.end_ms effective_end_ms FROM ordered c JOIN chain p ON p.telegram_id=c.telegram_id AND p.n=c.n;
