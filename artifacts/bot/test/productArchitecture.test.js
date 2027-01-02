const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');
const core = require('../../../lib/product-core');
const Product = require('../src/models/Product');

// In-memory stand-in for the few collection methods the services use.
function repo(seed = []) {
  const rows = [...seed];
  const match = (r, q) => Object.entries(q).every(([k, v]) => String(r[k]) === String(v));
  let n = rows.length;
  return {
    rows,
    findOne: async (q) => rows.find((r) => match(r, q)) || null,
    insertOne: async (d) => { const _id = String(++n).padStart(24, '0'); rows.push({ ...d, _id }); return { insertedId: _id }; },
    updateOne: async (q, u) => { const r = rows.find((x) => match(x, q)); if (r) Object.assign(r, u.$set); return { matchedCount: r ? 1 : 0 }; },
  };
}
const PID = 'a'.repeat(24);
const base = { code: 'acme', name: 'Acme', supplierType: 'API', status: 'ACTIVE', supportedCurrencies: ['USD'] };
const setup = async () => {
  const r = { products: repo([{ _id: PID }]), suppliers: repo(), mappings: repo() };
  const s = await core.createSupplier(r.suppliers, base);
  const body = { productId: PID, supplierId: s.supplierId, externalProductId: 'X1', supplierProductName: 'X', supplierCost: '1.25', supplierCurrency: 'USD' };
  return { r, s, body };
};
const id = (v) => v;

test('product source: legacy default, valid values, invalid value', () => {
  const valid = { name: 'n', category: 'c', region: 'r', baseCurrency: 'MMK', baseCost: 1, finalPrice: 2 };
  assert.equal(core.resolveProductSource({}), 'OWN');
  assert.equal(new Product(valid).productSource, 'OWN');
  for (const s of ['OWN', 'API', 'MANUAL_SUPPLIER']) assert.equal(new Product({ ...valid, productSource: s }).validateSync(), undefined);
  assert.ok(new Product({ ...valid, productSource: 'BAD' }).validateSync().errors.productSource);
  assert.equal(new Product(valid).validateSync(), undefined);
});

test('supplier: create, update, disable, duplicate, secrets', async () => {
  const { r, s } = await setup();
  await assert.rejects(core.createSupplier(r.suppliers, base), { status: 409 });
  assert.equal((await core.updateSupplier(r.suppliers, s.supplierId, { status: 'DISABLED' })).status, 'DISABLED');
  await assert.rejects(core.createSupplier(r.suppliers, { ...base, code: 'b', apiKey: 'x' }), { status: 400 });
  await assert.rejects(core.createSupplier(r.suppliers, { ...base, code: 'b', apiBaseUrl: 'https://u:p@x.test' }), { status: 400 });
  const view = core.supplierView({ ...base, _id: 1, apiKey: 'leak', credentialRef: 'SUPPLIER_ACME' });
  assert.ok(!JSON.stringify(view).includes('leak') && !JSON.stringify(view).includes('SUPPLIER_ACME'));
});

test('mapping: create, duplicate, multiple suppliers, invalid id, disabled', async () => {
  const { r, s, body } = await setup();
  await core.createMapping(r, body, id);
  await assert.rejects(core.createMapping(r, body, id), { status: 409 });
  await assert.rejects(core.createMapping(r, { ...body, externalProductId: '' }, id), { status: 400 });
  const other = await core.createSupplier(r.suppliers, { ...base, code: 'other' });
  await core.createMapping(r, { ...body, supplierId: other.supplierId }, id); // same external id, other supplier
  assert.equal(r.mappings.rows.length, 2);
  await core.updateSupplier(r.suppliers, s.supplierId, { status: 'DISABLED' });
  await assert.rejects(core.createMapping(r, { ...body, externalProductId: 'X2' }, id), { status: 409 });
});

test('pricing: all modes, precision, currency', () => {
  assert.equal(core.calculatePrice({ mode: 'FIXED', fixedPrice: '5000' }), 5000);
  assert.equal(core.calculatePrice({ mode: 'PERCENTAGE_MARKUP', percent: '10' }, { cost: '1000' }), 1100);
  assert.equal(core.calculatePrice({ mode: 'FIXED_MARKUP', amount: '250' }, { cost: '1000' }), 1250);
  assert.equal(core.calculatePrice({ mode: 'COST_PLUS', percent: '10', amount: '50' }, { cost: '1000' }), 1150);
  assert.equal(core.calculatePrice({ mode: 'FIXED_MARKUP', amount: '0.2' }, { cost: '0.1' }), 1);
  assert.equal(core.calculatePrice({ mode: 'PERCENTAGE_MARKUP', percent: '0' }, { cost: '1.1', currency: 'USD', rateToMMK: 100 }), 110);
  assert.throws(() => core.calculatePrice({ mode: 'FIXED_MARKUP', amount: '1' }, { cost: '1', currency: 'USD' }), { status: 409 });
});

test('availability keeps internal stock and supplier availability separate', () => {
  const p = { productSource: 'API', isActive: true, status: 'active', stockCount: -1 };
  const m = [{ supplierId: 1, status: 'ACTIVE', availability: 'AVAILABLE' }];
  const s = new Map([['1', { status: 'ACTIVE', supplierType: 'API' }]]);
  assert.deepEqual(core.resolveAvailability(p, m, s), { productSource: 'API', state: 'AVAILABLE', internalStock: null, supplierAvailability: 'AVAILABLE' });
  s.get('1').status = 'DISABLED';
  assert.equal(core.resolveAvailability(p, m, s).state, 'OUT_OF_STOCK');
});

test('static: supply routes are role-gated and public product output has no source or cost', () => {
  const src = (f) => fs.readFileSync(path.join(__dirname, '..', '..', 'api-server', 'src', 'routes', f), 'utf8');
  assert.match(src('admin.ts'), /router\.use\("\/admin\/supply", telegramAuth, adminAuth,[\s\S]{0,120}isManagerRole/);
  const s = src('store.ts');
  const pub = s.slice(s.indexOf('function publicProduct'), s.indexOf('function safeId'));
  assert.ok(pub.length > 100 && !/productSource|supplier|baseCost/.test(pub));
});
