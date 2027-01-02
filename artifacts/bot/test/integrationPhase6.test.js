'use strict';
// Phase 6: shared integration — Admin / Bot / Mini App must agree on the
// same canonical product: ID, price, variants, availability. Isolated
// fixtures only; no DB, no network, no real orders.
const test = require('node:test');
const assert = require('node:assert/strict');
const core = require('../../../lib/product-core');
const bs = require('../src/utils/botShop');

const HEX = 'a'.repeat(24);
const product = (over = {}) => ({
  _id: HEX, name: 'MLBB Diamonds', category: 'Mobile Legends',
  productClass: 'GAME', productType: 'DirectTopup', brand: 'Moonton',
  finalPrice: 5000, originalPrice: 6500, stockCount: 0, isActive: true,
  status: 'active', sortOrder: 3, isFeatured: true,
  productSource: 'API', supplierId: 'b'.repeat(24), costPrice: 424242,
  variants: [
    { variantId: 'v86', name: '86 Diamonds', price: 5200, stockCount: 3, status: 'active', sortOrder: 1, costPrice: 313131, supplierMappingId: 'c'.repeat(24) },
    { variantId: 'v172', name: '172 Diamonds', price: 9900, stockCount: -1, sortOrder: 2 }, // legacy: no status
  ],
  ...over,
});

test('shared ID/price/variants across admin, public (Mini App) and bot views', () => {
  const p = product();
  const pub = core.publicProductView(p);
  const adm = core.adminProductView(p);
  assert.equal(pub.id ?? pub._id, HEX);
  assert.equal(String(adm.id ?? adm._id), HEX);
  assert.equal(pub.finalPrice ?? pub.price, 5000);
  assert.equal(pub.hasVariants, true);
  assert.deepEqual(core.publicVariantViews(p).map((v) => [v.variantId, v.price]), [['v86', 5200], ['v172', 9900]]);
  const msg = bs.buildProductMessage(p, 'en');
  assert.ok(JSON.stringify(msg).includes('86 Diamonds'));
});

test('source privacy: no cost/supplier/source in public or bot payloads (OWN/API/MANUAL)', () => {
  for (const src of ['OWN', 'API', 'MANUAL_SUPPLIER']) {
    const p = product({ productSource: src });
    for (const payload of [{ ...core.publicProductView(p), variants: core.publicVariantViews(p) }, bs.buildProductMessage(p, 'en')]) {
      const json = JSON.stringify(payload);
      for (const sentinel of ['424242', '313131', 'supplierMappingId', 'costPrice', 'productSource', 'supplierId']) {
        assert.ok(!json.includes(sentinel), `${src} leaked ${sentinel}`);
      }
    }
  }
});

test('Phase 6 fix: parent stock 0 + stocked variant = in_stock everywhere, checkout agrees', () => {
  const p = product(); // stockCount 0, variants stocked
  assert.equal(core.publicAvailability(p), 'in_stock');
  assert.equal(bs.availability(p), 'in_stock');
  assert.equal(bs.isPurchasable(p), true);
  assert.equal(bs.validateVariantSelection(p, bs.variantHash('v86')).ok, true);
  assert.equal(core.resolveOrderVariant(p, 'v86', 1).price, 5200);
});

test('Phase 6 fix: all variants out of stock = out_of_stock even if parent stocked', () => {
  const p = product({ stockCount: 10, variants: [
    { variantId: 'v86', name: '86', price: 5200, stockCount: 0, status: 'active' },
  ] });
  assert.equal(core.publicAvailability(p), 'out_of_stock');
  assert.equal(bs.availability(p), 'out_of_stock');
  assert.throws(() => core.resolveOrderVariant(p, 'v86', 1), /out of stock/i);
});

test('Phase 6 fix: missing variant status = active in display and checkout', () => {
  const p = product();
  assert.equal(core.publicVariantViews(p).find((v) => v.variantId === 'v172').inStock, true);
  assert.equal(core.resolveOrderVariant(p, 'v172', 2).price, 9900);
  const { filter } = core.buildVariantStockDecrement(HEX, 'v172', 1);
  assert.deepEqual(filter.variants.$elemMatch.status, { $nin: ['hidden', 'coming_soon', 'out_of_stock'] });
});

test('parent status still gates variant sales everywhere', () => {
  for (const status of ['coming_soon', 'out_of_stock', 'hidden']) {
    const p = product({ status });
    assert.notEqual(core.publicAvailability(p), 'in_stock', status);
    assert.equal(bs.validateVariantSelection(p, bs.variantHash('v86')).ok, false, status);
  }
});

test('no-variant legacy product availability unchanged', () => {
  const base = product({ variants: [], stockCount: 5 });
  assert.equal(core.publicAvailability(base), 'in_stock');
  assert.equal(bs.availability(base), 'in_stock');
  assert.equal(core.publicAvailability({ ...base, stockCount: 0 }), 'out_of_stock');
  assert.equal(bs.availability({ ...base, stockCount: 0 }), 'out_of_stock');
  assert.equal(core.resolveOrderVariant(base, null, 1), null);
});

test('pricing modes consistent and supplier cost change does not move FIXED price', () => {
  assert.equal(core.calculatePrice({ mode: 'FIXED', fixedPrice: 5000 }, 1000), 5000);
  assert.equal(core.calculatePrice({ mode: 'FIXED', fixedPrice: 5000 }, 9999), 5000);
});

test('variant stock restore is finite-only and ungated (cancel/refund parity)', () => {
  const { filter, update } = core.buildVariantStockRestore(HEX, 'v86', 2);
  assert.deepEqual(filter, { _id: HEX, variants: { $elemMatch: { variantId: 'v86' } } });
  assert.ok(JSON.stringify(update).includes('"$ne":["$$v.stockCount",-1]'));
});
