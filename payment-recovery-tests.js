const test = require('node:test');
const assert = require('node:assert/strict');
const { decideRecovery } = require('./payment-recovery');

test('Horizon-confirmed successful payment is resolved', () => {
  const r = decideRecovery({
    source: 'horizon',
    classification: 'SUCCESS',
    horizonStatus: 'included_success'
  });
  assert.equal(r.action, 'PAYMENT_CONFIRMED');
  assert.equal(r.state, 'RESOLVED');
  assert.equal(r.retryAllowed, false);
});

test('included operation failure requires review and prohibits retry', () => {
  const r = decideRecovery({
    source: 'horizon',
    classification: 'OPERATION_FAILURE',
    horizonStatus: 'included_failed'
  });
  assert.equal(r.action, 'REVIEW_INCLUDED_FAILURE');
  assert.equal(r.state, 'INCLUDED_FAILURE');
  assert.equal(r.retryAllowed, false);
});

test('included unknown result requires review', () => {
  const r = decideRecovery({
    source: 'horizon',
    classification: 'UNKNOWN',
    horizonStatus: 'included_failed'
  });
  assert.equal(r.state, 'INCLUDED_FAILURE');
  assert.equal(r.retryAllowed, false);
});

test('uncertain submission requires Horizon reconciliation', () => {
  const r = decideRecovery({ source: 'browser' });
  assert.equal(r.action, 'RECONCILE_WITH_HORIZON');
  assert.equal(r.state, 'RECONCILIATION_REQUIRED');
  assert.equal(r.retryAllowed, false);
});

test('insufficient transaction balance is identified', () => {
  assert.equal(decideRecovery({ transactionCode: 'tx_insufficient_balance' }).action, 'CHECK_WALLET_FUNDS');
});

test('underfunded operation is identified', () => {
  assert.equal(decideRecovery({ operationCodes: ['op_underfunded'] }).action, 'CHECK_WALLET_FUNDS');
});

test('bad sequence requires account sequence reconciliation', () => {
  assert.equal(decideRecovery({ transactionCode: 'tx_bad_seq' }).action, 'RECONCILE_ACCOUNT_SEQUENCE');
});

test('bad authentication is identified', () => {
  assert.equal(decideRecovery({ transactionCode: 'tx_bad_auth' }).action, 'CHECK_WALLET_AUTH');
});

test('insufficient fee is identified', () => {
  assert.equal(decideRecovery({ transactionCode: 'tx_insufficient_fee' }).action, 'CHECK_TRANSACTION_FEE');
});

test('transaction timebound errors are identified', () => {
  assert.equal(decideRecovery({ transactionCode: 'tx_too_early' }).action, 'CHECK_TRANSACTION_TIMEBOUNDS');
  assert.equal(decideRecovery({ transactionCode: 'tx_too_late' }).action, 'CHECK_TRANSACTION_TIMEBOUNDS');
});

test('operation result codes without a transaction code require review', () => {
  assert.equal(decideRecovery({ operationCodes: ['op_no_destination'] }).action, 'REVIEW_OPERATION_RESULTS');
});
