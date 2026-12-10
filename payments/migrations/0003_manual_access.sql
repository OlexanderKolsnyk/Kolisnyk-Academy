-- Manager-confirmed sheet payments remain separate from bank status.
CREATE TABLE ka_manual_access (
 reference TEXT PRIMARY KEY, telegram_id INTEGER NOT NULL REFERENCES ka_users(telegram_id),
 paid_ms INTEGER NOT NULL, end_ms INTEGER NOT NULL, amount INTEGER NOT NULL,
 fingerprint TEXT NOT NULL, credit_id TEXT NOT NULL, created_ms INTEGER NOT NULL
);
