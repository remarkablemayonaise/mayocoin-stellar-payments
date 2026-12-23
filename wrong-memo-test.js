const fs = require('node:fs');
const http = require('node:http');
const net = require('node:net');
const { spawn } = require('node:child_process');
const { DatabaseSync } = require('node:sqlite');
const {
  Account, Asset, Keypair, Memo, Networks, Operation, TransactionBuilder
} = require('@stellar/stellar-sdk');

const sourcePath = '/tmp/shop-test.db';
const dbPath = '/tmp/mayocoin-test-wrong-memo.db';
const envPath = '.env.shop-test';

const sleep = ms => new Promise(r => setTimeout(r, ms));

async function freePort() {
  const s = net.createServer();
  await new Promise((resolve, reject) =>
    s.listen(0, '127.0.0.1', err => err ? reject(err) : resolve()));
  const port = s.address().port;
  await new Promise(r => s.close(r));
  return port;
}

function readEnv(path) {
  const env = {};
  for (const line of fs.readFileSync(path, 'utf8').split(/\r?\n/)) {
    const m = line.match(/^\s*([A-Za-z_][A-Za-z0-9_]*)=(.*)$/);
    if (m) env[m[1]] = m[2].replace(/^(['"])(.*)\1$/, '$2');
  }
  return env;
}

async function main() {
  if (!fs.existsSync(sourcePath)) throw Error('Migration-test database not found');
  if (!fs.existsSync(envPath)) throw Error('Preflight environment file not found');

  // Take a consistent SQLite snapshot; leave the source database untouched.
  for (const suffix of ['', '-wal', '-shm']) {
    try { fs.unlinkSync(dbPath + suffix); } catch {}
  }
  const source = new DatabaseSync(sourcePath);
  source.exec(`VACUUM INTO '${dbPath}'`);
  source.close();

  const db = new DatabaseSync(dbPath);
  const columns = db.prepare('PRAGMA table_info(orders)').all();
  const names = new Set(columns.map(c => c.name));
  for (const required of [
    'order_ref', 'status', 'currency', 'total', 'created_at',
    'updated_at', 'payment_status', 'payment_asset',
    'payment_amount', 'payment_memo', 'expires_at', 'expected_tx_hash'
  ]) {
    if (!names.has(required)) throw Error(`Missing required orders column: ${required}`);
  }

  const env = readEnv(envPath);
  if (!env.STELLAR_RECEIVING_ADDRESS || !env.STELLAR_USDC_ISSUER) {
    throw Error('Receiving address or USDC issuer missing from preflight environment');
  }

  const receivingAddress = env.STELLAR_RECEIVING_ADDRESS;
  const issuer = env.STELLAR_USDC_ISSUER;
  const now = Date.now();
  const iso = t => new Date(t).toISOString();
  const sqlTime = t => new Date(t).toISOString().slice(0, 19).replace('T', ' ');

  const fixtures = new Map();
  const cases = [];

  function addCase(name, change = {}) {
    const index = cases.length + 1;
    const ref = index.toString(16).padStart(32, '0');
    const hash = index.toString(16).padStart(64, 'a');
    const memo = `mockmemo${index}`;
    const setup = now - 60000;
    const expiry = change.expired ? now - 30000 : now + 3600000;
    const created = change.expired ? now - 10000 : now - 30000;

    const order = {
      order_ref: ref,
      status: 'draft',
      currency: 'GBP',
      total: 1,
      customer_email: 'verifier-test@example.invalid',
      created_at: sqlTime(setup),
      updated_at: sqlTime(setup),
      items_json: '[]',
      recipient_json: '{}',
      estimate_json: '{}',
      payment_method: 'USDC',
      payment_status: 'unpaid',
      payment_asset: 'USDC',
      payment_amount: '1.0000000',
      payment_memo: memo,
      payment_tx_hash: null,
      expires_at: iso(expiry),
      expected_tx_hash: hash
    };

    const insert = Object.keys(order).filter(k => names.has(k));
    db.prepare(
      `INSERT INTO orders (${insert.join(',')}) VALUES (${insert.map(() => '?').join(',')})`
    ).run(...insert.map(k => order[k]));

    if (change.wrongExpectedHash) {
      db.prepare('UPDATE orders SET expected_tx_hash = ? WHERE order_ref = ?')
        .run('f'.repeat(64), ref);
    }

    const tx = {
      hash,
      successful: true,
      memo_type: 'text',
      memo: change.wrongMemo ? 'incorrect-memo' : memo,
      created_at: iso(created)
    };

    const operation = {
      type: 'payment',
      to: change.wrongDestination ? 'G'.repeat(56) : receivingAddress,
      asset_type: 'credit_alphanum4',
      asset_code: 'USDC',
      asset_issuer: change.wrongIssuer ? 'G'.repeat(56) : issuer,
      amount: change.wrongAmount ? '0.9900000' : '1.0000000',
      transaction_hash: hash
    };

    const operations = change.duplicate ? [operation, { ...operation }] : [operation];
    fixtures.set(hash, change.notFound ? null : {
      tx, operations,
      transactionUnavailable: !!change.transactionUnavailable,
      operationsUnavailable: !!change.operationsUnavailable
    });
    cases.push({ name, ref, hash, expected: change.expected || 200 });
  }

  addCase('valid payment');
  addCase('wrong memo', { wrongMemo: true, expected: 422 });
  addCase('wrong destination', { wrongDestination: true, expected: 422 });
  addCase('wrong amount', { wrongAmount: true, expected: 422 });
  addCase('wrong USDC issuer', { wrongIssuer: true, expected: 422 });
  addCase('duplicate matching operations', { duplicate: true, expected: 422 });
  addCase('payment after expiry', { expired: true, expected: 422 });
  addCase('Horizon transaction not found', { notFound: true, expected: 422 });
  addCase('Horizon transaction lookup unavailable', { transactionUnavailable: true, expected: 502 });
  addCase('Horizon operations lookup unavailable', { operationsUnavailable: true, expected: 502 });
  addCase('wrong registered hash', { wrongExpectedHash: true, expected: 422 });

  // Separate orders for testing the signed-XDR registration boundary.
  const registrationCases = [];

  function addRegistrationCase(name, options = {}) {
    const index = registrationCases.length + 1;
    const ref = 'b'.repeat(30) + index.toString(16).padStart(2, '0');
    const memo = `registermemo${index}`;
    const order = {
      order_ref: ref,
      status: 'draft',
      currency: 'GBP',
      total: 1,
      customer_email: 'registration-test@example.invalid',
      created_at: sqlTime(now - 30000),
      updated_at: sqlTime(now - 30000),
      items_json: '[]',
      recipient_json: '{}',
      estimate_json: '{}',
      payment_method: 'USDC',
      payment_status: 'unpaid',
      payment_asset: 'USDC',
      payment_amount: '1.0000000',
      payment_memo: memo,
      payment_tx_hash: null,
      expires_at: iso(now + 3600000),
      expected_tx_hash: null
    };

    const insert = Object.keys(order).filter(k => names.has(k));
    db.prepare(
      `INSERT INTO orders (${insert.join(',')}) VALUES (${insert.map(() => '?').join(',')})`
    ).run(...insert.map(k => order[k]));

    const sourceKey = Keypair.random();
    const destination = options.wrongDestination
      ? Keypair.random().publicKey()
      : receivingAddress;
    const paymentAsset = new Asset(
      'USDC',
      options.wrongIssuer ? Keypair.random().publicKey() : issuer
    );
    const amount = options.wrongAmount ? '0.9900000' : '1.0000000';

    const operation = options.path
      ? Operation.pathPaymentStrictReceive({
          sendAsset: Asset.native(),
          sendMax: '2',
          destination,
          destAsset: paymentAsset,
          destAmount: amount,
          path: []
        })
      : Operation.payment({
          destination,
          asset: paymentAsset,
          amount
        });

    const passphrase = options.testnet ? Networks.TESTNET : Networks.PUBLIC;
    let builder = new TransactionBuilder(
      new Account(sourceKey.publicKey(), '0'),
      { fee: '100', networkPassphrase: passphrase }
    ).addOperation(operation);

    if (options.multipleOperations) builder = builder.addOperation(operation);

    const timedBuilder = builder.addMemo(
      Memo.text(options.wrongMemo ? 'wrong-registration-memo' : memo)
    );

    const nowSeconds = Math.floor(Date.now() / 1000);
    if (options.expired) {
      timedBuilder.setTimebounds(0, nowSeconds - 60);
    } else if (options.futureStart) {
      timedBuilder.setTimebounds(nowSeconds + 300, nowSeconds + 600);
    } else if (options.noExpiry) {
      timedBuilder.setTimebounds(0, 0);
    } else {
      timedBuilder.setTimeout(300);
    }

    const tx = timedBuilder.build();

    if (!options.unsigned) tx.sign(sourceKey);

    if (options.tamperedSignature) {
      tx.signatures[0].signature.value[0] ^= 1;
    }

    const actualHash = Buffer.from(tx.hash()).toString('hex');
    registrationCases.push({
      name,
      ref,
      xdr: tx.toXDR(),
      hash: options.wrongHash ? 'f'.repeat(64) : actualHash,
      expected: options.expected || 200
    });
  }

  addRegistrationCase('valid direct USDC registration');
  addRegistrationCase('valid path-payment USDC registration', { path: true });
  addRegistrationCase('wrong destination rejected', { wrongDestination: true, expected: 422 });
  addRegistrationCase('wrong USDC issuer rejected', { wrongIssuer: true, expected: 422 });
  addRegistrationCase('wrong amount rejected', { wrongAmount: true, expected: 422 });
  addRegistrationCase('wrong memo rejected', { wrongMemo: true, expected: 422 });
  addRegistrationCase('Testnet transaction rejected by Mainnet candidate', { testnet: true, expected: 422 });
  addRegistrationCase('unsigned transaction rejected', { unsigned: true, expected: 422 });
  addRegistrationCase('tampered signature rejected', { tamperedSignature: true, expected: 422 });
  addRegistrationCase('multiple operations rejected', { multipleOperations: true, expected: 422 });
  addRegistrationCase('mismatched supplied hash rejected', { wrongHash: true, expected: 422 });
  addRegistrationCase('expired transaction rejected', { expired: true, expected: 422 });
  addRegistrationCase('future-start transaction rejected', { futureStart: true, expected: 422 });
  addRegistrationCase('transaction without expiry rejected', { noExpiry: true, expected: 422 });

  registrationCases.length = 0;
  db.close();

  const mock = http.createServer((req, res) => {
    const match = req.url.match(/^\/transactions\/([a-f0-9]{64})(\/operations)?/);
    if (!match) {
      res.writeHead(404).end();
      return;
    }
    const fixture = fixtures.get(match[1]);
    if (!fixture) {
      res.writeHead(404).end(JSON.stringify({ detail: 'Not found' }));
      return;
    }
    if ((fixture.transactionUnavailable && !match[2]) ||
        (fixture.operationsUnavailable && match[2])) {
      res.writeHead(503).end(JSON.stringify({ detail: 'Service Unavailable' }));
      return;
    }
    res.setHeader('Content-Type', 'application/json');
    if (match[2]) {
      res.writeHead(200).end(JSON.stringify({
        _embedded: { records: fixture.operations }
      }));
    } else {
      res.writeHead(200).end(JSON.stringify(fixture.tx));
    }
  });

  await new Promise((resolve, reject) =>
    mock.listen(0, '127.0.0.1', err => err ? reject(err) : resolve()));
  const mockUrl = `http://127.0.0.1:${mock.address().port}`;

  const port = await freePort();
  const childEnv = {
    NODE_PATH: '/opt/mayocoin-shop/node_modules',
    ...process.env,
    ...env,
    PORT: String(port),
    DB_PATH: dbPath,
    HORIZON_URL: mockUrl,
    PAYMENTS_ENABLED: 'false',
    PRINTFUL_API_TOKEN: '',
    SMTP_HOST: '',
    SMTP_USER: '',
    SMTP_PASS: '',
    SMTP_FROM: '',
    SMTP_TO: ''
  };

  const child = spawn(process.execPath,
    ['--experimental-sqlite', 'server.js'],
    { cwd: process.cwd(), env: childEnv, stdio: ['ignore', 'pipe', 'pipe'] });

  child.stdout.on('data', b => process.stdout.write('[candidate] ' + b));
  child.stderr.on('data', b => process.stderr.write('[candidate] ' + b));

  async function waitForServer() {
    for (let i = 0; i < 60; i++) {
      if (child.exitCode !== null) throw Error('Candidate server exited during startup');
      try {
        const r = await fetch(`http://127.0.0.1:${port}/api/health`);
        if (r.ok) return;
      } catch {}
      await sleep(500);
    }
    throw Error('Candidate server did not become healthy');
  }

  let failures = 0;
  try {
    await waitForServer();
    console.log(`Candidate healthy on temporary port ${port}`);
    console.log('Mock Horizon:', mockUrl);
    console.log('');

    async function register(test) {
      const r = await fetch(
        `http://127.0.0.1:${port}/api/orders/${test.ref}/expected-hash`,
        {
          method: 'POST',
          headers: { 'Content-Type': 'application/json' },
          body: JSON.stringify({ tx_hash: test.hash, signed_xdr: test.xdr })
        }
      );
      return { status: r.status, body: await r.json() };
    }

    console.log('SIGNED-XDR REGISTRATION TESTS');
    for (const test of registrationCases) {
      const result = await register(test);
      const check = new DatabaseSync(dbPath);
      const saved = check.prepare(
        'SELECT expected_tx_hash FROM orders WHERE order_ref = ?'
      ).get(test.ref);
      check.close();

      let pass = result.status === test.expected;
      if (test.expected === 200) {
        pass = pass && saved.expected_tx_hash === test.hash;
      } else {
        pass = pass && saved.expected_tx_hash === null;
      }

      if (test.name === 'valid direct USDC registration' && pass) {
        const repeated = await register(test);
        pass = repeated.status === 200 && repeated.body.unchanged === true;
      }

      console.log(`${pass ? 'PASS' : 'FAIL'} ${test.name}: HTTP ${result.status}`);
      if (!pass) {
        failures++;
        console.log('  Response:', JSON.stringify(result.body));
        console.log('  Stored hash:', saved.expected_tx_hash);
      }
    }

    console.log('');
    console.log('HORIZON PAYMENT VERIFICATION TESTS');

    async function verify(ref, hash) {
      const r = await fetch(`http://127.0.0.1:${port}/api/orders/${ref}/verify`, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ tx_hash: hash })
      });
      return { status: r.status, body: await r.json() };
    }

    for (const test of cases) {
      const result = await verify(test.ref, test.hash);
      const expectedStatus = test.expected;
      let pass = result.status === expectedStatus;

      if (test.name === 'valid payment') {
        pass = pass && result.body.verified === true && result.body.status === 'paid';
      }

      const check = new DatabaseSync(dbPath);
      const saved = check.prepare(
        'SELECT payment_status, status FROM orders WHERE order_ref = ?'
      ).get(test.ref);
      let recovery = null;
      if (test.name.includes('lookup unavailable')) {
        recovery = check.prepare(
          'SELECT state, submission_status, horizon_status FROM payment_recovery WHERE order_ref = ?'
        ).get(test.ref);
      }
      check.close();

      if (test.name === 'valid payment') {
        pass = pass && saved.payment_status === 'paid' && saved.status === 'paid';
        const repeated = await verify(test.ref, test.hash);
        pass = pass && repeated.status === 200 && repeated.body.idempotent === true;
      } else {
        pass = pass && saved.payment_status === 'unpaid';
      }

      if (test.name.includes('lookup unavailable')) {
        pass = pass && result.body.recovery_state === 'RECONCILIATION_REQUIRED' &&
          result.body.retry_allowed === false &&
          recovery?.state === 'RECONCILIATION_REQUIRED' &&
          recovery?.submission_status === 'LOOKUP_PENDING' &&
          recovery?.horizon_status === 'unavailable';
      }

      console.log(`${pass ? 'PASS' : 'FAIL'} ${test.name}: HTTP ${result.status}; order ${saved.payment_status}`);
      if (!pass) {
        failures++;
        console.log('  Response:', JSON.stringify(result.body));
      }
    }

    const malformed = await fetch(`http://127.0.0.1:${port}/api/orders/${cases[0].ref}/verify`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ tx_hash: 'not-a-hash' })
    });
    console.log(`${malformed.status === 400 ? 'PASS' : 'FAIL'} malformed hash: HTTP ${malformed.status}`);
    if (malformed.status !== 400) failures++;

    const unknown = await fetch(`http://127.0.0.1:${port}/api/orders/${'e'.repeat(32)}/verify`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ tx_hash: 'a'.repeat(64) })
    });
    console.log(`${unknown.status === 404 ? 'PASS' : 'FAIL'} unknown order: HTTP ${unknown.status}`);
    if (unknown.status !== 404) failures++;

    console.log('');
    console.log(failures ? `VERIFIER TESTS FAILED: ${failures}` : 'ALL VERIFIER TESTS PASSED');
    if (failures) process.exitCode = 1;
  } finally {
    child.kill('SIGTERM');
    await new Promise(resolve => {
      if (child.exitCode !== null) return resolve();
      child.once('exit', resolve);
      setTimeout(() => { child.kill('SIGKILL'); resolve(); }, 5000).unref();
    });
    await new Promise(resolve => mock.close(resolve));
  }
}

main().catch(error => {
  console.error('TEST HARNESS ERROR:', error.message);
  process.exitCode = 1;
});
