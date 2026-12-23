const test = require('node:test');
const assert = require('node:assert/strict');
const { DatabaseSync } = require('node:sqlite');

test('matching uncertain recovery is resolved and audited', () => {
  const db = new DatabaseSync(':memory:');
  db.exec(`
    CREATE TABLE payment_recovery (
      order_ref TEXT PRIMARY KEY, tx_hash TEXT,
      classification TEXT, severity TEXT, state TEXT,
      submission_status TEXT, horizon_status TEXT,
      resolution TEXT, last_error TEXT, updated_at TEXT
    );
    CREATE TABLE payment_recovery_events (
      id INTEGER PRIMARY KEY, order_ref TEXT, tx_hash TEXT,
      event_type TEXT, classification TEXT, severity TEXT,
      details_json TEXT
    );
    INSERT INTO payment_recovery
      (order_ref, tx_hash, classification, severity, state)
    VALUES ('order-1', 'abc123', 'UNKNOWN', 'REVIEW',
            'RECONCILIATION_REQUIRED');
  `);

  const result = db.prepare(`
    UPDATE payment_recovery
    SET classification = 'SUCCESS', severity = 'INFO',
        state = 'RESOLVED', submission_status = 'INCLUDED',
        horizon_status = 'included_success',
        resolution = 'Payment independently verified by Horizon',
        last_error = NULL, updated_at = CURRENT_TIMESTAMP
    WHERE order_ref = ? AND tx_hash = ?
      AND state IN ('RECONCILIATION_REQUIRED', 'PENDING')
  `).run('order-1', 'abc123');

  assert.equal(result.changes, 1);
  assert.equal(db.prepare(
    'SELECT state FROM payment_recovery WHERE order_ref = ?'
  ).get('order-1').state, 'RESOLVED');

  db.prepare(`
    INSERT INTO payment_recovery_events
      (order_ref, tx_hash, event_type, classification, severity, details_json)
    VALUES (?, ?, 'PAYMENT_CONFIRMED', 'SUCCESS', 'INFO', '{}')
  `).run('order-1', 'abc123');

  assert.equal(db.prepare(
    'SELECT event_type FROM payment_recovery_events'
  ).get().event_type, 'PAYMENT_CONFIRMED');
  db.close();
});

test('wrong transaction hash cannot resolve recovery', () => {
  const db = new DatabaseSync(':memory:');
  db.exec(`
    CREATE TABLE payment_recovery (
      order_ref TEXT PRIMARY KEY, tx_hash TEXT,
      state TEXT, classification TEXT
    );
    INSERT INTO payment_recovery
    VALUES ('order-1', 'abc123', 'RECONCILIATION_REQUIRED', 'UNKNOWN');
  `);

  const result = db.prepare(`
    UPDATE payment_recovery
    SET state = 'RESOLVED', classification = 'SUCCESS'
    WHERE order_ref = ? AND tx_hash = ?
      AND state IN ('RECONCILIATION_REQUIRED', 'PENDING')
  `).run('order-1', 'wrong-hash');

  assert.equal(result.changes, 0);
  assert.equal(db.prepare(
    'SELECT state FROM payment_recovery WHERE order_ref = ?'
  ).get('order-1').state, 'RECONCILIATION_REQUIRED');
  db.close();
});
