const http = require('node:http');
const { DatabaseSync } = require('node:sqlite');
const { randomBytes } = require('node:crypto');
const nodemailer = require('nodemailer');
const { Networks, TransactionBuilder, Keypair } = require('@stellar/stellar-sdk');
const { decodeTransactionResult } = require('./stellar-results');
const { decideRecovery } = require('./payment-recovery');

const smtpTransporter = process.env.SMTP_HOST &&
  process.env.SMTP_USER && process.env.SMTP_PASS
  ? nodemailer.createTransport({
      host: process.env.SMTP_HOST,
      port: Number(process.env.SMTP_PORT || 465),
      secure: process.env.SMTP_SECURE === 'true',
      connectionTimeout: 30000,
      greetingTimeout: 30000,
      socketTimeout: 60000,
      auth: {
        user: process.env.SMTP_USER,
        pass: process.env.SMTP_PASS
      }
    })
  : null;

const db = new DatabaseSync(process.env.DB_PATH || '/var/lib/mayocoin-shop/shop.db');

// Owner recovery alerts; isolated from payment acceptance and fulfilment.

db.exec(`
  CREATE TABLE IF NOT EXISTS payment_recovery_notifications (
    order_ref TEXT NOT NULL,
    notification_type TEXT NOT NULL,
    status TEXT NOT NULL DEFAULT 'NOT_SENT',
    attempts INTEGER NOT NULL DEFAULT 0,
    last_error TEXT,
    sent_at TEXT,
    updated_at TEXT NOT NULL DEFAULT CURRENT_TIMESTAMP,
    PRIMARY KEY (order_ref, notification_type)
  )
`);

async function sendRecoveryOwnerAlert(orderRef, type) {
  if (!smtpTransporter || !process.env.SMTP_FROM || !process.env.SMTP_TO) return;

  const r = db.prepare(`
    SELECT order_ref, tx_hash, classification, severity, state,
           transaction_result_code, operation_result_codes_json,
           sequence_number, fee_charged, last_error
    FROM payment_recovery WHERE order_ref = ?
  `).get(orderRef);
  if (!r) return;

  const claim = db.prepare(`
    INSERT INTO payment_recovery_notifications
      (order_ref, notification_type, status, attempts)
    VALUES (?, ?, 'SENDING', 1)
    ON CONFLICT(order_ref, notification_type) DO UPDATE SET
      status = 'SENDING', attempts = attempts + 1,
      last_error = NULL, updated_at = CURRENT_TIMESTAMP
    WHERE payment_recovery_notifications.status IN ('NOT_SENT', 'FAILED')
         OR (payment_recovery_notifications.status = 'SENDING'
             AND datetime(payment_recovery_notifications.updated_at)
                 <= datetime('now', '-15 minutes'))
  `).run(orderRef, type);
  if (claim.changes !== 1) return;

  const included = type === 'INCLUDED_FAILURE';
  const subject = included
    ? `MayoCoin Shop: Stellar payment failed (${orderRef})`
    : `MayoCoin Shop: payment still needs reconciliation (${orderRef})`;

  const body = [
    included
      ? 'Horizon confirms this transaction was included in Stellar but failed.'
      : 'This payment has remained unresolved for more than 10 minutes.',
    '',
    `Order: ${r.order_ref}`,
    `Transaction: ${r.tx_hash || 'Not recorded'}`,
    `Recovery state: ${r.state}`,
    `Classification: ${r.classification}`,
    `Severity: ${r.severity}`,
    `Transaction result: ${r.transaction_result_code || 'Unknown'}`,
    `Operation results: ${r.operation_result_codes_json || '[]'}`,
    `Sequence: ${r.sequence_number || 'Unknown'}`,
    `Fee charged: ${r.fee_charged || 'Unknown'}`,
    `Details: ${r.last_error || 'None recorded'}`,
    '',
    'No automatic second payment or fulfilment action has been initiated.',
    'Please review and reconcile the order before taking manual action.'
  ].join('\n');

  try {
    await smtpTransporter.sendMail({
      from: process.env.SMTP_FROM,
      to: process.env.SMTP_TO,
      subject,
      text: body
    });
    db.prepare(`
      UPDATE payment_recovery_notifications
      SET status = 'SENT', sent_at = CURRENT_TIMESTAMP,
          updated_at = CURRENT_TIMESTAMP, last_error = NULL
      WHERE order_ref = ? AND notification_type = ?
    `).run(orderRef, type);
  } catch (error) {
    db.prepare(`
      UPDATE payment_recovery_notifications
      SET status = 'FAILED', last_error = ?,
          updated_at = CURRENT_TIMESTAMP
      WHERE order_ref = ? AND notification_type = ?
    `).run(String(error.message || error).slice(0, 1000), orderRef, type);
    console.error('Owner recovery email failed:', orderRef, type, error.message);
  }
}

function sweepRecoveryOwnerAlerts() {
  if (!smtpTransporter || !process.env.SMTP_FROM || !process.env.SMTP_TO) return;
  const rows = db.prepare(`
    SELECT order_ref, state FROM payment_recovery
    WHERE state = 'INCLUDED_FAILURE'
       OR (state = 'RECONCILIATION_REQUIRED'
           AND datetime(updated_at) <= datetime('now', '-10 minutes'))
  `).all();

  for (const row of rows) {
    const type = row.state === 'INCLUDED_FAILURE'
      ? 'INCLUDED_FAILURE' : 'RECONCILIATION_REQUIRED';
    void sendRecoveryOwnerAlert(row.order_ref, type);
  }
}


async function sendFulfilmentRecoveryOwnerAlert(orderRef) {
  if (!smtpTransporter || !process.env.SMTP_FROM || !process.env.SMTP_TO) return;

  const r = db.prepare(`
    SELECT r.order_ref, r.state, r.last_error,
           o.status, o.payment_status, o.printful_order_id
    FROM fulfilment_recovery r
    JOIN orders o ON o.order_ref = r.order_ref
    WHERE r.order_ref = ?
  `).get(orderRef);
  if (!r || r.state !== 'RECONCILIATION_REQUIRED') return;

  const claim = db.prepare(`
    INSERT INTO fulfilment_recovery_notifications
      (order_ref, status, attempts)
    VALUES (?, 'SENDING', 1)
    ON CONFLICT(order_ref) DO UPDATE SET
      status = 'SENDING',
      attempts = attempts + 1,
      last_error = NULL,
      updated_at = CURRENT_TIMESTAMP
    WHERE fulfilment_recovery_notifications.status IN ('NOT_SENT', 'FAILED')
       OR (fulfilment_recovery_notifications.status = 'SENDING'
           AND datetime(fulfilment_recovery_notifications.updated_at)
               <= datetime('now', '-5 minutes'))
  `).run(orderRef);
  if (claim.changes !== 1) return;

  const subject = `ACTION NEEDED: MayoCoin fulfilment reconciliation — ${orderRef}`;
  const body = [
    'A MayoCoin Shop fulfilment submission has an uncertain outcome.',
    '',
    'The Printful order-creation request may have succeeded, but the shop could not safely confirm and record the resulting draft.',
    '',
    `Order: ${r.order_ref}`,
    `Payment status: ${r.payment_status}`,
    `Shop status: ${r.status}`,
    `Recorded fulfilment ID: ${r.printful_order_id || 'None'}`,
    `Recovery state: ${r.state}`,
    `Last error: ${r.last_error || 'None recorded'}`,
    '',
    'IMPORTANT: DO NOT submit this order to Printful again.',
    'Use lookup-only reconciliation to check whether the order already exists. Do not create another draft unless its absence has been established safely.',
    'No automatic resubmission has been initiated.'
  ].join('\n');

  try {
    await smtpTransporter.sendMail({
      from: process.env.SMTP_FROM,
      to: process.env.SMTP_TO,
      subject,
      text: body
    });
    db.prepare(`
      UPDATE fulfilment_recovery_notifications
      SET status = 'SENT', sent_at = CURRENT_TIMESTAMP,
          updated_at = CURRENT_TIMESTAMP, last_error = NULL
      WHERE order_ref = ?
    `).run(orderRef);
  } catch (error) {
    db.prepare(`
      UPDATE fulfilment_recovery_notifications
      SET status = 'FAILED', last_error = ?,
          updated_at = CURRENT_TIMESTAMP
      WHERE order_ref = ?
    `).run(String(error.message || error).slice(0, 1000), orderRef);
    console.error('Fulfilment recovery owner email failed:', orderRef, error.message);
  }
}

function sweepFulfilmentRecoveryOwnerAlerts() {
  if (!smtpTransporter || !process.env.SMTP_FROM || !process.env.SMTP_TO) return;

  const rows = db.prepare(`
    SELECT order_ref
    FROM fulfilment_recovery
    WHERE state = 'RECONCILIATION_REQUIRED'
      AND datetime(updated_at) <= datetime('now', '-1 minute')
  `).all();

  for (const row of rows) {
    void sendFulfilmentRecoveryOwnerAlert(row.order_ref);
  }
}

const STELLAR_RECEIVING_ADDRESS = process.env.STELLAR_RECEIVING_ADDRESS || '';
const PAYMENTS_ENABLED = process.env.PAYMENTS_ENABLED === 'true';

const STELLAR_NETWORK = process.env.STELLAR_NETWORK || 'PUBLIC';
if (!['PUBLIC', 'TESTNET'].includes(STELLAR_NETWORK)) {
  throw new Error('STELLAR_NETWORK must be PUBLIC or TESTNET');
}
const NETWORK_PASSPHRASE =
  STELLAR_NETWORK === 'TESTNET' ? Networks.TESTNET : Networks.PUBLIC;

const HORIZON_URL = process.env.HORIZON_URL ||
  (STELLAR_NETWORK === 'TESTNET'
    ? 'https://horizon-testnet.stellar.org'
    : 'https://horizon.stellar.org');

const horizonHost = new URL(HORIZON_URL).hostname;
if (
  (STELLAR_NETWORK === 'PUBLIC' && horizonHost === 'horizon-testnet.stellar.org') ||
  (STELLAR_NETWORK === 'TESTNET' && horizonHost === 'horizon.stellar.org')
) {
  throw new Error('HORIZON_URL does not match STELLAR_NETWORK');
}

db.exec(`
  CREATE TABLE IF NOT EXISTS orders (
    id INTEGER PRIMARY KEY AUTOINCREMENT,
    order_ref TEXT UNIQUE NOT NULL,
    status TEXT NOT NULL DEFAULT 'pending',
    currency TEXT NOT NULL DEFAULT 'GBP',
    total REAL NOT NULL,
    customer_email TEXT,
    printful_order_id TEXT,
    created_at TEXT NOT NULL DEFAULT CURRENT_TIMESTAMP,
    updated_at TEXT NOT NULL DEFAULT CURRENT_TIMESTAMP,
    items_json TEXT,
    recipient_json TEXT,
    estimate_json TEXT,
    payment_method TEXT,
    payment_status TEXT NOT NULL DEFAULT 'unpaid',
    payment_asset TEXT,
    payment_amount TEXT,
    payment_memo TEXT,
    payment_tx_hash TEXT,
    expires_at TEXT,
    expected_tx_hash TEXT
  );
`);

const orderColumns = [
  ['items_json', 'TEXT'],
  ['recipient_json', 'TEXT'],
  ['estimate_json', 'TEXT'],
  ['payment_method', 'TEXT'],
  ['payment_status', "TEXT NOT NULL DEFAULT 'unpaid'"],
  ['payment_asset', 'TEXT'],
  ['payment_amount', 'TEXT'],
  ['payment_memo', 'TEXT'],
  ['payment_tx_hash', 'TEXT'],
  ['expires_at', 'TEXT'],
  ['expected_tx_hash', 'TEXT'],
  ['personal_data_erased_at', 'TEXT']
];

const existingOrderColumns = new Set(
  db.prepare('PRAGMA table_info(orders)').all().map(column => column.name)
);

for (const [name, definition] of orderColumns) {
  if (!existingOrderColumns.has(name)) {
    db.exec(`ALTER TABLE orders ADD COLUMN ${name} ${definition}`);
  }
}

db.exec(`
  CREATE UNIQUE INDEX IF NOT EXISTS idx_orders_payment_tx_hash
    ON orders(payment_tx_hash)
    WHERE payment_tx_hash IS NOT NULL;
`);

// Stellar payment recovery: current state plus append-only event history.
db.exec(`
  CREATE TABLE IF NOT EXISTS payment_recovery (
    order_ref TEXT PRIMARY KEY REFERENCES orders(order_ref),
    tx_hash TEXT,
    classification TEXT NOT NULL DEFAULT 'UNKNOWN',
    severity TEXT NOT NULL DEFAULT 'REVIEW',
    state TEXT NOT NULL DEFAULT 'PENDING',
    submission_status TEXT,
    horizon_status TEXT,
    transaction_result_code TEXT,
    operation_result_codes_json TEXT,
    sequence_number TEXT,
    fee_charged TEXT,
    min_time TEXT,
    max_time TEXT,
    retry_count INTEGER NOT NULL DEFAULT 0,
    owner_notification_status TEXT NOT NULL DEFAULT 'NOT_SENT',
    resolution TEXT,
    last_error TEXT,
    created_at TEXT NOT NULL DEFAULT CURRENT_TIMESTAMP,
    updated_at TEXT NOT NULL DEFAULT CURRENT_TIMESTAMP
  );

  CREATE TABLE IF NOT EXISTS payment_recovery_events (
    id INTEGER PRIMARY KEY AUTOINCREMENT,
    order_ref TEXT NOT NULL REFERENCES orders(order_ref),
    tx_hash TEXT,
    event_type TEXT NOT NULL,
    classification TEXT,
    severity TEXT,
    details_json TEXT,
    created_at TEXT NOT NULL DEFAULT CURRENT_TIMESTAMP
  );

  CREATE INDEX IF NOT EXISTS idx_payment_recovery_state
    ON payment_recovery(state, severity);

  CREATE INDEX IF NOT EXISTS idx_payment_recovery_events_order
    ON payment_recovery_events(order_ref, id);
`);

db.exec(`
  CREATE TABLE IF NOT EXISTS fulfilment_recovery (
    order_ref TEXT PRIMARY KEY REFERENCES orders(order_ref),
    state TEXT NOT NULL DEFAULT 'RECONCILIATION_REQUIRED',
    printful_order_id TEXT,
    last_error TEXT,
    created_at TEXT NOT NULL DEFAULT CURRENT_TIMESTAMP,
    updated_at TEXT NOT NULL DEFAULT CURRENT_TIMESTAMP
  );

  CREATE TABLE IF NOT EXISTS fulfilment_recovery_events (
    id INTEGER PRIMARY KEY AUTOINCREMENT,
    order_ref TEXT NOT NULL REFERENCES orders(order_ref),
    event_type TEXT NOT NULL,
    details_json TEXT,
    created_at TEXT NOT NULL DEFAULT CURRENT_TIMESTAMP
  );

  CREATE TABLE IF NOT EXISTS fulfilment_recovery_notifications (
    order_ref TEXT PRIMARY KEY REFERENCES orders(order_ref),
    status TEXT NOT NULL DEFAULT 'NOT_SENT',
    attempts INTEGER NOT NULL DEFAULT 0,
    last_error TEXT,
    sent_at TEXT,
    updated_at TEXT NOT NULL DEFAULT CURRENT_TIMESTAMP
  );

  CREATE INDEX IF NOT EXISTS idx_fulfilment_recovery_state
    ON fulfilment_recovery(state, updated_at);

  CREATE INDEX IF NOT EXISTS idx_fulfilment_recovery_events_order
    ON fulfilment_recovery_events(order_ref, id);
`);


// Privacy retention: erase customer contact and delivery details after 12 months.
// Keep order/accounting evidence and all recovery history.
function sweepCustomerPersonalDataRetention() {
  db.exec('BEGIN IMMEDIATE');
  try {
    const result = db.prepare(`
      UPDATE orders
      SET customer_email = NULL,
          recipient_json = NULL,
          personal_data_erased_at = CURRENT_TIMESTAMP,
          updated_at = CURRENT_TIMESTAMP
      WHERE datetime(created_at) <= datetime('now', '-12 months')
        AND personal_data_erased_at IS NULL
        AND (customer_email IS NOT NULL OR recipient_json IS NOT NULL)
        AND NOT EXISTS (
          SELECT 1 FROM payment_recovery pr
          WHERE pr.order_ref = orders.order_ref
            AND pr.state <> 'RESOLVED'
        )
        AND NOT EXISTS (
          SELECT 1 FROM fulfilment_recovery fr
          WHERE fr.order_ref = orders.order_ref
            AND fr.state <> 'RESOLVED'
        )
    `).run();
    db.exec('COMMIT');
    if (result.changes) {
      console.log(`Privacy retention: erased customer details for ${result.changes} order(s)`);
    }
    return result.changes;
  } catch (error) {
    db.exec('ROLLBACK');
    throw error;
  }
}

const PRODUCT_IDS = ['509630475', '509629902'];

let productCache = null;
let productCacheAt = 0;
const PRODUCT_CACHE_MS = 60 * 1000;

const EURO_COUNTRIES = new Set([
  'AT','BE','BG','HR','CY','CZ','DK','EE','FI',
  'FR','DE','GR','HU','IE','IT','LV','LT','LU',
  'MT','NL','PL','PT','RO','SK','SI','ES','SE'
]);

const fxCache = new Map();
const FX_CACHE_MS = 6 * 60 * 60 * 1000;

function customerCurrency(country) {
  if (country === 'GB') return 'GBP';
  if (country === 'US') return 'USD';
  if (country === 'CA') return 'CAD';
  if (country === 'AU') return 'AUD';
  if (EURO_COUNTRIES.has(country)) return 'EUR';
  return 'USD';
}

async function exchangeRate(base, quote) {
  if (base === quote) {
    return { rate: 1, date: null };
  }

  const key = `${base}:${quote}`;
  const cached = fxCache.get(key);

  if (cached && Date.now() - cached.fetchedAt < FX_CACHE_MS) {
    return cached;
  }

  const url = new URL('https://api.frankfurter.dev/v2/rates');
  url.searchParams.set('base', base);
  url.searchParams.set('quotes', quote);

  const response = await fetch(url, {
    signal: AbortSignal.timeout(10000)
  });

  if (!response.ok) {
    throw new Error(`Exchange rate service returned HTTP ${response.status}`);
  }

  const data = await response.json();
  const entry = data.find(item => item.base === base && item.quote === quote);

  if (!entry || !Number.isFinite(entry.rate) || entry.rate <= 0) {
    throw new Error('Exchange rate unavailable');
  }

  const result = {
    rate: entry.rate,
    date: entry.date,
    fetchedAt: Date.now()
  };

  fxCache.set(key, result);
  return result;
}

async function printfulRequest(path, options = {}) {
  if (!process.env.PRINTFUL_API_TOKEN) {
    const error = new Error('Printful API token is not configured');
    error.code = 'PRINTFUL_CONFIG';
    throw error;
  }

  let response;
  try {
    response = await fetch(`https://api.printful.com${path}`, {
      ...options,
      headers: {
        Authorization: `Bearer ${process.env.PRINTFUL_API_TOKEN}`,
        ...(options.body ? { 'Content-Type': 'application/json' } : {}),
        ...options.headers
      },
      signal: AbortSignal.timeout(15000)
    });
  } catch (error) {
    error.message = `Printful request failed for ${path}: ${error.message}`;
    error.printfulPath = path;
    throw error;
  }

  let data;
  try {
    data = await response.json();
  } catch (error) {
    error.message = `Invalid Printful response for ${path}: ${error.message}`;
    error.printfulPath = path;
    throw error;
  }

  if (!response.ok) {
    const detail = [
      data?.error?.message,
      data?.error?.reason,
      typeof data?.result === 'string' ? data.result : null,
      data?.message
    ].find(value => typeof value === 'string' && value.trim());

    const error = new Error(
      `Printful returned HTTP ${response.status} for ${path}` +
      (detail ? `: ${detail.slice(0, 300)}` : '')
    );
    error.status = response.status;
    error.printfulPath = path;
    throw error;
  }

  return data;
}

let countriesCache = null;
let countriesCacheAt = 0;
const COUNTRIES_CACHE_MS = 24 * 60 * 60 * 1000;

async function getCountries() {
  if (countriesCache && Date.now() - countriesCacheAt < COUNTRIES_CACHE_MS) {
    return countriesCache;
  }

  try {
    const data = await printfulRequest('/countries');
    const source = data.result;

    if (!Array.isArray(source) || !source.length) {
      throw new Error('Unexpected Printful countries response');
    }

    const countries = source
      .filter(country =>
        country &&
        typeof country.code === 'string' &&
        typeof country.name === 'string'
      )
      .map(country => ({
        code: country.code,
        name: country.name,
        states: Array.isArray(country.states)
          ? country.states
              .filter(state =>
                state &&
                typeof state.code === 'string' &&
                typeof state.name === 'string'
              )
              .map(state => ({
                code: state.code,
                name: state.name
              }))
          : []
      }));

    if (!countries.length) {
      throw new Error('Printful returned no usable countries');
    }

    countriesCache = countries;
    countriesCacheAt = Date.now();
    return countries;
  } catch (error) {
    if (countriesCache) {
      console.error('Printful country refresh failed; using cached data:', error.message);
      return countriesCache;
    }
    throw error;
  }
}

async function getProducts() {
  if (productCache && Date.now() - productCacheAt < PRODUCT_CACHE_MS) {
    return productCache;
  }

  const products = await Promise.all(PRODUCT_IDS.map(async id => {
    const data = await printfulRequest(`/store/products/${id}`);
    const product = data.result?.sync_product;
    const variants = data.result?.sync_variants;

    if (!product || !Array.isArray(variants)) {
      throw new Error(`Unexpected Printful product response for ${id}`);
    }

    return {
      id: product.id,
      name: product.name,
      thumbnail_url: product.thumbnail_url,
      variants: variants.map(v => ({
        id: v.id,
        name: v.name,
        retail_price: v.retail_price,
        currency: v.currency,
        availability_status: v.availability_status
      }))
    };
  }));

  productCache = products;
  productCacheAt = Date.now();
  return products;
}

async function readJson(req) {
  let body = '';
  for await (const chunk of req) {
    body += chunk;
    if (body.length > 16384) {
      throw new Error('Request too large');
    }
  }
  return JSON.parse(body);
}

async function estimateBasket(body) {
  const { items, recipient } = body || {};

  if (!Array.isArray(items) || items.length < 1 || items.length > 20) {
    throw new Error('Basket must contain between 1 and 20 item lines');
  }

  if (!recipient || typeof recipient !== 'object') {
    throw new Error('Delivery address is required');
  }

  const { address1, city, country_code, zip } = recipient;
  const country = typeof country_code === 'string'
    ? country_code.toUpperCase()
    : '';

  if (
    typeof address1 !== 'string' || !address1.trim() ||
    typeof city !== 'string' || !city.trim() ||
    !/^[A-Z]{2}$/.test(country) ||
    typeof zip !== 'string' || !zip.trim()
  ) {
    throw new Error('A valid address, city, country code and postcode are required');
  }

  const products = await getProducts();
  const allowedVariants = new Set(
    products.flatMap(product => product.variants
      .filter(variant => variant.availability_status === 'active')
      .map(variant => Number(variant.id)))
  );

  let totalQuantity = 0;

  const cleanItems = items.map(item => {
    const id = Number(item?.variant_id);
    const quantity = Number(item?.quantity);

    if (!Number.isSafeInteger(id) || !allowedVariants.has(id)) {
      throw new Error('Unknown or unavailable product variant');
    }

    if (!Number.isSafeInteger(quantity) || quantity < 1 || quantity > 10) {
      throw new Error('Each item quantity must be between 1 and 10');
    }

    totalQuantity += quantity;

    return {
      sync_variant_id: id,
      quantity
    };
  });

  if (totalQuantity > 20) {
    throw new Error('Maximum basket quantity is 20');
  }

  const payload = {
    recipient: {
      address1: address1.trim(),
      city: city.trim(),
      country_code: country,
      zip: zip.trim(),
      ...(typeof recipient.state_code === 'string' && recipient.state_code.trim()
        ? { state_code: recipient.state_code.trim() }
        : {})
    },
    items: cleanItems
  };

  const data = await printfulRequest('/orders/estimate-costs', {
    method: 'POST',
    body: JSON.stringify(payload)
  });

  const costs = data.result?.costs || data.result;

  if (!costs || costs.total === undefined) {
    throw new Error('Unexpected Printful estimate response');
  }

  const fulfilmentCurrency = costs.currency || 'GBP';
  const fulfilmentTotal = Number(costs.total);

  // Fiat is charged at the exact Printful total, in Printful's own currency.
  // Convert that same total to USDC only for the crypto payment options.
  const cryptoFx = await exchangeRate(fulfilmentCurrency, 'USD');
  const cryptoUsdcAmount = Math.ceil(
    (fulfilmentTotal * cryptoFx.rate - 1e-9) * 100
  ) / 100;

  const localCurrency = customerCurrency(country);
  const localFx = await exchangeRate(fulfilmentCurrency, localCurrency);
  const localTotal = Math.round(
    (fulfilmentTotal * localFx.rate + Number.EPSILON) * 100
  ) / 100;

  return {
    fulfilment: {
      currency: fulfilmentCurrency,
      subtotal: costs.subtotal,
      shipping: costs.shipping,
      vat: costs.vat,
      tax: costs.tax,
      additional_fee: costs.additional_fee,
      fulfillment_fee: costs.fulfillment_fee,
      total: fulfilmentTotal
    },
    customer_currency: localCurrency,
    exchange_rate: localFx.rate,
    exchange_rate_date: localFx.date,
    customer_total: localTotal,
    crypto_settlement: {
      asset: 'USDC',
      amount: cryptoUsdcAmount,
      exchange_rate: cryptoFx.rate,
      exchange_rate_date: cryptoFx.date
    },
    pricing_note: 'Fiat price is the exact cost of your order, including delivery and applicable taxes. No markup or payment fees added.'
  };
}


async function createOrderDraft(body) {
  const estimate = await estimateBasket(body);

  // Store validated basket details with readable product and variant names.
  const products = await getProducts();
  const items = body.items.map(item => {
    const variantId = Number(item.variant_id);
    const product = products.find(p =>
      p.variants.some(v => Number(v.id) === variantId)
    );
    const variant = product?.variants.find(v =>
      Number(v.id) === variantId
    );

    if (!product || !variant) {
      throw new Error('Product variant is no longer available');
    }

    return {
      variant_id: variantId,
      product_name: product.name,
      variant_name: variant.name,
      quantity: Number(item.quantity)
    };
  });

  const recipient = {
    name: '',
    address1: body.recipient.address1.trim(),
    city: body.recipient.city.trim(),
    country_code: body.recipient.country_code.toUpperCase(),
    zip: body.recipient.zip.trim(),
    ...(typeof body.recipient.state_code === 'string' &&
       body.recipient.state_code.trim()
      ? { state_code: body.recipient.state_code.trim() }
      : {})
  };

  const orderRef = randomBytes(16).toString('hex');
  const expiresAt = new Date(Date.now() + 30 * 60 * 1000).toISOString();

  db.prepare(`
    INSERT INTO orders (
      order_ref, status, currency, total,
      items_json, recipient_json, estimate_json,
      payment_status, expires_at
    ) VALUES (?, 'draft', ?, ?, ?, ?, ?, 'unpaid', ?)
  `).run(
    orderRef,
    estimate.customer_currency,
    estimate.customer_total,
    JSON.stringify(items),
    JSON.stringify(recipient),
    JSON.stringify(estimate),
    expiresAt
  );

  return {
    order_ref: orderRef,
    expires_at: expiresAt,
    estimate
  };
}


const STELLAR_USDC_ISSUER = process.env.STELLAR_USDC_ISSUER || 'GA5ZSEJYB37JRC5AVCIA5MOP4RHTM335X2KGX3IHOJAPP5RE34K4KZVN';
const STELLAR_MAYO_ISSUER = 'GC5TLOYRAEXMHSJ5H3CZYZVT22IZSDANO2COJLSCSVMZZRS7QUPXM6QT';

async function getCryptoQuote(destinationAmount) {
  const url = new URL(HORIZON_URL + '/paths/strict-receive');

  url.searchParams.set(
    'source_assets',
    `MayoCoin:${STELLAR_MAYO_ISSUER},native`
  );
  url.searchParams.set('destination_asset_type', 'credit_alphanum4');
  url.searchParams.set('destination_asset_code', 'USDC');
  url.searchParams.set('destination_asset_issuer', STELLAR_USDC_ISSUER);
  url.searchParams.set('destination_amount', destinationAmount);

  const response = await fetch(url, {
    signal: AbortSignal.timeout(12000)
  });

  if (!response.ok) {
    throw new Error(`Stellar Horizon returned HTTP ${response.status}`);
  }

  const data = await response.json();
  const records = data._embedded?.records || [];

  const quotes = records.map(path => ({
    source_asset: path.source_asset_type === 'native'
      ? 'XLM'
      : path.source_asset_code,
    source_asset_type: path.source_asset_type,
    source_asset_issuer: path.source_asset_issuer || null,
    source_amount: path.source_amount,
    route: path.path || []
  })).filter(path =>
    typeof path.source_asset === 'string' &&
    Number.isFinite(Number(path.source_amount))
  );

  const best = {};

  for (const quote of quotes) {
    const current = best[quote.source_asset];
    if (!current || Number(quote.source_amount) < Number(current.source_amount)) {
      best[quote.source_asset] = quote;
    }
  }

  return {
    destination: {
      asset: 'USDC',
      issuer: STELLAR_USDC_ISSUER,
      amount: destinationAmount
    },
    queried_at: new Date().toISOString(),
    provider: 'Stellar Horizon',
    paths_found: quotes.length,
    quotes,
    best
  };
}


async function createPrintfulDraft(orderRef) {
  const order = db.prepare(`
    SELECT order_ref, status, payment_status, customer_email, printful_order_id,
           currency, total, items_json, recipient_json, estimate_json
    FROM orders WHERE order_ref = ?
  `).get(orderRef);

  if (!order) throw new Error('Order not found');
  if (order.payment_status !== 'paid') throw new Error('Order has not been paid');
  if (order.printful_order_id) {
    return { printful_order_id: order.printful_order_id, already_created: true };
  }

  const claim = db.prepare(`
    UPDATE orders SET status = 'fulfilment_pending', updated_at = CURRENT_TIMESTAMP
    WHERE order_ref = ? AND status = 'paid' AND printful_order_id IS NULL
  `).run(orderRef);
  if (claim.changes !== 1) {
    throw new Error('Order is not ready for fulfilment or is already being processed');
  }

  let printfulPostAttempted = false;
  let printfulOrderId = null;
  let draftSaved = false;

  try {
    const recipient = JSON.parse(order.recipient_json);
    const estimate = JSON.parse(order.estimate_json);
    if (!recipient.name) throw new Error('Order has no recipient name');

    const body = {
      external_id: order.order_ref,
      recipient: { ...recipient, email: order.customer_email },
      items: JSON.parse(order.items_json).map(item => ({
        sync_variant_id: Number(item.variant_id),
        quantity: Number(item.quantity)
      }))
    };

    let result;
    try {
      printfulPostAttempted = true;
      const created = await printfulRequest('/orders', {
        method: 'POST',
        body: JSON.stringify(body)
      });
      result = created.result;
    } catch (createError) {
      // The order may already exist, for example if an earlier request timed out.
      const existing = await printfulRequest('/orders/@' + order.order_ref).catch(() => null);
      if (!existing || !existing.result || !existing.result.id ||
          String(existing.result.external_id || '') !== order.order_ref) {
        throw createError;
      }
      result = existing.result;
    }
    if (!result || !result.id) throw new Error('Unexpected Printful order response');

    printfulOrderId = String(result.id);

    const expected = Number(estimate.fulfilment && estimate.fulfilment.total);
    const actual = Number(result.costs && result.costs.total);
    const sameCurrency = !result.costs || !result.costs.currency ||
      result.costs.currency === estimate.fulfilment.currency;
    const costOk = Number.isFinite(expected) && Number.isFinite(actual) && sameCurrency &&
      actual <= expected + Math.max(0.5, expected * 0.03);

    const saved = db.prepare(`
      UPDATE orders
      SET printful_order_id = ?, status = 'fulfilment_draft', updated_at = CURRENT_TIMESTAMP
      WHERE order_ref = ? AND status = 'fulfilment_pending'
        AND payment_status = 'paid' AND printful_order_id IS NULL
    `).run(printfulOrderId, orderRef);

    if (saved.changes !== 1) {
      throw new Error('Printful draft exists but the order record could not be safely updated');
    }
    draftSaved = true;

    db.prepare(`
      UPDATE fulfilment_recovery
      SET state = 'RESOLVED', printful_order_id = ?,
          last_error = NULL, updated_at = CURRENT_TIMESTAMP
      WHERE order_ref = ?
    `).run(printfulOrderId, orderRef);

    db.prepare(`
      INSERT INTO fulfilment_recovery_events
        (order_ref, event_type, details_json)
      VALUES (?, 'PRINTFUL_DRAFT_RECORDED', ?)
    `).run(orderRef, JSON.stringify({
      printful_order_id: printfulOrderId,
      printful_status: result.status || null
    }));

    // Notify the shop owner. Email failure must never undo a created draft.
    if (smtpTransporter && process.env.SMTP_FROM && process.env.SMTP_TO) {
      const fulfilmentCurrency =
        (result.costs && result.costs.currency) ||
        (estimate.fulfilment && estimate.fulfilment.currency) ||
        order.currency;

      const money = (value, currency) =>
        Number.isFinite(Number(value))
          ? `${currency} ${Number(value).toFixed(2)}`
          : 'unavailable';

      const subject = costOk
        ? `MayoCoin: fulfilment draft created — ${order.order_ref}`
        : `ACTION NEEDED: MayoCoin fulfilment cost check — ${order.order_ref}`;

      const text = [
        'A new fulfilment draft has been created for a MayoCoin shop order.',
        '',
        `Order reference: ${order.order_ref}`,
        `Printful draft ID: ${result.id}`,
        `Printful status: ${result.status || 'unknown'}`,
        `Customer order total: ${money(order.total, order.currency)}`,
        `Estimated fulfilment cost: ${money(expected, fulfilmentCurrency)}`,
        `Actual fulfilment cost: ${money(actual, fulfilmentCurrency)}`,
        `Cost check: ${costOk ? 'PASS' : 'CHECK REQUIRED'}`,
        '',
        'IMPORTANT: This is a draft only. It has NOT been confirmed or released.',
        'Please review the draft and costs in the fulfilment dashboard before confirming it.'
      ].join('\n');

      try {
        const mail = await smtpTransporter.sendMail({
          from: process.env.SMTP_FROM,
          to: process.env.SMTP_TO,
          subject,
          text
        });
        console.log('Fulfilment draft notification sent:', mail.messageId);
      } catch (mailError) {
        console.error('Fulfilment draft notification failed:', mailError.message);
      }
    } else {
      console.warn('SMTP notification skipped: SMTP settings are incomplete.');
    }

    // Customer confirmation. Send only after payment verification and
    // successful creation of the fulfilment draft.
    if (smtpTransporter && process.env.SMTP_FROM && order.customer_email) {
      const customerText = [
        `Hello ${recipient.name || 'there'},`,
        '',
        'Thank you for your MayoCoin shop order. We have received your payment.',
        '',
        `Order reference: ${order.order_ref}`,
        `Amount paid: ${order.currency} ${Number(order.total).toFixed(2)}`,
        '',
        'Your order is now being prepared by our fulfilment partner.',
        'This is an order confirmation, not a dispatch or shipping notification.',
        '',
        'Thank you for supporting MayoCoin!',
        '',
        'The MayoCoin team'
      ].join('\\n');

      try {
        const mail = await smtpTransporter.sendMail({
          from: process.env.SMTP_FROM,
          to: order.customer_email,
          subject: `MayoCoin order confirmation — ${order.order_ref}`,
          text: customerText
        });
        console.log('Customer order confirmation sent:', mail.messageId);
      } catch (mailError) {
        console.error('Customer order confirmation failed:', mailError.message);
      }
    } else {
      console.warn('Customer confirmation skipped: SMTP or customer email is missing.');
    }

    return {
      printful_order_id: String(result.id),
      printful_status: result.status,
      expected_total: expected,
      printful_total: actual,
      cost_ok: costOk
    };
  } catch (error) {
    if (draftSaved) {
      console.error(
        'Printful draft was saved; later processing failed:',
        orderRef, printfulOrderId, error.message
      );
    } else if (printfulPostAttempted) {
      db.prepare(`
        INSERT INTO fulfilment_recovery
          (order_ref, state, printful_order_id, last_error)
        VALUES (?, 'RECONCILIATION_REQUIRED', ?, ?)
        ON CONFLICT(order_ref) DO UPDATE SET
          state = 'RECONCILIATION_REQUIRED',
          printful_order_id = excluded.printful_order_id,
          last_error = excluded.last_error,
          updated_at = CURRENT_TIMESTAMP
      `).run(
        orderRef,
        printfulOrderId,
        String(error.message || error).slice(0, 1000)
      );

      db.prepare(`
        INSERT INTO fulfilment_recovery_events
          (order_ref, event_type, details_json)
        VALUES (?, 'PRINTFUL_SUBMISSION_UNCERTAIN', ?)
      `).run(orderRef, JSON.stringify({
        error: String(error.message || error).slice(0, 1000),
        printful_order_id: printfulOrderId,
        post_attempted: true
      }));

      void sendFulfilmentRecoveryOwnerAlert(orderRef);
      console.error(
        'Printful submission is uncertain; order held for lookup-only reconciliation:',
        orderRef, error.message
      );
    } else {
      db.prepare(`
        UPDATE orders SET status = 'paid', updated_at = CURRENT_TIMESTAMP
        WHERE order_ref = ? AND status = 'fulfilment_pending'
      `).run(orderRef);
    }
    throw error;
  }
}

async function reconcilePrintfulDraft(orderRef) {
  const order = db.prepare(`
    SELECT order_ref, status, payment_status, printful_order_id
    FROM orders WHERE order_ref = ?
  `).get(orderRef);

  if (!order) throw new Error('Order not found');
  if (order.payment_status !== 'paid') {
    throw new Error('Order has not been paid');
  }
  if (order.status !== 'fulfilment_pending' || order.printful_order_id) {
    throw new Error('Order is not awaiting fulfilment reconciliation');
  }

  const recovery = db.prepare(`
    SELECT state FROM fulfilment_recovery WHERE order_ref = ?
  `).get(orderRef);

  if (!recovery || recovery.state !== 'RECONCILIATION_REQUIRED') {
    throw new Error('No unresolved Printful submission requires reconciliation');
  }

  // Lookup only. Never submit another Printful POST from this function.
  const existing = await printfulRequest(
    '/orders/@' + encodeURIComponent(orderRef)
  );
  const result = existing && existing.result;

  if (!result || !result.id) {
    throw new Error('Printful order was not found; no changes made');
  }
  if (String(result.external_id || '') !== orderRef) {
    throw new Error('Printful external_id does not match this order; no changes made');
  }

  const printfulOrderId = String(result.id);
  const saved = db.prepare(`
    UPDATE orders
    SET printful_order_id = ?, status = 'fulfilment_draft',
        updated_at = CURRENT_TIMESTAMP
    WHERE order_ref = ? AND status = 'fulfilment_pending'
      AND payment_status = 'paid' AND printful_order_id IS NULL
  `).run(printfulOrderId, orderRef);

  if (saved.changes !== 1) {
    throw new Error('Order changed during reconciliation; review its current state');
  }

  db.prepare(`
    UPDATE fulfilment_recovery
    SET state = 'RESOLVED', printful_order_id = ?,
        last_error = NULL, updated_at = CURRENT_TIMESTAMP
    WHERE order_ref = ?
  `).run(printfulOrderId, orderRef);

  db.prepare(`
    INSERT INTO fulfilment_recovery_events
      (order_ref, event_type, details_json)
    VALUES (?, 'PRINTFUL_DRAFT_RECONCILED', ?)
  `).run(orderRef, JSON.stringify({
    printful_order_id: printfulOrderId,
    printful_status: result.status || null,
    lookup_only: true
  }));

  return {
    printful_order_id: printfulOrderId,
    printful_status: result.status,
    reconciled: true,
    lookup_only: true
  };
}

const server = http.createServer(async (req, res) => {
  res.setHeader('Content-Type', 'application/json');
  res.setHeader('Cache-Control', 'no-store');

  if (req.url === '/api/health' && req.method === 'GET') {
    res.writeHead(200);
    res.end(JSON.stringify({ status: 'ok', service: 'mayocoin-shop' }));
    return;
  }

  if (req.url === '/api/countries' && req.method === 'GET') {
    try {
      const countries = await getCountries();
      res.writeHead(200);
      res.end(JSON.stringify(countries));
    } catch (error) {
      console.error('Country lookup failed:', error.message);
      res.writeHead(502);
      res.end(JSON.stringify({
        error: 'Delivery country information temporarily unavailable'
      }));
    }
    return;
  }

  if (req.url === '/api/products' && req.method === 'GET') {
    try {
      const products = await getProducts();
      res.writeHead(200);
      res.end(JSON.stringify(products));
    } catch (error) {
      console.error('Product lookup failed:', error.message);
      res.writeHead(502);
      res.end(JSON.stringify({ error: 'Product catalogue temporarily unavailable' }));
    }
    return;
  }

  if (req.url.startsWith('/api/crypto-quote') && req.method === 'GET') {
    try {
      const url = new URL(req.url, 'http://127.0.0.1');
      const amountText = url.searchParams.get('usdc') || '';

      if (!/^\d+(\.\d{1,7})?$/.test(amountText) ||
          Number(amountText) <= 0 ||
          Number(amountText) > 1000000) {
        res.writeHead(400);
        res.end(JSON.stringify({
          error: 'Supply a USDC amount greater than zero and no more than 1000000, with up to 7 decimal places'
        }));
        return;
      }

      const quote = await getCryptoQuote(amountText);
      res.writeHead(200);
      res.end(JSON.stringify(quote));
    } catch (error) {
      console.error('Crypto quote failed:', error.message);
      res.writeHead(502);
      res.end(JSON.stringify({
        error: 'Unable to retrieve Stellar payment routes'
      }));
    }
    return;
  }

  
const orderMatch = req.url.match(/^\/api\/orders\/([a-f0-9]{32})$/);

if (orderMatch && req.method === 'GET') {
  try {
    const order = db.prepare(`
      SELECT order_ref, status, currency, total, customer_email,
             items_json, recipient_json, estimate_json, expires_at
      FROM orders WHERE order_ref = ?
    `).get(orderMatch[1]);

    if (!order) {
      res.writeHead(404);
      res.end(JSON.stringify({ error: 'Order not found' }));
      return;
    }

    if (order.status !== 'draft' || Date.parse(order.expires_at) <= Date.now()) {
      if (order.status === 'draft') {
        db.prepare("UPDATE orders SET status='expired', updated_at=CURRENT_TIMESTAMP WHERE order_ref=?")
          .run(order.order_ref);
      }
      res.writeHead(410);
      res.end(JSON.stringify({ error: 'This order draft has expired. Please return to the shop and create a new estimate.' }));
      return;
    }

    res.writeHead(200);
    res.end(JSON.stringify({
      order_ref: order.order_ref,
      status: order.status,
      currency: order.currency,
      total: order.total,
      customer_email: order.customer_email,
      items: JSON.parse(order.items_json),
      recipient: JSON.parse(order.recipient_json),
      estimate: JSON.parse(order.estimate_json),
      expires_at: order.expires_at
    }));
  } catch (error) {
    console.error('Order summary lookup failed:', error.message);
    res.writeHead(500);
    res.end(JSON.stringify({ error: 'Unable to retrieve order summary' }));
  }
  return;
}


const emailMatch = req.url.match(/^\/api\/orders\/([a-f0-9]{32})\/email$/);

if (emailMatch && req.method === 'POST') {
  try {
    const body = await readJson(req);
    const name = typeof body.name === 'string' ? body.name.trim() : '';
    const email = typeof body.email === 'string' ? body.email.trim() : '';

    if (!name || name.length > 100 || /[<>\r\n]/.test(name)) {
      res.writeHead(400);
      res.end(JSON.stringify({ error: 'Please enter your full name (up to 100 characters)' }));
      return;
    }

    if (email.length > 254 ||
        !/^[^\s@]+@[^\s@]+\.[^\s@]+$/.test(email)) {
      res.writeHead(400);
      res.end(JSON.stringify({ error: 'Please enter a valid email address' }));
      return;
    }

    const order = db.prepare(`
      SELECT status, expires_at, recipient_json FROM orders WHERE order_ref = ?
    `).get(emailMatch[1]);

    if (!order) {
      res.writeHead(404);
      res.end(JSON.stringify({ error: 'Order not found' }));
      return;
    }

    if (order.status !== 'draft' || Date.parse(order.expires_at) <= Date.now()) {
      if (order.status === 'draft') {
        db.prepare("UPDATE orders SET status='expired', updated_at=CURRENT_TIMESTAMP WHERE order_ref=?")
          .run(emailMatch[1]);
      }
      res.writeHead(410);
      res.end(JSON.stringify({ error: 'This order draft has expired. Please return to the shop and create a new estimate.' }));
      return;
    }

    const recipient = JSON.parse(order.recipient_json);
    recipient.name = name;

    db.prepare(`
      UPDATE orders
      SET customer_email = ?, recipient_json = ?, updated_at = CURRENT_TIMESTAMP
      WHERE order_ref = ?
    `).run(email, JSON.stringify(recipient), emailMatch[1]);

    res.writeHead(200);
    res.end(JSON.stringify({ saved: true, name, email }));
  } catch (error) {
    console.error('Order email update failed:', error.message);
    res.writeHead(500);
    res.end(JSON.stringify({ error: 'Unable to save email address' }));
  }
  return;
}

if (req.url === '/api/orders/draft' && req.method === 'POST') {
    try {
      const body = await readJson(req);
      const draft = await createOrderDraft(body);
      res.writeHead(201);
      res.end(JSON.stringify(draft));
    } catch (error) {
      const countryUnavailable = /can't ship products to this country|can’t ship products to this country/i.test(error.message);
      const clientError = countryUnavailable || /Basket|Delivery|address|postcode|quantity|variant|Request too large|Unexpected end|JSON/i.test(error.message);
      console.error('Order draft creation failed:', error.message);
      res.writeHead(clientError ? 400 : 502);
      res.end(JSON.stringify({
        error: countryUnavailable
          ? "Sorry, our fulfilment partner can't currently ship to this country. Please choose another delivery country."
          : clientError ? error.message : 'Unable to create order draft'
      }));
    }
    return;
  }

  const paymentMatch = req.url.match(/^\/api\/orders\/([a-f0-9]{32})\/payment$/);

  if (paymentMatch && req.method === 'POST') {
    if (!PAYMENTS_ENABLED) {
      res.writeHead(503);
      res.end(JSON.stringify({ error: 'Checkout is temporarily unavailable. Please try again later.' }));
      return;
    }

    try {
      if (!/^G[A-Z2-7]{55}$/.test(STELLAR_RECEIVING_ADDRESS)) {
        console.error('STELLAR_RECEIVING_ADDRESS is not a valid Stellar address');
        res.writeHead(503);
        res.end(JSON.stringify({ error: 'Payments are temporarily unavailable' }));
        return;
      }

      const body = await readJson(req);
      const choice = String(body.asset || '');
      if (!['USDC', 'XLM', 'MayoCoin'].includes(choice)) {
        res.writeHead(400);
        res.end(JSON.stringify({ error: 'Choose USDC, XLM or MayoCoin' }));
        return;
      }

      const ref = paymentMatch[1];
      const order = db.prepare(`
        SELECT status, customer_email, recipient_json, estimate_json, payment_memo, expires_at
        FROM orders WHERE order_ref = ?
      `).get(ref);

      if (!order) {
        res.writeHead(404);
        res.end(JSON.stringify({ error: 'Order not found' }));
        return;
      }

      if (order.status !== 'draft' || Date.parse(order.expires_at) <= Date.now()) {
        if (order.status === 'draft') {
          db.prepare("UPDATE orders SET status='expired', updated_at=CURRENT_TIMESTAMP WHERE order_ref=?").run(ref);
        }
        res.writeHead(410);
        res.end(JSON.stringify({ error: 'This order draft has expired. Please return to the shop and create a new estimate.' }));
        return;
      }

      const recipient = JSON.parse(order.recipient_json);
      if (!recipient.name || !order.customer_email) {
        res.writeHead(400);
        res.end(JSON.stringify({ error: 'Please enter your full name and email address first' }));
        return;
      }

      const estimate = JSON.parse(order.estimate_json);
      const amountDue = Number(estimate.crypto_settlement && estimate.crypto_settlement.amount);
      if (!Number.isFinite(amountDue) || amountDue <= 0) {
        throw new Error('Order has no valid settlement amount');
      }
      const usdcAmount = amountDue.toFixed(7);

      let payWith;
      if (choice === 'USDC') {
        payWith = { asset: 'USDC', issuer: STELLAR_USDC_ISSUER, send_max: usdcAmount, path: [] };
      } else {
        const quote = await getCryptoQuote(usdcAmount);
        const best = quote.best[choice];
        if (!best) {
          res.writeHead(502);
          res.end(JSON.stringify({ error: 'No payment route is available for ' + choice + ' right now. Please try another asset.' }));
          return;
        }
        payWith = {
          asset: choice,
          issuer: choice === 'XLM' ? null : best.source_asset_issuer,
          send_max: (Number(best.source_amount) * 1.01).toFixed(7),
          path: best.route
        };
      }

      let memo = order.payment_memo;
      if (!memo) {
        const alphabet = 'ABCDEFGHJKLMNPQRSTUVWXYZ23456789';
        for (let i = 0; i < 5 && !memo; i++) {
          const bytes = randomBytes(8);
          const candidate = 'MC-' + Array.from(bytes, b => alphabet[b % 32]).join('');
          if (!db.prepare('SELECT 1 FROM orders WHERE payment_memo = ?').get(candidate)) {
            memo = candidate;
          }
        }
        if (!memo) throw new Error('Could not allocate a payment memo');
      }

      const expiresAt = new Date(Date.now() + 2 * 60 * 60 * 1000).toISOString();
      db.prepare(`
        UPDATE orders
        SET payment_method = ?, payment_asset = 'USDC', payment_amount = ?,
            payment_memo = ?, expires_at = ?, updated_at = CURRENT_TIMESTAMP
        WHERE order_ref = ?
      `).run(choice, usdcAmount, memo, expiresAt, ref);

      res.writeHead(200);
      res.end(JSON.stringify({
        destination: STELLAR_RECEIVING_ADDRESS,
        memo,
        settlement: { asset: 'USDC', issuer: STELLAR_USDC_ISSUER, amount: usdcAmount },
        pay_with: payWith,
        expires_at: expiresAt
      }));
    } catch (error) {
      console.error('Payment setup failed:', error.message);
      res.writeHead(500);
      res.end(JSON.stringify({ error: 'Unable to set up payment' }));
    }
    return;
  }


  const hashMatch = req.url.split('?')[0].match(/^\/api\/orders\/([a-f0-9]{32})\/expected-hash$/i);
  if (hashMatch && req.method === 'POST') {
    const ref = hashMatch[1].toLowerCase();
    try {
      const body = await readJson(req);
      const expectedHash = String(body.tx_hash || '').toLowerCase();
      const signedXdr = String(body.signed_xdr || '');

      if (!/^[a-f0-9]{64}$/.test(expectedHash) || !signedXdr || signedXdr.length > 20000) {
        res.writeHead(400);
        res.end(JSON.stringify({ error: 'A valid transaction hash and signed transaction are required' }));
        return;
      }

      let signedTransaction;
      let calculatedHash;
      try {
        signedTransaction = TransactionBuilder.fromXDR(signedXdr, NETWORK_PASSPHRASE);
        calculatedHash = Buffer.from(signedTransaction.hash()).toString('hex').toLowerCase();
      } catch {
        res.writeHead(422);
        res.end(JSON.stringify({ error: 'Signed transaction is invalid for this Stellar network' }));
        return;
      }

      if (calculatedHash !== expectedHash) {
        res.writeHead(422);
        res.end(JSON.stringify({ error: 'Signed transaction does not match its supplied hash' }));
        return;
      }

      const timebounds = signedTransaction.timeBounds;
      const currentTime = Math.floor(Date.now() / 1000);
      const minTime = Number(timebounds?.minTime);
      const maxTime = Number(timebounds?.maxTime);

      if (
        !timebounds ||
        !Number.isSafeInteger(minTime) ||
        !Number.isSafeInteger(maxTime) ||
        maxTime === 0 ||
        maxTime <= currentTime ||
        minTime > currentTime
      ) {
        res.writeHead(422);
        res.end(JSON.stringify({ error: 'Signed transaction has invalid or expired timebounds' }));
        return;
      }

      const order = db.prepare(`
        SELECT status, payment_status, payment_memo, payment_amount, expected_tx_hash
        FROM orders WHERE order_ref = ?
      `).get(ref);

      if (!order) {
        res.writeHead(404);
        res.end(JSON.stringify({ error: 'Order not found' }));
        return;
      }

      if (!['draft', 'expired'].includes(order.status) ||
          order.payment_status !== 'unpaid' || !order.payment_memo) {
        res.writeHead(409);
        res.end(JSON.stringify({ error: 'Order is not ready to register a payment hash' }));
        return;
      }

      let hasValidSourceSignature = false;
      try {
        const sourceKey = Keypair.fromPublicKey(signedTransaction.source);
        const transactionHash = Buffer.from(signedTransaction.hash());

        hasValidSourceSignature = signedTransaction.signatures.some(
          decorated => sourceKey.verify(
            transactionHash,
            decorated.signature.value
          )
        );
      } catch (signatureError) {
        console.warn('Signed transaction signature validation failed:',
          signatureError.message);
      }

      if (!hasValidSourceSignature) {
        res.writeHead(422);
        res.end(JSON.stringify({ error: 'A valid source-account signature is required' }));
        return;
      }

      if (
        signedTransaction.memo.type !== 'text' ||
        Buffer.from(signedTransaction.memo.value).toString('utf8') !== order.payment_memo
      ) {
        res.writeHead(422);
        res.end(JSON.stringify({ error: 'Signed transaction memo does not match this order' }));
        return;
      }

      const operations = signedTransaction.operations || [];
      if (operations.length !== 1) {
        res.writeHead(422);
        res.end(JSON.stringify({ error: 'Transaction must contain exactly one payment operation' }));
        return;
      }

      const operation = operations[0];
      const destinationAsset = operation.type === 'payment'
        ? operation.asset
        : operation.type === 'pathPaymentStrictReceive'
          ? operation.destAsset
          : null;
      const destinationAmount = operation.type === 'payment'
        ? operation.amount
        : operation.type === 'pathPaymentStrictReceive'
          ? operation.destAmount
          : null;

      if (
        !destinationAsset ||
        operation.destination !== STELLAR_RECEIVING_ADDRESS ||
        destinationAsset.code !== 'USDC' ||
        destinationAsset.issuer !== STELLAR_USDC_ISSUER ||
        destinationAmount !== order.payment_amount
      ) {
        res.writeHead(422);
        res.end(JSON.stringify({ error: 'Signed transaction does not match the order payment' }));
        return;
      }

      if (order.expected_tx_hash) {
        if (order.expected_tx_hash === expectedHash) {
          res.writeHead(200);
          res.end(JSON.stringify({ registered: true, unchanged: true }));
        } else {
          res.writeHead(409);
          res.end(JSON.stringify({ error: 'A different transaction hash is already registered for this order' }));
        }
        return;
      }

      const result = db.prepare(`
        UPDATE orders SET expected_tx_hash = ?, updated_at = CURRENT_TIMESTAMP
        WHERE order_ref = ? AND expected_tx_hash IS NULL
          AND payment_status = 'unpaid'
      `).run(expectedHash, ref);

      if (result.changes !== 1) {
        res.writeHead(409);
        res.end(JSON.stringify({ error: 'Order changed while registering the transaction hash' }));
        return;
      }

      res.writeHead(200);
      res.end(JSON.stringify({ registered: true }));
    } catch (error) {
      console.error('Expected hash registration failed:', error.message);
      res.writeHead(500);
      res.end(JSON.stringify({ error: 'Unable to register transaction hash' }));
    }
    return;
  }


  const submissionErrorMatch = req.url.split('?')[0].match(/^\/api\/orders\/([a-f0-9]{32})\/submission-error$/i);
  if (submissionErrorMatch && req.method === 'POST') {
    const ref = submissionErrorMatch[1].toLowerCase();

    try {
      const body = await readJson(req);
      const txHash = String(body.tx_hash || '').toLowerCase();
      const supplied = body.result_codes || {};
      const txCode = String(supplied.transaction || '');
      const operations = Array.isArray(supplied.operations)
        ? supplied.operations.filter(x => typeof x === 'string' && /^op_[a-z0-9_]+$/.test(x)).slice(0, 20)
        : [];

      const knownTxCodes = new Set([
        'tx_fee_bump_inner_success', 'tx_success', 'tx_failed',
        'tx_too_early', 'tx_too_late', 'tx_missing_operation',
        'tx_bad_seq', 'tx_bad_auth', 'tx_insufficient_balance',
        'tx_no_account', 'tx_insufficient_fee', 'tx_bad_auth_extra',
        'tx_internal_error', 'tx_not_supported', 'tx_fee_bump_inner_failed',
        'tx_bad_sponsorship', 'tx_bad_min_seq_age_or_gap', 'tx_malformed',
        'tx_soroban_invalid', 'tx_frozen_key_accessed'
      ]);

      if (!/^[a-f0-9]{64}$/.test(txHash) ||
          (!knownTxCodes.has(txCode) && operations.length === 0)) {
        res.writeHead(400);
        res.end(JSON.stringify({ error: 'A valid transaction hash and recognised Stellar result code are required' }));
        return;
      }

      const order = db.prepare(`
        SELECT status, payment_status, expected_tx_hash, payment_tx_hash
        FROM orders WHERE order_ref = ?
      `).get(ref);

      if (!order) {
        res.writeHead(404);
        res.end(JSON.stringify({ error: 'Order not found' }));
        return;
      }

      if (order.payment_status === 'paid' && order.payment_tx_hash === txHash) {
        res.writeHead(200);
        res.end(JSON.stringify({ recorded: false, status: 'paid', action: 'PAYMENT_CONFIRMED' }));
        return;
      }

      if (order.payment_status !== 'unpaid' || order.expected_tx_hash !== txHash) {
        res.writeHead(409);
        res.end(JSON.stringify({ error: 'The reported transaction does not match the registered unpaid order' }));
        return;
      }

      const decision = decideRecovery({
        source: 'browser',
        classification: 'SUBMISSION_ERROR_REPORTED',
        transactionCode: txCode,
        operationCodes: operations
      });
      const action = decision.action;
      const message = decision.customerMessage;

      const details = JSON.stringify({
        source: 'browser_submission_report',
        transaction_code: knownTxCodes.has(txCode) ? txCode : null,
        operation_codes: operations
      });

      db.prepare(`
        INSERT INTO payment_recovery (
          order_ref, tx_hash, classification, severity, state,
          submission_status, transaction_result_code,
          operation_result_codes_json, last_error, updated_at
        ) VALUES (?, ?, 'SUBMISSION_ERROR_REPORTED', 'REVIEW',
                  'RECONCILIATION_REQUIRED', 'ERROR_REPORTED', ?, ?, ?, CURRENT_TIMESTAMP)
        ON CONFLICT(order_ref) DO UPDATE SET
          tx_hash = excluded.tx_hash,
          classification = excluded.classification,
          severity = excluded.severity,
          state = excluded.state,
          submission_status = excluded.submission_status,
          transaction_result_code = excluded.transaction_result_code,
          operation_result_codes_json = excluded.operation_result_codes_json,
          last_error = excluded.last_error,
          updated_at = CURRENT_TIMESTAMP
      `).run(
        ref, txHash,
        knownTxCodes.has(txCode) ? txCode : null,
        JSON.stringify(operations),
        'Stellar submission error reported by browser; reconciliation required'
      );

      db.prepare(`
        INSERT INTO payment_recovery_events (
          order_ref, tx_hash, event_type, classification,
          severity, details_json
        ) VALUES (?, ?, 'SUBMISSION_ERROR_REPORTED',
                  'SUBMISSION_ERROR_REPORTED', 'REVIEW', ?)
      `).run(ref, txHash, details);

      res.writeHead(200);
      res.end(JSON.stringify({
        recorded: true,
        state: 'RECONCILIATION_REQUIRED',
        action,
        retry_allowed: false,
        message
      }));
    } catch (error) {
      console.error('Submission error recording failed:', error.message);
      res.writeHead(500);
      res.end(JSON.stringify({ error: 'Unable to record the submission error' }));
    }
    return;
  }

  const verifyMatch = req.url.split('?')[0].match(/^\/api\/orders\/([a-f0-9]{32})\/verify$/i);
  if (verifyMatch && req.method === 'POST') {
    const ref = verifyMatch[1].toLowerCase();

    try {
      const body = await readJson(req);
      const txHash = String(body.tx_hash || '').toLowerCase();

      if (!/^[a-f0-9]{64}$/.test(txHash)) {
        res.writeHead(400);
        res.end(JSON.stringify({ error: 'Please provide a valid Stellar transaction hash' }));
        return;
      }

      const order = db.prepare(`
        SELECT status, payment_status, payment_asset, payment_amount,
               payment_memo, expires_at, updated_at, payment_tx_hash,
               expected_tx_hash
        FROM orders WHERE order_ref = ?
      `).get(ref);

      if (!order) {
        res.writeHead(404);
        res.end(JSON.stringify({ error: 'Order not found' }));
        return;
      }

      if (!order.expected_tx_hash || order.expected_tx_hash !== txHash) {
        res.writeHead(422);
        res.end(JSON.stringify({ error: 'Transaction hash does not match the transaction registered for this order' }));
        return;
      }

      if (order.payment_status === 'paid' && order.payment_tx_hash === txHash) {
        res.writeHead(200);
        res.end(JSON.stringify({ verified: true, status: 'paid', idempotent: true }));
        return;
      }

      if (!['draft', 'expired'].includes(order.status) || order.payment_status !== 'unpaid') {
        res.writeHead(409);
        res.end(JSON.stringify({ error: 'This order is not awaiting payment' }));
        return;
      }

      if (!order.payment_memo || order.payment_asset !== 'USDC' ||
          !order.payment_amount || !order.expires_at) {
        res.writeHead(409);
        res.end(JSON.stringify({ error: 'A valid payment request has not been set up for this order' }));
        return;
      }

      const txResponse = await fetch(
        HORIZON_URL + '/transactions/' + txHash,
        { signal: AbortSignal.timeout(15000) }
      );

      if (txResponse.status === 404) {
        const details = JSON.stringify({
          source: 'horizon_transaction_lookup',
          horizon_status: 'not_found',
          meaning: 'Transaction not yet found; outcome remains uncertain'
        });

        db.prepare(`
          INSERT INTO payment_recovery (
            order_ref, tx_hash, classification, severity, state,
            submission_status, horizon_status, last_error, updated_at
          ) VALUES (?, ?, 'UNKNOWN', 'REVIEW', 'RECONCILIATION_REQUIRED',
                    'LOOKUP_PENDING', 'not_found',
                    'Horizon has not found the transaction yet', CURRENT_TIMESTAMP)
          ON CONFLICT(order_ref) DO UPDATE SET
            tx_hash = excluded.tx_hash,
            classification = CASE
              WHEN payment_recovery.state IN ('INCLUDED_FAILURE', 'RESOLVED')
              THEN payment_recovery.classification ELSE 'UNKNOWN' END,
            severity = CASE
              WHEN payment_recovery.state IN ('INCLUDED_FAILURE', 'RESOLVED')
              THEN payment_recovery.severity ELSE 'REVIEW' END,
            state = CASE
              WHEN payment_recovery.state IN ('INCLUDED_FAILURE', 'RESOLVED')
              THEN payment_recovery.state ELSE 'RECONCILIATION_REQUIRED' END,
            submission_status = CASE
              WHEN payment_recovery.state IN ('INCLUDED_FAILURE', 'RESOLVED')
              THEN payment_recovery.submission_status ELSE 'LOOKUP_PENDING' END,
            horizon_status = CASE
              WHEN payment_recovery.state IN ('INCLUDED_FAILURE', 'RESOLVED')
              THEN payment_recovery.horizon_status ELSE 'not_found' END,
            last_error = CASE
              WHEN payment_recovery.state IN ('INCLUDED_FAILURE', 'RESOLVED')
              THEN payment_recovery.last_error
              ELSE excluded.last_error END,
            updated_at = CURRENT_TIMESTAMP
        `).run(ref, txHash);

        db.prepare(`
          INSERT INTO payment_recovery_events (
            order_ref, tx_hash, event_type, classification,
            severity, details_json
          ) VALUES (?, ?, 'HORIZON_NOT_FOUND', 'UNKNOWN', 'REVIEW', ?)
        `).run(ref, txHash, details);

        res.writeHead(422);
        res.end(JSON.stringify({
          error: 'Horizon has not found this transaction yet. Please try again shortly.',
          recovery_state: 'RECONCILIATION_REQUIRED',
          retry_allowed: false
        }));
        return;
      }
      if (!txResponse.ok) throw new Error('Horizon transaction lookup failed: HTTP ' + txResponse.status);

      const tx = await txResponse.json();


      if (tx.hash !== txHash) {
        res.writeHead(422);
        res.end(JSON.stringify({ error: 'Horizon returned a different transaction hash' }));
        return;
      }

      if (tx.successful === false) {
        let decoded = null;
        let decodeError = null;

        try {
          decoded = decodeTransactionResult(tx.result_xdr);
        } catch (error) {
          decodeError = error.message;
          console.error('Could not decode failed transaction result:', error.message);
        }

        const operationResults =
          decoded?.innerTransaction?.operations || decoded?.operations || [];

        const operationCodes = operationResults.map(op => ({
          operation: op.operationType,
          result: op.result?.name || op.name || 'UNKNOWN'
        }));

        const classification = decoded?.classification || 'UNKNOWN';
        const decision = decideRecovery({
          source: 'horizon',
          classification,
          transactionCode: decoded?.transaction?.name || null,
          operationCodes,
          horizonStatus: 'included_failed'
        });
        const state = decision.state;

        const details = {
          source: 'horizon_transaction_lookup',
          classification,
          transaction: decoded?.transaction || null,
          operations: operationCodes,
          inner_transaction: decoded?.innerTransaction
            ? {
                hash: decoded.innerTransaction.hash,
                classification: decoded.innerTransaction.classification,
                transaction: decoded.innerTransaction.transaction
              }
            : null,
          sequence: tx.sequence || null,
          fee_charged: tx.fee_charged || null,
          ledger: tx.ledger || null,
          created_at: tx.created_at || null,
          decode_error: decodeError
        };

        db.prepare(`
          INSERT INTO payment_recovery (
            order_ref, tx_hash, classification, severity, state,
            submission_status, horizon_status, transaction_result_code,
            operation_result_codes_json, sequence_number, fee_charged,
            last_error, updated_at
          ) VALUES (?, ?, ?, ?, ?, 'INCLUDED', 'included_failed',
                    ?, ?, ?, ?, ?, CURRENT_TIMESTAMP)
          ON CONFLICT(order_ref) DO UPDATE SET
            tx_hash = excluded.tx_hash,
            classification = excluded.classification,
            severity = excluded.severity,
            state = excluded.state,
            submission_status = 'INCLUDED',
            horizon_status = 'included_failed',
            transaction_result_code = excluded.transaction_result_code,
            operation_result_codes_json = excluded.operation_result_codes_json,
            sequence_number = excluded.sequence_number,
            fee_charged = excluded.fee_charged,
            last_error = excluded.last_error,
            updated_at = CURRENT_TIMESTAMP
        `).run(
          ref,
          txHash,
          classification,
          decision.severity,
          state,
          decoded?.transaction?.name || null,
          JSON.stringify(operationCodes),
          tx.sequence || null,
          tx.fee_charged || decoded?.feeChargedStroops || null,
          decodeError || 'Transaction was included in Stellar but unsuccessful'
        );

        db.prepare(`
          INSERT INTO payment_recovery_events (
            order_ref, tx_hash, event_type, classification,
            severity, details_json
          ) VALUES (?, ?, 'HORIZON_INCLUDED_FAILURE', ?, ?, ?)
        `).run(ref, txHash, classification, decision.severity, JSON.stringify(details));

        void sendRecoveryOwnerAlert(ref, 'INCLUDED_FAILURE');

        res.writeHead(422);
        res.end(JSON.stringify({
          error: decision.customerMessage,
          payment_status: 'unpaid',
          recovery_state: state
        }));
        return;
      }

      if (tx.hash !== txHash || tx.successful !== true ||
          tx.memo_type !== 'text' || tx.memo !== order.payment_memo) {
        res.writeHead(422);
        res.end(JSON.stringify({ error: 'The transaction does not match this order or was not successful' }));
        return;
      }

      const createdAt = Date.parse(tx.created_at);
      const paymentExpiry = Date.parse(order.expires_at);
      const paymentSetupAt = Date.parse(order.updated_at.replace(' ', 'T') + 'Z');

      if (!Number.isFinite(createdAt) || !Number.isFinite(paymentExpiry) ||
          createdAt > paymentExpiry ||
          (Number.isFinite(paymentSetupAt) && createdAt < paymentSetupAt - 5000)) {
        res.writeHead(422);
        res.end(JSON.stringify({ error: 'The transaction was not made within this payment request window' }));
        return;
      }

      const opsResponse = await fetch(
        HORIZON_URL + '/transactions/' + txHash + '/operations?limit=200',
        { signal: AbortSignal.timeout(15000) }
      );
      if (!opsResponse.ok) throw new Error('Horizon operations lookup failed: HTTP ' + opsResponse.status);

      const opsData = await opsResponse.json();
      const matching = (opsData._embedded && opsData._embedded.records || []).filter(op =>
        (op.type === 'payment' || op.type === 'path_payment_strict_receive') &&
        op.to === STELLAR_RECEIVING_ADDRESS &&
        op.asset_type !== 'native' &&
        op.asset_code === 'USDC' &&
        op.asset_issuer === STELLAR_USDC_ISSUER &&
        (!op.transaction_hash || op.transaction_hash === txHash)
      );

      if (matching.length !== 1) {
        res.writeHead(422);
        res.end(JSON.stringify({ error: 'No single matching USDC payment to the shop was found in that transaction' }));
        return;
      }

      function amountUnits(value) {
        const match = String(value).match(/^(\d+)(?:\.(\d{1,7}))?$/);
        if (!match) throw new Error('Invalid USDC amount returned by Horizon');
        return BigInt(match[1]) * 10000000n +
          BigInt((match[2] || '').padEnd(7, '0'));
      }

      if (amountUnits(matching[0].amount) !== amountUnits(order.payment_amount)) {
        res.writeHead(422);
        res.end(JSON.stringify({ error: 'The USDC amount received does not match the order total' }));
        return;
      }

      const update = db.prepare(`
        UPDATE orders
        SET status = 'paid', payment_status = 'paid',
            payment_tx_hash = ?, updated_at = CURRENT_TIMESTAMP
        WHERE order_ref = ? AND status IN ('draft', 'expired')
          AND payment_status = 'unpaid' AND payment_tx_hash IS NULL
      `).run(txHash, ref);

      if (update.changes !== 1) {
        const latest = db.prepare(
          'SELECT payment_status, payment_tx_hash FROM orders WHERE order_ref = ?'
        ).get(ref);

        if (latest && latest.payment_status === 'paid' && latest.payment_tx_hash === txHash) {
          res.writeHead(200);
          res.end(JSON.stringify({ verified: true, status: 'paid', idempotent: true }));
          return;
        }

        res.writeHead(409);
        res.end(JSON.stringify({ error: 'The order changed while the payment was being verified' }));
        return;
      }


      try {
        db.prepare(`
          INSERT INTO payment_recovery (
            order_ref, tx_hash, classification, severity, state,
            submission_status, horizon_status, operation_result_codes_json,
            last_error, updated_at
          ) VALUES (?, ?, 'SUCCESS', 'INFO', 'RESOLVED',
                    'INCLUDED', 'successful', '[]', NULL, CURRENT_TIMESTAMP)
          ON CONFLICT(order_ref) DO UPDATE SET
            tx_hash = excluded.tx_hash,
            classification = 'SUCCESS',
            severity = 'INFO',
            state = 'RESOLVED',
            submission_status = 'INCLUDED',
            horizon_status = 'successful',
            operation_result_codes_json = '[]',
            last_error = NULL,
            updated_at = CURRENT_TIMESTAMP
        `).run(ref, txHash);

        db.prepare(`
          INSERT INTO payment_recovery_events (
            order_ref, tx_hash, event_type, classification,
            severity, details_json
          ) VALUES (?, ?, 'HORIZON_PAYMENT_CONFIRMED',
                    'SUCCESS', 'INFO', ?)
        `).run(ref, txHash, JSON.stringify({
          source: 'horizon',
          outcome: 'successful',
          payment_verified: true
        }));
      } catch (recoveryError) {
        console.error('Recovery resolution recording failed:', ref, recoveryError.message);
      }

      createPrintfulDraft(ref)
        .then(r => console.log('Printful draft created for', ref, r.printful_order_id, 'cost_ok=' + r.cost_ok))
        .catch(e => console.error('Printful draft FAILED for', ref + ':', e.message));

      res.writeHead(200);
      res.end(JSON.stringify({ verified: true, status: 'paid' }));
    } catch (error) {
      if (error && error.code === 'SQLITE_CONSTRAINT_UNIQUE') {
        res.writeHead(409);
        res.end(JSON.stringify({ error: 'This transaction has already been used for another order' }));
        return;
      }
      console.error('Payment verification failed:', error.message);
      res.writeHead(502);
      res.end(JSON.stringify({ error: 'Unable to verify the payment with the Stellar network right now' }));
    }
    return;
  }

 req.url.split('?')[0].match(/^\/api\/orders\/([a-f0-9]{32})\/verify$/i);
  if (req.url === '/api/estimate' && req.method === 'POST') {
    try {
      const body = await readJson(req);
      const estimate = await estimateBasket(body);
      res.writeHead(200);
      res.end(JSON.stringify(estimate));
    } catch (error) {
      const countryUnavailable = /can't ship products to this country|can’t ship products to this country/i.test(error.message);
      const clientError = countryUnavailable || /Basket|Delivery|address|postcode|quantity|variant|Request too large|Unexpected end|JSON/i.test(error.message);
      console.error('Basket estimate failed:', error.message);
      res.writeHead(clientError ? 400 : 502);
      res.end(JSON.stringify({
        error: countryUnavailable
          ? "Sorry, our fulfilment partner can't currently ship to this country. Please choose another delivery country."
          : clientError ? error.message : 'Unable to calculate basket estimate'
      }));
    }
    return;
  }

  res.writeHead(404);
  res.end(JSON.stringify({ error: 'Not found' }));
});

if (['--create-draft', '--reconcile-draft'].includes(process.argv[2])) {
  const mode = process.argv[2];
  const ref = String(process.argv[3] || '');

  if (process.env.MANUAL_FULFILMENT_ENABLED !== 'true') {
    console.error('Manual fulfilment is disabled. Set MANUAL_FULFILMENT_ENABLED=true explicitly to proceed.');
    process.exit(2);
  }

  if (!/^[a-f0-9]{32}$/.test(ref)) {
    console.error(`Usage: node server.mainnet.js ${mode} <32-character order reference>`);
    process.exit(2);
  }

  const action = mode === '--reconcile-draft'
    ? reconcilePrintfulDraft(ref)
    : createPrintfulDraft(ref);

  action
    .then(result => { console.log(JSON.stringify(result, null, 2)); process.exit(0); })
    .catch(error => {
      console.error(mode === '--reconcile-draft' ? 'Reconciliation failed:' : 'Draft failed:', error.message);
      process.exit(1);
    });
} else {
  server.listen(Number(process.env.PORT) || 3200, '127.0.0.1', () => {
    console.log('MayoCoin shop backend listening on 127.0.0.1:' + (Number(process.env.PORT) || 3200));
    sweepRecoveryOwnerAlerts();
    const recoveryAlertTimer = setInterval(sweepRecoveryOwnerAlerts, 60 * 1000);
    recoveryAlertTimer.unref();

    sweepFulfilmentRecoveryOwnerAlerts();
    const fulfilmentRecoveryAlertTimer =
      setInterval(sweepFulfilmentRecoveryOwnerAlerts, 60 * 1000);
    fulfilmentRecoveryAlertTimer.unref();

    const runRetentionSweep = () => {
      try {
        sweepCustomerPersonalDataRetention();
      } catch (error) {
        console.error('Privacy retention sweep failed:', error.message);
      }
    };
    runRetentionSweep();
    const retentionTimer = setInterval(runRetentionSweep, 24 * 60 * 60 * 1000);
    retentionTimer.unref();
  });
}
