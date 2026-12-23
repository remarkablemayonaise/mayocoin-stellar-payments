const assert = require('node:assert/strict');

process.env.DB_PATH = '/tmp/mayocoin-catalogue-test.db';
process.env.PRINTFUL_API_TOKEN = 'mock-test-token';
process.env.PAYMENTS_ENABLED = 'false';
process.env.STELLAR_NETWORK = 'PUBLIC';
process.env.HORIZON_URL = 'https://horizon.stellar.org';

for (const key of ['SMTP_HOST','SMTP_USER','SMTP_PASS','SMTP_FROM','SMTP_TO']) {
  delete process.env[key];
}

const { db, getCountries, getProducts } =
  require('./server.mainnet.fulfilment-test.js');

let calls = [];
global.fetch = async (url, options = {}) => {
  calls.push({ url: String(url), method: options.method || 'GET' });

  if (String(url).endsWith('/countries')) {
    return new Response(JSON.stringify({
      result: [
        { code: 'GB', name: 'United Kingdom', states: [{ code: 'ENG', name: 'England' }, null] },
        { code: 'US', name: 'United States', states: [] },
        { code: 123, name: 'Invalid country' }
      ]
    }), { status: 200 });
  }

  const match = String(url).match(/\/store\/products\/(\d+)$/);
  if (match) {
    const id = match[1];
    return new Response(JSON.stringify({
      result: {
        sync_product: {
          id: Number(id),
          name: id === '509630475' ? 'Dark T-Shirt' : 'Light T-Shirt',
          thumbnail_url: 'https://example.invalid/mock.png'
        },
        sync_variants: [{
          id: Number(id) + 1,
          name: 'Red / S',
          retail_price: '19.99',
          currency: 'GBP',
          availability_status: 'active'
        }]
      }
    }), { status: 200 });
  }

  throw new Error('Unexpected mock request: ' + url);
};

(async () => {
  const countries = await getCountries();
  assert.equal(countries.length, 2);
  assert.equal(countries[0].code, 'GB');
  assert.deepEqual(countries[0].states, [{ code: 'ENG', name: 'England' }]);
  assert.equal(calls.length, 1);
  console.log('PASS 1: country data is filtered and transformed');

  const cachedCountries = await getCountries();
  assert.deepEqual(cachedCountries, countries);
  assert.equal(calls.length, 1);
  console.log('PASS 2: country cache avoids another request');

  const products = await getProducts();
  assert.deepEqual(products.map(p => String(p.id)), ['509630475', '509629902']);
  assert.equal(products.length, 2);
  assert.equal(products[0].variants[0].name, 'Red / S');
  assert.equal(products[0].variants[0].retail_price, '19.99');
  assert.equal(products[0].variants[0].availability_status, 'active');
  assert.equal(calls.length, 3);
  console.log('PASS 3: both products and variant fields are transformed');

  const cachedProducts = await getProducts();
  assert.deepEqual(cachedProducts, products);
  assert.equal(calls.length, 3);
  console.log('PASS 4: product cache avoids duplicate requests');

  console.log('\n4/4 catalogue mock tests passed.');
})().catch(error => {
  console.error('TEST FAILURE:', error.stack || error);
  process.exitCode = 1;
}).finally(() => {
  db.close();
});
