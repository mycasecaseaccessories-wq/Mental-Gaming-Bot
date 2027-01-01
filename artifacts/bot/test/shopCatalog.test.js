/**
 * Phase 2 shop catalog tests: status enforcement in isInStock,
 * cat folder parsing (pagination/sort/filter), catalog view computation.
 */
const { test } = require('node:test');
const assert = require('node:assert/strict');

const registerShop = require('../src/commands/shop');
const { isInStock, effectivePrice, parseCatFolder, buildCatFolder, applyCatalogView } = registerShop.helpers;

const ID = 'a'.repeat(24);

test('registerShop export intact with helpers attached', () => {
  assert.equal(typeof registerShop, 'function');
  assert.equal(typeof registerShop.helpers.parseCatFolder, 'function');
  assert.equal(registerShop.isInStock, isInStock);
});

test('isInStock: stock counts and blocked statuses', () => {
  assert.equal(isInStock({ stockCount: -1 }), true);
  assert.equal(isInStock({ stockCount: 3 }), true);
  assert.equal(isInStock({ stockCount: 0 }), false);
  assert.equal(isInStock({}), false);
  assert.equal(isInStock({ stockCount: -1, status: 'active' }), true);
  for (const status of ['out_of_stock', 'coming_soon', 'hidden']) {
    assert.equal(isInStock({ stockCount: -1, status }), false, status);
    assert.equal(isInStock({ stockCount: 99, status }), false, status);
  }
});

test('parseCatFolder: legacy link gets defaults', () => {
  assert.deepEqual(parseCatFolder(`cat:${ID}`), { catId: ID, page: 1, sort: 'default', filter: 'all' });
});

test('parseCatFolder: full form round-trips with buildCatFolder', () => {
  const folder = buildCatFolder(ID, 3, 'price_desc', 'instock');
  assert.equal(folder, `cat:${ID}:p3:price_desc:instock`);
  assert.deepEqual(parseCatFolder(folder), { catId: ID, page: 3, sort: 'price_desc', filter: 'instock' });
});

test('parseCatFolder: invalid parts fall back safely', () => {
  assert.deepEqual(parseCatFolder(`cat:${ID}:p0:bogus:weird`), { catId: ID, page: 1, sort: 'default', filter: 'all' });
  assert.deepEqual(parseCatFolder(`cat:${ID}:px:name`), { catId: ID, page: 1, sort: 'name', filter: 'all' });
  assert.equal(parseCatFolder('shop'), null);
  assert.equal(parseCatFolder('cat:'), null);
  assert.equal(parseCatFolder(''), null);
  assert.equal(parseCatFolder(null), null);
});

const P = (name, finalPrice, extra = {}) => ({ name, finalPrice, stockCount: -1, status: 'active', ...extra });

test('applyCatalogView: default sort keeps order, OOS last', () => {
  const items = [P('oos-cheap', 100, { stockCount: 0 }), P('b', 300), P('a', 200),
    P('soon', 50, { status: 'coming_soon' })];
  const view = applyCatalogView(items);
  assert.deepEqual(view.items.map((p) => p.name), ['b', 'a', 'oos-cheap', 'soon']);
  assert.equal(view.total, 4);
  assert.equal(view.totalPages, 1);
});

test('applyCatalogView: price sorts still put OOS last', () => {
  const items = [P('oos', 10, { status: 'out_of_stock' }), P('mid', 200), P('cheap', 100), P('exp', 300)];
  assert.deepEqual(
    applyCatalogView(items, { sort: 'price_asc' }).items.map((p) => p.name),
    ['cheap', 'mid', 'exp', 'oos'],
  );
  assert.deepEqual(
    applyCatalogView(items, { sort: 'price_desc' }).items.map((p) => p.name),
    ['exp', 'mid', 'cheap', 'oos'],
  );
});

test('applyCatalogView: name sort, OOS last', () => {
  const items = [P('zeta', 1), P('alpha-oos', 1, { stockCount: 0 }), P('beta', 1)];
  assert.deepEqual(
    applyCatalogView(items, { sort: 'name' }).items.map((p) => p.name),
    ['beta', 'zeta', 'alpha-oos'],
  );
});

test('applyCatalogView: instock filter drops OOS/coming_soon/hidden', () => {
  const items = [P('ok', 1), P('oos', 1, { stockCount: 0 }), P('soon', 1, { status: 'coming_soon' }),
    P('hid', 1, { status: 'hidden' })];
  const view = applyCatalogView(items, { filter: 'instock' });
  assert.deepEqual(view.items.map((p) => p.name), ['ok']);
  assert.equal(view.total, 1);
});

test('applyCatalogView: pagination slices and clamps page', () => {
  const items = Array.from({ length: 45 }, (_, i) => P(`p${i}`, i));
  const page2 = applyCatalogView(items, { page: 2, pageSize: 20 });
  assert.equal(page2.items.length, 20);
  assert.equal(page2.items[0].name, 'p20');
  assert.equal(page2.totalPages, 3);
  const clamped = applyCatalogView(items, { page: 99, pageSize: 20 });
  assert.equal(clamped.page, 3);
  assert.equal(clamped.items.length, 5);
  assert.equal(applyCatalogView(items, { page: 0 }).page, 1);
  assert.equal(applyCatalogView([], {}).totalPages, 1);
});

test('applyCatalogView: invalid sort/filter fall back to defaults', () => {
  const view = applyCatalogView([P('a', 1)], { sort: 'bogus', filter: 'weird' });
  assert.equal(view.sort, 'default');
  assert.equal(view.filter, 'all');
});

test('effectivePrice: flash only when 0 < flash < final inside window', () => {
  const now = new Date('2027-01-02T00:00:00Z');
  const base = { finalPrice: 1000, flashSalePrice: 800,
    flashSaleStart: new Date('2027-01-01T00:00:00Z'), flashSaleEnd: new Date('2027-01-03T00:00:00Z') };
  assert.deepEqual(effectivePrice(base, now), { price: 800, isFlashSale: true });
  assert.equal(effectivePrice({ ...base, flashSalePrice: 1000 }, now).isFlashSale, false);
  assert.equal(effectivePrice({ ...base, flashSalePrice: 0 }, now).price, 1000);
  assert.equal(effectivePrice({ ...base, flashSaleEnd: new Date('2027-01-01T12:00:00Z') }, now).price, 1000);
  assert.equal(effectivePrice({ finalPrice: 500 }, now).price, 500);
});
