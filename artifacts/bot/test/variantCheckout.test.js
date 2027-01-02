const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');
const core = require('../../../lib/product-core');

const product = () => ({
  _id: 'a'.repeat(24),
  name: 'MLBB Diamonds',
  finalPrice: 5000,
  stockCount: 0, // parent out of stock must not block a stocked variant
  status: 'active',
  isActive: true,
  variants: [
    { variantId: 'v86', name: '86 Diamonds', price: 5200, originalPrice: 6000, costPrice: 424242, stockCount: 3, status: 'active', supplierMappingId: 'b'.repeat(24) },
    { variantId: 'v172', name: '172 Diamonds', price: 9900, costPrice: 313131, stockCount: -1, status: 'active', supplierMappingId: 'c'.repeat(24) },
    { variantId: 'vOut', name: 'Out', price: 100, stockCount: 0, status: 'active' },
    { variantId: 'vSoon', name: 'Soon', price: 100, stockCount: 5, status: 'coming_soon' },
    { variantId: 'vHidden', name: 'Hidden', price: 100, stockCount: 5, status: 'hidden' },
    { variantId: 'vOff', name: 'Off', price: 100, stockCount: 5, status: 'out_of_stock' },
  ],
});

test('no variant selected keeps the legacy main-product flow', () => {
  assert.equal(core.resolveOrderVariant(product(), null, 1), null);
  assert.equal(core.resolveOrderVariant(product(), undefined, 1), null);
  assert.equal(core.resolveOrderVariant(product(), '', 1), null);
});

test('variant resolves its own price/stock and never leaks supplier fields', () => {
  const v = core.resolveOrderVariant(product(), 'v86', 2);
  assert.deepEqual(v, { variantId: 'v86', name: '86 Diamonds', price: 5200, originalPrice: 6000, stockCount: 3 });
  const json = JSON.stringify(v);
  assert.ok(!json.includes('424242') && !json.includes('costPrice') && !json.includes('supplierMappingId'));
});

test('invalid, missing, hidden, coming-soon and out-of-stock variants are rejected', () => {
  for (const [id, code] of [
    ['../etc', 'VARIANT_INVALID'],
    [123, 'VARIANT_INVALID'],
    ['nope', 'VARIANT_UNAVAILABLE'],
    ['vHidden', 'VARIANT_UNAVAILABLE'],
    ['vSoon', 'VARIANT_COMING_SOON'],
    ['vOut', 'VARIANT_OUT_OF_STOCK'],
    ['vOff', 'VARIANT_OUT_OF_STOCK'],
  ]) {
    assert.throws(
      () => core.resolveOrderVariant(product(), id, 1),
      (e) => e.code === code && e.status >= 400,
      id,
    );
  }
});

test('quantity beyond finite variant stock is rejected; unlimited is not', () => {
  assert.throws(() => core.resolveOrderVariant(product(), 'v86', 4), (e) => e.code === 'VARIANT_INSUFFICIENT_STOCK');
  assert.equal(core.resolveOrderVariant(product(), 'v172', 10).price, 9900);
});

test('reservation units: finite variant holds qty, unlimited/giveaway hold none', () => {
  const finite = core.resolveOrderVariant(product(), 'v86', 2);
  const unlimited = core.resolveOrderVariant(product(), 'v172', 2);
  assert.equal(core.variantReservationUnits(finite, 2, false), 2);
  assert.equal(core.variantReservationUnits(finite, 2, true), 0);
  assert.equal(core.variantReservationUnits(unlimited, 2, false), 0);
  assert.equal(core.variantReservationUnits(null, 2, false), 0);
});

test('stock decrement is atomic-shaped: active variant, enough stock, finite-only pipeline', () => {
  const { filter, update } = core.buildVariantStockDecrement('PID', 'v86', 2);
  assert.equal(filter._id, 'PID');
  assert.equal(filter.isActive, true);
  assert.deepEqual(filter.status, { $nin: ['hidden', 'coming_soon', 'out_of_stock'] });
  assert.deepEqual(filter.variants.$elemMatch, {
    variantId: 'v86',
    // Phase 6: missing variant status = active, so gate is $nin, not ='active'.
    status: { $nin: ['hidden', 'coming_soon', 'out_of_stock'] },
    $or: [{ stockCount: -1 }, { stockCount: { $gte: 2 } }],
  });
  const json = JSON.stringify(update);
  assert.ok(json.includes('"stockCount":{"$add":["$$v.stockCount",-2]}'));
  assert.ok(json.includes('"$ne":["$$v.stockCount",-1]'), 'unlimited stock stays unlimited');
});

test('stock restore has no status gate and adds units back to finite stock only', () => {
  const { filter, update } = core.buildVariantStockRestore('PID', 'v86', 2);
  assert.deepEqual(filter, { _id: 'PID', variants: { $elemMatch: { variantId: 'v86' } } });
  assert.ok(JSON.stringify(update).includes('"stockCount":{"$add":["$$v.stockCount",2]}'));
});

// Source-level wiring guards: the money paths must actually use the shared
// rules (a pure-logic test alone would pass even if checkout ignored them).
const read = (rel) => fs.readFileSync(path.join(__dirname, '..', '..', '..', rel), 'utf8');

test('bot OrderService charges variant price, reserves variant stock, restores on cancel', () => {
  const src = read('artifacts/bot/src/services/OrderService.js');
  assert.ok(src.includes('resolveOrderVariant(product, variantId, requestedQuantity)'));
  assert.ok(src.includes('effectivePrice = variant.price'));
  assert.ok(src.includes('buildVariantStockDecrement(product._id, variant.variantId, requestedQuantity)'));
  assert.ok(src.includes('variantId: variant ? variant.variantId : null'));
  assert.ok(src.includes('buildVariantStockRestore(order.productId._id, order.variantId, releasedUnits)'));
  assert.ok(src.includes('buildVariantStockRestore(order.productId, order.variantId, order.reservationUnits)'));
});

test('bot order scene only honours a variant selected for the same product', () => {
  const src = read('artifacts/bot/src/scenes/orderScene.js');
  assert.ok(src.includes('ctx.session.orderVariantProductId === product._id.toString()'));
  assert.ok(src.includes('variantId: sess.variantId || null'));
  const orders = read('artifacts/bot/src/commands/orders.js');
  assert.ok(orders.includes('ctx.session.orderVariantId = null;'), 'order_start clears stale variant');
  assert.ok(orders.includes('ctx.session.orderVariantId = order.variantId || null;'), 'reorder preserves variant');
});

test('API order route and admin cancel use the shared variant rules', () => {
  const store = read('artifacts/api-server/src/routes/store.ts');
  assert.ok(store.includes('resolveOrderVariant'), 'store route resolves variant');
  assert.ok(store.includes('buildVariantStockDecrement'), 'store route reserves variant stock');
  const admin = read('artifacts/api-server/src/routes/admin.ts');
  assert.ok(admin.includes('buildVariantStockRestore'), 'admin cancel restores variant stock');
});

test('Mini App sends variantId at checkout and no longer calls variants display-only', () => {
  const order = read('artifacts/landing/src/pages/Order.tsx');
  assert.ok(order.includes('variantId'), 'checkout sends variantId');
  assert.ok(!order.includes("variant selection at checkout isn't"), 'stale display-only note removed');
  const detail = read('artifacts/landing/src/pages/ProductDetail.tsx');
  assert.ok(!detail.includes('display-only'), 'detail page no longer display-only');
});
