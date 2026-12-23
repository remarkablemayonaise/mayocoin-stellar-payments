const assert = require('node:assert/strict');

process.env.DB_PATH = '/tmp/mayocoin-catalogue-failure-test.db';
process.env.PAYMENTS_ENABLED = 'false';
process.env.STELLAR_NETWORK = 'PUBLIC';
process.env.HORIZON_URL = 'https://horizon.stellar.org';

for (const key of ['SMTP_HOST','SMTP_USER','SMTP_PASS','SMTP_FROM','SMTP_TO']) {
  delete process.env[key];
}

const { db, getCountries, getProducts } =
  require('./server.mainnet.fulfilment-test.js');

let mode = '';
let calls = [];

global.fetch = async url => {
  const value = String(url);
  calls.push(value);

  if (value.endsWith('/countries')) {
    if (mode === 'country-failure') {
      return new Response('Service unavailable', { status: 503 });
    }
    return new Response(JSON.stringify({
      result: [{ code: 'GB', name: 'United Kingdom', states: [] }]
    }), { status: 200 });
  }

  const match = value.match(/\/store\/products\/(\d+)$/);
  if (match) {
    const id = match[1];

    if (mode === 'product-malformed') {
      return new Response(JSON.stringify({ result: {} }), { status: 200 });
    }

    if (mode === 'product-partial-failure' && id === '509629902') {
      return new Response('Service unavailable', { status: 503 });
    }

    return new Response(JSON.stringify({
      result: {
        sync_product: {
          id: Number(id),
          name: 'Mock product',
          thumbnail_url: 'https://example.invalid/mock.png'
        },
        sync_variants: []
      }
    }), { status: 200 });
  }

  throw new Error('Unexpected request: ' + value);
};

(async () => {
  delete process.env.PRINTFUL_API_TOKEN;
  await assert.rejects(() => getCountries());
  assert.equal(calls.length, 0);
  console.log('PASS 1: missing credentials fail without making a request');

  process.env.PRINTFUL_API_TOKEN = 'mock-test-token';
  mode = 'country-failure';
  await assert.rejects(() => getCountries());
  console.log('PASS 2: failed country request is rejected');

  mode = 'success';
  const countries = await getCountries();
  assert.equal(countries.length, 1);
  console.log('PASS 3: country catalogue recovers after a failed request');

  mode = 'product-malformed';
  await assert.rejects(() => getProducts());
  console.log('PASS 4: malformed product response is rejected');

  mode = 'product-partial-failure';
  await assert.rejects(() => getProducts());
  console.log('PASS 5: partial product-fetch failure is rejected');

  mode = 'success';
  const products = await getProducts();
  assert.equal(products.length, 2);
  console.log('PASS 6: product catalogue recovers after failed requests');

  console.log('\n6/6 catalogue failure-path tests passed.');
})().catch(error => {
  console.error('TEST FAILURE:', error.stack || error);
  process.exitCode = 1;
}).finally(() => {
  db.close();
});
