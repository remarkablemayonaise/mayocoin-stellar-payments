import './wallet-polyfills.js';
import { StellarWalletsKit, Networks, KitEventType } from '@creit.tech/stellar-wallets-kit';
import { VarialModule } from '@creit.tech/stellar-wallets-kit/modules/varial';
import { HotWalletModule } from '@creit.tech/stellar-wallets-kit/modules/hotwallet';
import { xBullModule } from '@creit.tech/stellar-wallets-kit/modules/xbull';
import { AlbedoModule } from '@creit.tech/stellar-wallets-kit/modules/albedo';
import { HanaModule } from '@creit.tech/stellar-wallets-kit/modules/hana';
import { RabetModule } from '@creit.tech/stellar-wallets-kit/modules/rabet';
import { LobstrModule } from '@creit.tech/stellar-wallets-kit/modules/lobstr';
import { LedgerModule } from '@creit.tech/stellar-wallets-kit/modules/ledger';
import { WalletConnectModule, WalletConnectTargetChain } from '@creit.tech/stellar-wallets-kit/modules/wallet-connect';
import { Asset, BASE_FEE, Horizon, Memo, Operation, TransactionBuilder } from '@stellar/stellar-sdk';

const PROJECT_ID = '436a22c7b94501013f4410de41e050ab';
const params = new URLSearchParams(location.search);
const ref = params.get('ref') || '';
const testMode = params.get('test') === '1';
const isWalletPreview = params.get('preview') === 'wallet';
const isSigningPreview = params.get('preview') === 'signing';
const $ = id => document.getElementById(id);
const networkPassphrase = testMode ? Networks.TESTNET : Networks.PUBLIC;
const horizonUrl = testMode
  ? 'https://horizon-testnet.stellar.org'
  : 'https://horizon.stellar.org';
const horizon = new Horizon.Server(horizonUrl);

let connectedAddress = null;
let busy = false;
let savingDetails = false;
let detailsSaved = false;
let pendingTxHash = null;
let paymentVerified = false;
let orderAlreadyPaid = false;

let orderSettlementAmount = null;
let walletCheckGeneration = 0;
let walletCheckState = 'disconnected';
let walletOptionAvailability = {
  MayoCoin: { enabled: false, status: 'Not connected' },
  USDC: { enabled: false, status: 'Not connected' },
  XLM: { enabled: false, status: 'Not connected' }
};

function say(text, cls) {
  const el = $('message');
  el.textContent = text;
  el.className = cls || '';
}

function selectedAsset() {
  const el = document.querySelector('input[name="asset"]:checked');
  return el ? el.value : '';
}

function renderWalletOptions() {
  document.querySelectorAll('input[name="asset"]').forEach(input => {
    const asset = input.value;
    if (busy) {
      input.disabled = true;
      return;
    }
    const label = input.closest('label');
    const span = label && label.querySelector('span');
    const availability = walletOptionAvailability[asset];

    if (!connectedAddress) {
      input.disabled = false;
      if (span) span.textContent = asset;
      if (label) label.style.opacity = '1';
      return;
    }

    const checking = walletCheckState === 'checking';
    const ready = walletCheckState === 'ready';
    input.disabled = !ready || !availability || !availability.enabled;

    if (span) {
      const status = checking
        ? 'Checking balance…'
        : ready && availability
          ? availability.status
          : walletCheckState === 'error'
            ? 'Unable to check'
            : 'Not checked';
      span.textContent = asset + ' — ' + status;
    }

    if (label) label.style.opacity = input.disabled ? '0.45' : '1';

    if (ready && input.disabled && input.checked) input.checked = false;
  });
}

function refresh() {
  renderWalletOptions();
  $('payment-section').hidden =
    orderAlreadyPaid || (!detailsSaved && !isWalletPreview && !pendingTxHash);
  $('save-details').disabled = savingDetails;
  $('connect').hidden = !!connectedAddress;
  $('connect').disabled = orderAlreadyPaid || (!detailsSaved && !isWalletPreview) || busy || savingDetails;
  $('disconnect').hidden = !connectedAddress;
  $('wallet-address').textContent = connectedAddress ? 'Connected: ' + connectedAddress : '';

  const selected = document.querySelector('input[name="asset"]:checked');
  $('pay').disabled =
    isWalletPreview || orderAlreadyPaid || busy || paymentVerified || savingDetails ||
    !detailsSaved || !connectedAddress || walletCheckState !== 'ready' ||
    (!isSigningPreview && (!selected || selected.disabled));

  $('retry-verification').disabled = busy;
}

function findAssetBalance(account, code, issuer) {
  const balance = (account.balances || []).find(item =>
    item.asset_code === code && item.asset_issuer === issuer
  );
  return balance ? Number(balance.balance) : null;
}

function nativeBalance(account) {
  const balance = (account.balances || []).find(item =>
    item.asset_type === 'native'
  );
  return balance ? Number(balance.balance) : 0;
}

function xlmMinimumReserve(account) {
  const subentries = Number(account.subentry_count || 0);
  const sponsoring = Number(account.num_sponsoring || 0);
  const sponsored = Number(account.num_sponsored || 0);
  return Math.max(0.5, 0.5 * (2 + subentries + sponsoring - sponsored));
}

function formatAssetAmount(value, asset) {
  const decimals = asset === 'MayoCoin' ? 0 : 2;
  return Number(value).toLocaleString(undefined, {
    minimumFractionDigits: decimals,
    maximumFractionDigits: decimals
  });
}

function setWalletAvailability(asset, enabled, status) {
  walletOptionAvailability[asset] = { enabled, status };
}

function resetWalletBalanceState() {
  walletCheckGeneration++;
  walletCheckState = 'disconnected';
  walletOptionAvailability = {
    MayoCoin: { enabled: false, status: 'Not connected' },
    USDC: { enabled: false, status: 'Not connected' },
    XLM: { enabled: false, status: 'Not connected' }
  };
  $('quote').textContent = '';
  refresh();
}

async function checkWalletBalances() {
  if (!connectedAddress) {
    resetWalletBalanceState();
    return;
  }

  const generation = ++walletCheckGeneration;
  walletCheckState = 'checking';
  walletOptionAvailability = {
    MayoCoin: { enabled: false, status: 'Checking…' },
    USDC: { enabled: false, status: 'Checking…' },
    XLM: { enabled: false, status: 'Checking…' }
  };
  refresh();

  try {
    if (!orderSettlementAmount || Number(orderSettlementAmount) <= 0) {
      throw new Error('The order settlement amount is unavailable.');
    }

    const quoteUrl =
      (testMode ? '/wallet-test' : '') +
      '/api/crypto-quote?usdc=' + encodeURIComponent(String(orderSettlementAmount));

    const [account, quoteResponse] = await Promise.all([
      horizon.loadAccount(connectedAddress),
      fetch(quoteUrl, { cache: 'no-store' })
    ]);

    if (!quoteResponse.ok) throw new Error('Unable to retrieve current payment routes.');
    const quote = await quoteResponse.json();

    if (generation !== walletCheckGeneration || !connectedAddress) return;

    const usdcIssuer = quote.destination && quote.destination.issuer;
    if (!usdcIssuer) throw new Error('The USDC issuer could not be confirmed.');

    const usdcBalance = findAssetBalance(account, 'USDC', usdcIssuer);
    const usdcRequired = Number(orderSettlementAmount);

    if (usdcBalance === null) {
      setWalletAvailability('USDC', false, 'Not currently available');
    } else {
      const status = formatAssetAmount(usdcBalance, 'USDC') +
        ' USDC available / ' + formatAssetAmount(usdcRequired, 'USDC') + ' required';
      setWalletAvailability('USDC', usdcBalance + 1e-8 >= usdcRequired, status);
    }

    const mayoQuote = quote.best && quote.best.MayoCoin;
    if (!mayoQuote || !mayoQuote.source_asset_issuer ||
        !Number.isFinite(Number(mayoQuote.source_amount))) {
      setWalletAvailability('MayoCoin', false, 'Not currently available');
    } else {
      const mayoBalance = findAssetBalance(
        account, 'MayoCoin', mayoQuote.source_asset_issuer
      );
      const mayoRequired = Number(mayoQuote.source_amount) * 1.01;

      if (mayoBalance === null) {
        setWalletAvailability('MayoCoin', false, 'Not currently available');
      } else {
        const status = formatAssetAmount(mayoBalance, 'MayoCoin') +
          ' MayoCoin available / ' +
          formatAssetAmount(mayoRequired, 'MayoCoin') + ' required';
        setWalletAvailability('MayoCoin', mayoBalance + 1e-8 >= mayoRequired, status);
      }
    }

    const xlmQuote = quote.best && quote.best.XLM;
    if (!xlmQuote || !Number.isFinite(Number(xlmQuote.source_amount))) {
      setWalletAvailability('XLM', false, 'Not currently available');
    } else {
      const spendableXlm = Math.max(0,
        nativeBalance(account) -
        xlmMinimumReserve(account) -
        Number(BASE_FEE) / 10000000
      );
      const xlmRequired = Number(xlmQuote.source_amount) * 1.01;
      const status = formatAssetAmount(spendableXlm, 'XLM') +
        ' XLM available / ' + formatAssetAmount(xlmRequired, 'XLM') + ' required';

      setWalletAvailability('XLM', spendableXlm + 1e-8 >= xlmRequired, status);
    }


    walletCheckState = 'ready';
    refresh();
  } catch (error) {
    if (generation !== walletCheckGeneration) return;

    console.error('Wallet balance check failed:', error);
    walletCheckState = 'error';
    walletOptionAvailability = {
      MayoCoin: { enabled: false, status: 'Unable to check' },
      USDC: { enabled: false, status: 'Unable to check' },
      XLM: { enabled: false, status: 'Unable to check' }
    };
    $('quote').textContent =
      'Wallet balances or payment routes could not be checked. Please reconnect or try again.';
    refresh();
  }
}

function assertSufficientBalance(account, payment) {
  const asset = payment.pay_with.asset;

  // Every Stellar transaction needs XLM for its network fee,
  // regardless of which asset is being sent.
  const spendableBeforeFee =
    nativeBalance(account) - xlmMinimumReserve(account);
  if (spendableBeforeFee + 1e-8 < Number(BASE_FEE) / 10000000) {
    throw new Error('Your wallet needs a little more XLM to cover the Stellar network fee.');
  }

  if (asset === 'USDC') {
    const balance = findAssetBalance(
      account, 'USDC', payment.settlement.issuer
    );
    if (balance === null) {
      throw new Error('Your wallet does not have the required USDC trustline.');
    }
    if (balance + 1e-8 < Number(payment.settlement.amount)) {
      throw new Error('Your USDC balance is no longer sufficient. Please refresh your wallet balance.');
    }
    return;
  }

  if (asset === 'MayoCoin') {
    const balance = findAssetBalance(
      account, 'MayoCoin', payment.pay_with.issuer
    );
    if (balance === null) {
      throw new Error('Your wallet does not have the required MayoCoin trustline.');
    }
    if (balance + 1e-8 < Number(payment.pay_with.send_max)) {
      throw new Error('Your MayoCoin balance is no longer sufficient. Please refresh your wallet balance.');
    }
    return;
  }

  if (asset === 'XLM') {
    const spendable =
      nativeBalance(account) -
      xlmMinimumReserve(account) -
      Number(BASE_FEE) / 10000000;

    if (spendable + 1e-8 < Number(payment.pay_with.send_max)) {
      throw new Error('Your spendable XLM balance is no longer sufficient. Please refresh your wallet balance.');
    }
  }
}

async function api(path, options) {
  const response = await fetch((testMode ? '/wallet-test' : '') + '/api/orders/' + ref + path, options);
  const data = await response.json().catch(() => ({}));
  if (!response.ok) throw new Error(data.error || 'Request failed');
  return data;
}

const post = (path, body) => api(path, {
  method: 'POST',
  headers: { 'Content-Type': 'application/json' },
  body: JSON.stringify(body)
});

function explain(error) {
  const data = error?.response?.data || error?.response || {};
  const codes = data.extras?.result_codes || {};
  const tx = codes.transaction;
  const ops = codes.operations || [];

  if (tx === 'tx_bad_seq')
    return 'Your wallet sequence has changed. Check transaction status before retrying.';
  if (tx === 'tx_bad_auth' || tx === 'tx_bad_auth_extra')
    return 'Wallet authorisation failed. Reconnect your wallet and check payment status.';
  if (tx === 'tx_insufficient_balance' || ops.includes('op_underfunded'))
    return 'Your wallet does not have enough funds for this payment.';
  if (tx === 'tx_insufficient_fee')
    return 'The network fee was insufficient. Check payment status before retrying.';
  if (tx === 'tx_too_early')
    return 'The payment was submitted too early. Check its status before retrying.';
  if (tx === 'tx_too_late')
    return 'The payment request expired. Check its status before requesting another payment.';
  if (tx === 'tx_failed')
    return 'The transaction was included in the Stellar ledger but failed. The order needs recovery.';
  if (tx === 'tx_fee_bump_inner_failed')
    return 'The payment failed inside a fee-bump transaction. Its status needs checking.';
  if (ops.includes('op_no_trust') || ops.includes('op_src_no_trust'))
    return 'Your wallet does not have the required asset trustline.';
  if (ops.includes('op_over_sendmax') || ops.includes('op_too_few_offers'))
    return 'The exchange price changed before payment completed. Check payment status before retrying.';
  if (tx)
    return 'Stellar returned a payment error (' + tx + '). Check the order status before retrying.';

  if (error?.message === 'The user closed the modal.')
    return 'Wallet connection cancelled.';

  return 'We could not confirm the payment outcome. Do not pay again; check payment status.';
}

function renderOrder(order) {
  orderAlreadyPaid = order.payment_status === 'paid';
  pendingTxHash = !orderAlreadyPaid &&
    /^[a-f0-9]{64}$/i.test(order.expected_tx_hash || '')
      ? order.expected_tx_hash.toLowerCase()
      : null;
  $('retry-verification').hidden = !pendingTxHash;

  if (pendingTxHash) {
    say(
      'A signed payment is already registered for this order. Do not pay again. Check its status below.',
      'error'
    );
  }

  const items = $('items');
  items.replaceChildren();
  (order.items || []).forEach(item => {
    const p = document.createElement('p');
    const pn = item.product_name || 'Item'; const vn = item.variant_name || ''; const full = vn ? (vn.startsWith(pn) ? vn : pn + ' – ' + vn) : pn; p.textContent = full.replace(/^(Dark|Light) +/i, '') + ' × ' + item.quantity;
    items.appendChild(p);
  });
  const est = order.estimate || {};
  orderSettlementAmount =
    est.crypto_settlement && est.crypto_settlement.amount != null
      ? est.crypto_settlement.amount
      : null;
  const currency = est.customer_currency || order.currency;
  const total = est.customer_total != null ? est.customer_total : order.total;
  if (currency && total != null) {
    $('total').textContent = 'Total: ' + new Intl.NumberFormat(undefined, { style: 'currency', currency }).format(Number(total)) + ' (delivery and applicable taxes included)';
  }
  if (order.customer_email) $('email').value = order.customer_email;
  if (order.recipient && order.recipient.name) $('name').value = order.recipient.name;

  if (orderAlreadyPaid) {
    $('details-section').hidden = true;
    $('payment-section').hidden = true;
    $('payment-confirmation').hidden = false;
    $('payment-confirmation-status').textContent =
      'Payment received and verified. Thank you — your order is paid.';

    let message = 'We will email you with any further order updates.';
    if (order.status === 'fulfilment_draft' && order.printful_order_id) {
      message = 'A draft has been created with our fulfilment partner. It has not yet been confirmed or released for production.';
    } else if (order.status === 'fulfilment_pending') {
      message = 'Your order is being handed over to our fulfilment partner.';
    }
    $('fulfilment-status').textContent = message;
  }

  $('load-status').hidden = true;
  $('order').hidden = false;
}

async function saveDetails() {
  if (savingDetails) return;

  const name = $('name').value.trim();
  const email = $('email').value.trim();

  if (!name || name.length > 100 || /[<>\r\n]/.test(name)) {
    throw new Error('Please enter your full name (up to 100 characters).');
  }
  if (!/^[^\s@]+@[^\s@]+\.[^\s@]+$/.test(email) || email.length > 254) {
    throw new Error('Please enter a valid email address.');
  }

  savingDetails = true;
  refresh();
  $('details-message').textContent = 'Saving your details…';
  $('details-message').className = 'note';

  try {
    await post('/email', { name, email });
    detailsSaved = true;
    $('details-message').textContent = 'Your details have been saved.';
    $('details-message').className = 'ok';
  } catch (error) {
    detailsSaved = false;
    $('details-message').textContent = explain(error);
    $('details-message').className = 'error';
    throw error;
  } finally {
    savingDetails = false;
    refresh();
  }
}

async function prepare() {
  if (!detailsSaved) throw new Error('Please save your name and email address first.');

  const name = $('name').value.trim();
  const email = $('email').value.trim();
  const asset = selectedAsset();

  if (!asset) throw new Error('Please choose how to pay.');

  await post('/email', { name, email });
  const quote = await post('/payment', { asset });
  const due = quote.settlement.amount + ' USDC';

  $('quote').textContent = asset === 'USDC'
    ? 'You will pay ' + due + '.'
    : 'The shop receives ' + due + '. You will pay up to ' + quote.pay_with.send_max + ' ' + asset + ' (only what the live exchange route costs).';

  return quote;
}

function toAsset(code, issuer) {
  return (code === 'XLM' || !issuer) ? Asset.native() : new Asset(code, issuer);
}

async function verifySubmittedTransaction() {
  if (!pendingTxHash) return;

  say('Checking your submitted transaction with the Stellar network…');

  try {
    const verification = await post('/verify', { tx_hash: pendingTxHash });

    if (!verification || verification.verified !== true) {
      throw new Error('The shop has not confirmed the payment yet.');
    }

    paymentVerified = true;
    pendingTxHash = null;
    $('retry-verification').hidden = true;
    say(
      'Payment verified and recorded. The order has not yet been submitted to our fulfilment partner.',
      'ok'
    );
  } catch (error) {
    console.error('Payment verification pending:', error);
    $('retry-verification').hidden = false;
    say(
      'Your transaction was submitted, but the shop could not yet verify it. ' +
      'Do not pay again. Use “Check payment again” to retry verification.',
      'error'
    );
  }
}

async function signTestnetPreview() {
  if (busy) return;
  busy = true;
  refresh();

  try {
    if (!testMode || networkPassphrase !== Networks.TESTNET) {
      throw new Error('Signing preview is restricted to Stellar Testnet.');
    }
    if (!connectedAddress) throw new Error('Connect your Testnet wallet first.');
    if (walletCheckState !== 'ready') {
      throw new Error('Wait for the wallet balance check to finish.');
    }

    say('Preparing a harmless Testnet signing check…');
    const account = await horizon.loadAccount(connectedAddress);
    const tx = new TransactionBuilder(account, {
      fee: BASE_FEE,
      networkPassphrase: Networks.TESTNET
    })
      .addOperation(Operation.manageData({
        name: 'MayoCoin signing test',
        value: 'TESTNET ONLY - NOT SUBMITTED',
        source: connectedAddress
      }))
      .addMemo(Memo.text('MayoCoin signing test'))
      .setTimeout(300)
      .build();

    say('Approve the Testnet signing request in your wallet…');
    const signed = await StellarWalletsKit.signTransaction(tx.toXDR(), {
      networkPassphrase: Networks.TESTNET
    });
    if (!signed || !signed.signedTxXdr) {
      throw new Error('The wallet did not return a signed transaction.');
    }

    const parsed = TransactionBuilder.fromXDR(signed.signedTxXdr, Networks.TESTNET);
    if (!parsed.signatures || parsed.signatures.length === 0) {
      throw new Error('The returned transaction contains no signature.');
    }

    say('Testnet signing succeeded. The signed transaction was parsed locally and discarded. It was NOT submitted; no funds moved.', 'ok');
  } catch (error) {
    say(error.message || 'Testnet signing check failed.', 'error');
  } finally {
    busy = false;
    refresh();
  }
}

async function pay() {
  if (isWalletPreview) {
    say('Wallet preview only: payments are disabled.', 'note');
    return;
  }
  if (isSigningPreview) {
    await signTestnetPreview();
    return;
  }
  if (pendingTxHash) {
    say('A signed payment is already registered. Do not pay again; check its status instead.', 'error');
    $('retry-verification').hidden = false;
    return;
  }
  if (busy) return;
  busy = true;
  refresh();
  try {
    if (!connectedAddress) throw new Error('Connect your wallet first.');
    if (walletCheckState !== 'ready') {
      throw new Error('Your wallet balance has not been checked. Please wait or reconnect.');
    }
    const chosenAsset = selectedAsset();
    if (!chosenAsset || !walletOptionAvailability[chosenAsset] ||
        !walletOptionAvailability[chosenAsset].enabled) {
      throw new Error('That payment option is not currently available for your wallet.');
    }

    say('Preparing your payment…');
    const q = await prepare();
    const account = await horizon.loadAccount(connectedAddress);
    assertSufficientBalance(account, q);
    const usdc = new Asset('USDC', q.settlement.issuer);
    const builder = new TransactionBuilder(account, { fee: BASE_FEE, networkPassphrase });

    if (q.pay_with.asset === 'USDC') {
      builder.addOperation(Operation.payment({
        destination: q.destination,
        asset: usdc,
        amount: q.settlement.amount
      }));
    } else {
      const path = (q.pay_with.path || []).map(a =>
        a.asset_type === 'native' ? Asset.native() : new Asset(a.asset_code, a.asset_issuer));
      builder.addOperation(Operation.pathPaymentStrictReceive({
        sendAsset: toAsset(q.pay_with.asset, q.pay_with.issuer),
        sendMax: q.pay_with.send_max,
        destination: q.destination,
        destAsset: usdc,
        destAmount: q.settlement.amount,
        path
      }));
    }

    const tx = builder.addMemo(Memo.text(q.memo)).setTimeout(300).build();
    say('Approve the payment in your wallet…');
    const signed = await StellarWalletsKit.signTransaction(tx.toXDR(), {
      networkPassphrase
    });
    if (!signed || !signed.signedTxXdr) throw new Error('The wallet did not return a signed payment.');

    // Parse against the selected network before allowing any further action.
    const signedTransaction = TransactionBuilder.fromXDR(
      signed.signedTxXdr,
      networkPassphrase
    );

    const txHash = Array.from(
      signedTransaction.hash(),
      byte => byte.toString(16).padStart(2, '0')
    ).join('');

    if (!/^[0-9a-f]{64}$/.test(txHash)) {
      throw new Error('Could not calculate a valid transaction hash.');
    }

    say('Registering your signed payment securely…');
    await post('/expected-hash', { tx_hash: txHash, signed_xdr: signed.signedTxXdr });

    // Keep the hash locally before submission so a lost Horizon response
    // cannot make the customer lose the ability to check the payment.
    pendingTxHash = txHash;
    $('retry-verification').hidden = false;
    refresh();

    say('Submitting your payment…');
    await horizon.submitTransaction(signedTransaction);
    say('Transaction submitted. Checking payment with the Stellar network…');
    await verifySubmittedTransaction();
  } catch (error) {
    console.error('Payment submission/check failed:', error);

    if (pendingTxHash) {
      $('retry-verification').hidden = false;

      let recoveryMessage =
        'We could not confirm the submission result. Your signed payment is registered. ' +
        'Do not pay again. Use “Check payment again” to check the Stellar network.';

      const resultCodes =
        error?.response?.data?.extras?.result_codes ||
        error?.response?.extras?.result_codes ||
        error?.extras?.result_codes;

      if (resultCodes) {
        try {
          const recovery = await post('/submission-error', {
            tx_hash: pendingTxHash,
            result_codes: resultCodes
          });
          if (recovery?.message) recoveryMessage = recovery.message;
        } catch (reportError) {
          console.error('Could not report submission error:', reportError);
        }
      }

      say(recoveryMessage, 'error');
    } else {
      say(explain(error), 'error');
    }
  } finally {
    busy = false;
    refresh();
  }
}

const walletConnect = new WalletConnectModule({
  projectId: PROJECT_ID,
  metadata: {
    name: 'MayoCoin Shop',
    description: 'MayoCoin merchandise shop',
    url: 'https://shop.mayocoin.eu.org',
    icons: []
  },
  allowedChains: [
    testMode
      ? WalletConnectTargetChain.TESTNET
      : WalletConnectTargetChain.PUBLIC
  ]
});

const walletModules = [
  new LobstrModule(),
  new AlbedoModule(),
  new HotWalletModule(),
  new xBullModule(),
  new LedgerModule(),
  new VarialModule(),
  new HanaModule(),
  new RabetModule(),
  walletConnect
];

StellarWalletsKit.init({
  modules: walletModules,
  network: networkPassphrase
});

StellarWalletsKit.on(KitEventType.STATE_UPDATED, event => {
  connectedAddress = (event.payload && event.payload.address) || null;
  if (connectedAddress) void checkWalletBalances();
  else resetWalletBalanceState();
  refresh();
});

StellarWalletsKit.on(KitEventType.DISCONNECT, () => {
  connectedAddress = null;
  resetWalletBalanceState();
});

$('connect').addEventListener('click', async () => {
  $('connect').disabled = true;
  try {
    const result = await StellarWalletsKit.authModal();
    connectedAddress = result.address;
    say('');
    void checkWalletBalances();
  } catch (error) {
    say(explain(error), 'error');
  } finally {
    $('connect').disabled = false;
    refresh();
  }
});

$('disconnect').addEventListener('click', async () => {
  try { await StellarWalletsKit.disconnect(); } catch (error) { console.error(error); }
  connectedAddress = null;
  resetWalletBalanceState();
});

$('save-details').addEventListener('click', async () => {
  try {
    await saveDetails();
    say('');
  } catch (error) {
    $('details-message').textContent = explain(error);
    $('details-message').className = 'error';
    say(explain(error), 'error');
  }
});

function detailsChanged() {
  detailsSaved = false;
  $('details-message').textContent = 'Please save your updated details before continuing.';
  $('details-message').className = 'note';
  $('quote').textContent = '';
  refresh();
}

$('name').addEventListener('input', detailsChanged);
$('email').addEventListener('input', detailsChanged);

document.querySelectorAll('input[name="asset"]').forEach(el =>
  el.addEventListener('change', () => {
    $('quote').textContent = '';
    refresh();
  }));

$('pay').addEventListener('click', pay);

$('retry-verification').addEventListener('click', async () => {
  if (busy || !pendingTxHash) return;
  busy = true;
  refresh();
  try {
    await verifySubmittedTransaction();
  } finally {
    busy = false;
    refresh();
  }
});

async function waitForWalletConnect() {
  for (let i = 0; i < 120; i++) {
    if (await walletConnect.isAvailable()) return true;
    await new Promise(r => setTimeout(r, 100));
  }
  return false;
}

async function start() {
  if (isWalletPreview || isSigningPreview) {
    $('production-note').hidden = true;
    if (!testMode) {
      $('load-status').textContent = 'Wallet preview is available only on Stellar Testnet. Add ?test=1 to the URL.';
      return;
    }

    orderSettlementAmount = 23.91;
    detailsSaved = true;
    $('details-section').hidden = true;
    $('payment-confirmation').hidden = true;
    $('preview-notice').hidden = false;
    $('preview-notice').textContent = isSigningPreview
      ? 'TESTNET SIGNING PREVIEW — NO ORDER / NO PAYMENT / NO SUBMISSION. The wallet will sign a harmless Testnet data transaction; it will not be submitted.'
      : 'TESTNET WALLET PREVIEW — NO ORDER / NO PAYMENT. This uses a sample settlement of 23.91 USDC. No order is created and payment is permanently disabled.';
    $('items').textContent = 'Sample wallet-balance check. No products or order are involved.';
    $('total').textContent = 'Sample settlement amount: 23.91 USDC';
    $('pay').textContent = isSigningPreview ? 'Sign Testnet transaction' : 'Payment disabled in preview';
    $('order').hidden = false;
    $('payment-section').hidden = false;
    $('load-status').hidden = true;
    say(isSigningPreview ? 'Connect a Stellar Testnet wallet, check its balances, then use the signing-test button.' : 'Connect a Stellar Testnet wallet to check its balances and trustlines.', 'note');
    refresh();
    return;
  }

  if (!/^[a-f0-9]{32}$/.test(ref)) {
    $('load-status').textContent = 'This payment link is not valid.';
    return;
  }
  try {
    renderOrder(await api(''));
  } catch (error) {
    const status = $('load-status');
    status.textContent = error.message;

    if (/expired/i.test(error.message)) {
      const link = document.createElement('a');
      link.href = 'https://shop.mayocoin.eu.org/';
      link.textContent = 'Return to the shop';
      link.style.display = 'inline-block';
      link.style.marginTop = '12px';
      status.appendChild(document.createElement('br'));
      status.appendChild(link);
    }
    return;
  }
  if (orderAlreadyPaid) {
    refresh();
    return;
  }
  if (pendingTxHash) {
    refresh();
    say(
      'A signed payment is already registered for this order. Do not pay again. ' +
      'Use “Check payment again” to check its status.',
      'error'
    );
    return;
  }
  if (testMode) say('TESTNET MODE: payments are submitted to Stellar Testnet only. No mainnet funds are involved.', 'ok');
  await waitForWalletConnect();
  refresh();
}

start();
