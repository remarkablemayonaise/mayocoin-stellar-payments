function decideRecovery({
  source = 'unknown',
  classification = 'UNKNOWN',
  transactionCode = null,
  operationCodes = [],
  horizonStatus = null
} = {}) {
  const ops = Array.isArray(operationCodes) ? operationCodes : [];
  const hasUnderfunded = ops.some(op =>
    (typeof op === 'string' ? op : op?.result) === 'op_underfunded'
  );
  const included = source === 'horizon' &&
    ['included_failed', 'included_success'].includes(horizonStatus);

  if (source === 'horizon' && horizonStatus === 'included_success' && classification === 'SUCCESS') {
    return {
      action: 'PAYMENT_CONFIRMED',
      severity: 'INFO',
      state: 'RESOLVED',
      customerMessage: 'Payment confirmed.',
      retryAllowed: false
    };
  }

  if (included && (
      classification === 'OPERATION_FAILURE' ||
      classification === 'FEE_BUMP_INNER_FAILURE' ||
      classification === 'TRANSACTION_REJECTED' ||
      classification === 'UNKNOWN'
  )) {
    return {
      action: 'REVIEW_INCLUDED_FAILURE',
      severity: 'HIGH',
      state: 'INCLUDED_FAILURE',
      customerMessage: 'The network recorded this transaction but the payment failed. The shop is checking the result. Please do not pay again.',
      retryAllowed: false
    };
  }

  const code = String(transactionCode || '').toLowerCase();
  let action = 'RECONCILE_WITH_HORIZON';

  if (code === 'tx_insufficient_balance' || hasUnderfunded) action = 'CHECK_WALLET_FUNDS';
  else if (code === 'tx_bad_seq') action = 'RECONCILE_ACCOUNT_SEQUENCE';
  else if (code === 'tx_bad_auth' || code === 'tx_bad_auth_extra') action = 'CHECK_WALLET_AUTH';
  else if (code === 'tx_insufficient_fee') action = 'CHECK_TRANSACTION_FEE';
  else if (code === 'tx_too_early' || code === 'tx_too_late') action = 'CHECK_TRANSACTION_TIMEBOUNDS';
  else if (ops.length) action = 'REVIEW_OPERATION_RESULTS';

  return {
    action,
    severity: 'REVIEW',
    state: 'RECONCILIATION_REQUIRED',
    customerMessage: 'We cannot yet confirm the payment outcome. Please do not pay again while the shop checks the network.',
    retryAllowed: false
  };
}

module.exports = { decideRecovery };
