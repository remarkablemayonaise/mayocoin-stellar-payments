const assert = require('node:assert/strict');
const { randomBytes } = require('node:crypto');

for (const key of [
  'SMTP_HOST', 'SMTP_PORT', 'SMTP_SECURE',
  'SMTP_USER', 'SMTP_PASS', 'SMTP_FROM', 'SMTP_TO'
]) delete process.env[key];

process.env.DB_PATH = '/tmp/mayocoin-fulfilment-mainnet-test.db';
process.env.PRINTFUL_API_TOKEN = 'mock-test-token';
process.env.STELLAR_NETWORK = 'PUBLIC';
process.env.HORIZON_URL = 'https://horizon.stellar.org';
process.env.PAYMENTS_ENABLED = 'false';

const { db, createPrintfulDraft, reconcilePrintfulDraft } =
  require('./server.mainnet.fulfilment-test.js');

let passed = 0;
let calls = [];

function mockFetch(...responses) {
  calls = [];
  const queue = [...responses];

  global.fetch = async (url, options = {}) => {
    calls.push({ url: String(url), method: options.method || 'GET' });
    if (!queue.length) throw new Error('Unexpected mocked fetch request');
    const next = queue.shift();
    return new Response(JSON.stringify(next.body), {
      status: next.status || 200,
      headers: { 'Content-Type': 'application/json' }
    });
  };
}

function response(id, externalId, status = 'draft') {
  return {
    body: {
      code: 200,
      result: {
        id,
        external_id: externalId,
        status,
        costs: { total: '10.00', currency: 'GBP' }
      }
    }
  };
}

function newOrder(status = 'paid', printfulId = null) {
  const ref = randomBytes(16).toString('hex');
  db.prepare(`
    INSERT INTO orders (
      order_ref, status, currency, total, customer_email,
      printful_order_id, items_json, recipient_json, estimate_json,
      payment_status
    ) VALUES (?, ?, 'GBP', 18.69, NULL, ?, ?, ?, ?, 'paid')
  `).run(
    ref, status, printfulId,
    JSON.stringify([{ variant_id: 12345, quantity: 1 }]),
    JSON.stringify({
      name: 'Mock Recipient',
      address1: '1 Test Street',
      city: 'Test City',
      country_code: 'GB',
      zip: 'AB1 2CD'
    }),
    JSON.stringify({ fulfilment: { total: 10, currency: 'GBP' } })
  );
  return ref;
}

function order(ref) {
  return db.prepare(`
    SELECT status, payment_status, printful_order_id
    FROM orders WHERE order_ref = ?
  `).get(ref);
}

function recovery(ref) {
  return db.prepare(`
    SELECT state, printful_order_id FROM fulfilment_recovery
    WHERE order_ref = ?
  `).get(ref);
}

function eventCount(ref, type) {
  return db.prepare(`
    SELECT COUNT(*) AS n FROM fulfilment_recovery_events
    WHERE order_ref = ? AND event_type = ?
  `).get(ref, type).n;
}

async function test(name, fn) {
  await fn();
  passed++;
  console.log(`PASS ${passed}: ${name}`);
}

(async () => {
  await test('successful POST records one draft', async () => {
    const ref = newOrder();
    mockFetch(response(7001, ref));
    const result = await createPrintfulDraft(ref);
    assert.equal(result.printful_order_id, '7001');
    assert.equal(order(ref).status, 'fulfilment_draft');
    assert.equal(order(ref).printful_order_id, '7001');
    assert.equal(calls.length, 1);
    assert.equal(calls[0].method, 'POST');
    assert.equal(eventCount(ref, 'PRINTFUL_DRAFT_RECORDED'), 1);
  });

  await test('uncertain POST plus failed lookup holds order for reconciliation', async () => {
    const ref = newOrder();
    mockFetch(
      { status: 500, body: { error: { message: 'Mock server error' } } },
      { status: 404, body: { error: { message: 'Not found' } } }
    );
    await assert.rejects(createPrintfulDraft(ref));
    assert.equal(order(ref).status, 'fulfilment_pending');
    assert.equal(order(ref).payment_status, 'paid');
    assert.equal(order(ref).printful_order_id, null);
    assert.equal(recovery(ref).state, 'RECONCILIATION_REQUIRED');
    assert.equal(eventCount(ref, 'PRINTFUL_SUBMISSION_UNCERTAIN'), 1);
    assert.deepEqual(calls.map(x => x.method), ['POST', 'GET']);
  });

  await test('failed POST recovers an existing matching draft by lookup', async () => {
    const ref = newOrder();
    mockFetch(
      { status: 500, body: { error: { message: 'Mock timeout' } } },
      response(7003, ref)
    );
    const result = await createPrintfulDraft(ref);
    assert.equal(result.printful_order_id, '7003');
    assert.equal(order(ref).status, 'fulfilment_draft');
    assert.equal(order(ref).printful_order_id, '7003');
    assert.equal(eventCount(ref, 'PRINTFUL_DRAFT_RECORDED'), 1);
    assert.deepEqual(calls.map(x => x.method), ['POST', 'GET']);
  });

  await test('reconciliation uses lookup only and resolves matching draft', async () => {
    const ref = newOrder('fulfilment_pending');
    db.prepare(`
      INSERT INTO fulfilment_recovery (order_ref, state, last_error)
      VALUES (?, 'RECONCILIATION_REQUIRED', 'Mock uncertainty')
    `).run(ref);
    mockFetch(response(7004, ref));
    const result = await reconcilePrintfulDraft(ref);
    assert.equal(result.reconciled, true);
    assert.equal(result.lookup_only, true);
    assert.equal(order(ref).status, 'fulfilment_draft');
    assert.equal(order(ref).printful_order_id, '7004');
    assert.equal(recovery(ref).state, 'RESOLVED');
    assert.equal(eventCount(ref, 'PRINTFUL_DRAFT_RECONCILED'), 1);
    assert.deepEqual(calls.map(x => x.method), ['GET']);
  });

  await test('reconciliation rejects a different external ID', async () => {
    const ref = newOrder('fulfilment_pending');
    db.prepare(`
      INSERT INTO fulfilment_recovery (order_ref, state)
      VALUES (?, 'RECONCILIATION_REQUIRED')
    `).run(ref);
    mockFetch(response(7005, 'not-' + ref));
    await assert.rejects(reconcilePrintfulDraft(ref));
    assert.equal(order(ref).status, 'fulfilment_pending');
    assert.equal(order(ref).printful_order_id, null);
    assert.equal(recovery(ref).state, 'RECONCILIATION_REQUIRED');
    assert.deepEqual(calls.map(x => x.method), ['GET']);
  });

  await test('already-created draft is returned without another API request', async () => {
    const ref = newOrder('fulfilment_draft', '7006');
    mockFetch();
    const result = await createPrintfulDraft(ref);
    assert.equal(result.already_created, true);
    assert.equal(result.printful_order_id, '7006');
    assert.equal(calls.length, 0);
  });


  await test('malformed recipient data fails before POST and releases order claim', async () => {
    const ref = newOrder();
    db.prepare("UPDATE orders SET recipient_json = ? WHERE order_ref = ?")
      .run('{invalid-json', ref);
    mockFetch();
    await assert.rejects(createPrintfulDraft(ref));
    assert.equal(order(ref).status, 'paid');
    assert.equal(order(ref).printful_order_id, null);
    assert.equal(recovery(ref), undefined);
    assert.equal(calls.length, 0);
  });

  await test('unexpected fulfilment cost is flagged but draft remains recorded', async () => {
    const ref = newOrder();
    const costly = response(7007, ref);
    costly.body.result.costs.total = '12.00';
    mockFetch(costly);
    const result = await createPrintfulDraft(ref);
    assert.equal(result.cost_ok, false);
    assert.equal(result.expected_total, 10);
    assert.equal(result.printful_total, 12);
    assert.equal(order(ref).status, 'fulfilment_draft');
    assert.equal(order(ref).printful_order_id, '7007');
    assert.equal(eventCount(ref, 'PRINTFUL_DRAFT_RECORDED'), 1);
    assert.equal(calls.length, 1);
  });

  await test('database write failure records recovery ID and reconciles by GET only', async () => {
    const ref = newOrder();
    db.exec(`
      CREATE TRIGGER mock_block_printful_id
      BEFORE UPDATE OF printful_order_id ON orders
      WHEN NEW.printful_order_id = '7008'
      BEGIN
        SELECT RAISE(ABORT, 'Mock database write failure');
      END;
    `);
    mockFetch(response(7008, ref));
    await assert.rejects(createPrintfulDraft(ref), /Mock database write failure/);
    assert.equal(order(ref).status, 'fulfilment_pending');
    assert.equal(order(ref).printful_order_id, null);
    assert.equal(recovery(ref).state, 'RECONCILIATION_REQUIRED');
    assert.equal(recovery(ref).printful_order_id, '7008');
    assert.deepEqual(calls.map(x => x.method), ['POST']);

    db.exec('DROP TRIGGER mock_block_printful_id');
    mockFetch(response(7008, ref));
    const result = await reconcilePrintfulDraft(ref);
    assert.equal(result.reconciled, true);
    assert.equal(order(ref).status, 'fulfilment_draft');
    assert.equal(order(ref).printful_order_id, '7008');
    assert.equal(recovery(ref).state, 'RESOLVED');
    assert.deepEqual(calls.map(x => x.method), ['GET']);
  });

  console.log(`\\n${passed}/9 mocked fulfilment tests passed.`);


})().catch(error => {
  console.error('\nTEST FAILURE:', error.stack || error);
  process.exitCode = 1;
}).finally(() => {
  db.close();
});
