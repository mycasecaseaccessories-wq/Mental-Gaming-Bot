const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');
const core = require('../../../lib/product-core');

const HEX = 'a'.repeat(24);
const NOW = Date.parse('2027-01-02T12:00:00Z');

// A product document carrying every internal field Phase 2/3 added, with
// sentinel values that must never appear in a public payload.
const stuffedProduct = () => ({
  _id: HEX,
  name: 'MLBB Diamonds 86',
  category: 'Mobile Legends',
  region: 'Global',
  productType: 'DirectTopup',
  productClass: 'GAME',
  brand: 'Moonton',
  emoji: '💎',
  sku: 'MLBB-86',
  tags: ['diamonds', 'topup'],
  finalPrice: 5000,
  originalPrice: 6500,
  flashSalePrice: 4500,
  flashSaleStart: new Date(NOW - 3600e3),
  flashSaleEnd: new Date(NOW + 3600e3),
  stockCount: 12,
  isActive: true,
  status: 'active',
  imageUrl: 'https://cdn.example.com/mlbb.png',
  galleryImages: [
    'https://cdn.example.com/a.png',
    'https://cdn.example.com/a.png', // duplicate
    'http://insecure.example.com/b.png', // dropped by sanitizer
    'https://api.telegram.org/file/bot123456:SECRETTOKENVALUE1234567890/x.jpg', // token URL, dropped
  ],
  description: 'Instant top-up',
  catalogId: 'b'.repeat(24),
  sortOrder: 3,
  accountSource: 'Own mail',
  planDuration: '',
  accountType: '',
  warrantyDays: 0,
  warrantyNote: '',
  waitingTime: 'Instant',
  maxQuantity: null,
  isFeatured: true,
  isPopular: false,
  isBestSeller: true,
  isNewArrival: false,
  isSpecialOffer: true,
  checkoutFieldsOverride: [
    { key: 'gameId', label: 'Game ID', fieldType: 'text', required: true, placeholder: '123', helpText: '', sortOrder: 1, internalNote: 'SENTINEL_FIELD_NOTE' },
  ],
  variants: [
    { variantId: 'v2', name: '172 Diamonds', sku: 'MLBB-172', price: 9500, originalPrice: 11000, costPrice: 424242, stockCount: 0, status: 'out_of_stock', sortOrder: 2, supplierMappingId: 'c'.repeat(24), imageUrl: null, attributes: { duration: 'Instant' } },
    { variantId: 'v1', name: '86 Diamonds', sku: 'MLBB-86', price: 5000, originalPrice: null, costPrice: 313131, stockCount: -1, status: 'active', sortOrder: 1, supplierMappingId: 'd'.repeat(24), imageUrl: 'https://cdn.example.com/v1.png', attributes: {} },
    { variantId: 'vHidden', name: 'Hidden', price: 1, costPrice: 111, stockCount: 5, status: 'hidden', sortOrder: 0, supplierMappingId: 'e'.repeat(24) },
  ],
  createdAt: new Date(NOW - 86400e3),
  updatedAt: new Date(NOW),
  // ── internal only ──
  productSource: 'API',
  supplierId: 'f'.repeat(24),
  supplierMappingId: '1'.repeat(24),
  costPrice: 424242,
  baseCost: 313131,
  baseCurrency: 'USD',
  supplierStockCount: 777,
  availabilitySource: 'SUPPLIER',
  stockWarningThreshold: 5,
  profitMode: 'percentage',
  profitMargin: 37,
  suggestedPrice: 999999,
  deliveryMode: 'Auto',
  apiProvider: 'SENTINEL_PROVIDER',
  apiProductSku: 'SENTINEL_EXTERNAL_SKU',
  refundPolicy: 'manual',
});

const FORBIDDEN_KEYS = [
  'productSource', 'supplierId', 'supplierMappingId', 'costPrice', 'baseCost',
  'baseCurrency', 'supplierStockCount', 'availabilitySource', 'profitMode',
  'profitMargin', 'suggestedPrice', 'deliveryMode', 'apiProvider',
  'apiProductSku', 'stockWarningThreshold', 'refundPolicy', 'internalNote',
  'credentialRef', 'supplierCost', 'externalProductId', 'externalSku',
];
const FORBIDDEN_VALUES = ['424242', '313131', 'SENTINEL_PROVIDER', 'SENTINEL_EXTERNAL_SKU', 'SENTINEL_FIELD_NOTE', '999999'];

function assertNoLeaks(payload, label) {
  const json = JSON.stringify(payload);
  for (const k of FORBIDDEN_KEYS) assert.ok(!json.includes(`"${k}"`), `${label} leaks key ${k}`);
  for (const v of FORBIDDEN_VALUES) assert.ok(!json.includes(v), `${label} leaks value ${v}`);
}

test('publicProductView: allow-list only, no cost/source/supplier leaks', () => {
  const view = core.publicProductView(stuffedProduct(), { now: NOW });
  assertNoLeaks(view, 'publicProductView');
  assert.deepEqual(Object.keys(view).sort(), [
    'accountSource', 'accountType', 'availability', 'brand', 'catalogId',
    'category', 'checkoutFields', 'createdAt', 'description', 'discountPct',
    'effectivePrice', 'emoji', 'flashSaleEnd', 'galleryImages', 'hasVariants',
    'id', 'imageUrl', 'inStock', 'isBestSeller', 'isFeatured', 'isNewArrival',
    'isPopular', 'isSpecialOffer', 'maxQuantity', 'name', 'onSale',
    'originalPrice', 'planDuration', 'price', 'priceFrom', 'productClass',
    'productType', 'region', 'sku', 'sortOrder', 'status', 'stockCount',
    'tags', 'updatedAt', 'variantCount', 'waitingTime', 'warrantyDays',
    'warrantyNote',
  ]);
});

test('publicProductView: legacy fields keep meaning, Phase 4 fields are real', () => {
  const view = core.publicProductView(stuffedProduct(), { now: NOW });
  assert.equal(view.id, HEX);
  assert.equal(view.price, 5000);
  assert.equal(view.effectivePrice, 4500); // live flash window
  assert.equal(view.onSale, true);
  assert.equal(view.inStock, true);
  assert.equal(view.availability, 'in_stock');
  assert.equal(view.productClass, 'GAME');
  assert.equal(view.brand, 'Moonton');
  assert.equal(view.originalPrice, 6500);
  assert.equal(view.discountPct, 31); // 4500 vs compare-at 6500
  assert.equal(view.isFeatured, true);
  assert.equal(view.isPopular, false);
  assert.equal(view.hasVariants, true);
  assert.equal(view.variantCount, 2); // hidden variant excluded
  assert.equal(view.priceFrom, 5000);
  // Gallery: deduped, non-https dropped.
  assert.deepEqual(view.galleryImages, ['https://cdn.example.com/a.png']);
  assert.ok(!JSON.stringify(view).includes('SECRETTOKEN'));
  // Checkout override allow-listed.
  assert.deepEqual(view.checkoutFields, [
    { key: 'gameId', label: 'Game ID', fieldType: 'text', required: true, placeholder: '123', helpText: '', sortOrder: 1 },
  ]);
  // Expired flash window: back to final price, no flash end advertised.
  const later = core.publicProductView(stuffedProduct(), { now: NOW + 7200e3 });
  assert.equal(later.effectivePrice, 5000);
  assert.equal(later.onSale, false);
  assert.equal(later.flashSaleEnd, null);
  assert.equal(later.discountPct, 23); // originalPrice still a real compare-at
  // Legacy unclassified product: null class, empty brand/gallery, no flags.
  const legacy = core.publicProductView(
    { _id: HEX, name: 'Old', category: 'C', region: 'MM', productType: 'DigitalCode', finalPrice: 100, flashSalePrice: null, stockCount: -1, isActive: true, imageUrl: null, description: '' },
    { now: NOW },
  );
  assert.equal(legacy.productClass, null);
  assert.equal(legacy.brand, '');
  assert.deepEqual(legacy.galleryImages, []);
  assert.equal(legacy.originalPrice, null);
  assert.equal(legacy.discountPct, null);
  assert.equal(legacy.checkoutFields, null); // null = inherit, preserved
  assert.equal(legacy.hasVariants, false);
  assert.equal(legacy.priceFrom, null);
});

test('publicVariantViews: display fields only, sorted, hidden excluded', () => {
  const variants = core.publicVariantViews(stuffedProduct());
  assertNoLeaks(variants, 'publicVariantViews');
  assert.deepEqual(variants.map((v) => v.variantId), ['v1', 'v2']);
  assert.equal(variants[0].inStock, true);
  assert.equal(variants[1].inStock, false);
  assert.equal(variants[1].originalPrice, 11000);
  assert.deepEqual(variants[1].attributes, { duration: 'Instant' });
});

test('publicCatalogView + publicCheckoutFields: allow-list, null preserved', () => {
  const view = core.publicCatalogView(
    {
      _id: HEX, name: 'Games', description: 'd', emoji: '🎮', icon: 'gamepad',
      imageUrl: 'https://cdn.example.com/g.png', sortOrder: 1, parentCategory: null,
      productClass: 'GAME', checkoutFields: [{ key: 'uid', label: 'UID', fieldType: 'bogus', required: false, secret: 'SENTINEL_FIELD_NOTE' }],
      defaultDeliveryNotes: 'internal',
    },
    { productCount: 4, totalProductCount: 9 },
  );
  assertNoLeaks(view, 'publicCatalogView');
  assert.equal(view.productClass, 'GAME');
  assert.equal(view.totalProductCount, 9);
  assert.equal(view.checkoutFields[0].fieldType, 'text'); // invalid type coerced
  assert.equal(core.publicCheckoutFields(null), null);
  assert.deepEqual(core.publicCheckoutFields([]), []);
});

test('publicAvailability: status + internal stock only', () => {
  const base = { isActive: true, status: 'active', stockCount: -1 };
  assert.equal(core.publicAvailability(base), 'in_stock');
  assert.equal(core.publicAvailability({ ...base, stockCount: 0 }), 'out_of_stock');
  assert.equal(core.publicAvailability({ ...base, status: 'out_of_stock', stockCount: 5 }), 'out_of_stock');
  assert.equal(core.publicAvailability({ ...base, status: 'coming_soon' }), 'coming_soon');
  assert.equal(core.publicAvailability({ ...base, status: 'hidden' }), 'out_of_stock');
  // Supplier stock never makes a product look available/unavailable publicly.
  assert.equal(core.publicAvailability({ ...base, supplierStockCount: 0 }), 'in_stock');
});

test('buildPublicProductQuery: search covers name/category/brand/tags/region + catalog names', () => {
  const q = core.buildPublicProductQuery(
    { search: 'a+b' },
    { searchCatalogIds: [HEX], toId: (v) => v },
  );
  const searchClause = q.filter.$and[1];
  assert.deepEqual(
    searchClause.$or.map((c) => Object.keys(c)[0]),
    ['name', 'category', 'brand', 'tags', 'region', 'catalogId'],
  );
  assert.equal(searchClause.$or[0].name.$regex, 'a\\+b'); // escaped
  assert.deepEqual(searchClause.$or[5], { catalogId: { $in: [HEX] } });
  // Base visibility always present.
  assert.deepEqual(q.filter.$and[0], { isActive: true, status: { $nin: ['hidden'] } });
});

test('buildPublicProductQuery: class/category/subcategory/brand/region/type/price filters', () => {
  const q = core.buildPublicProductQuery({
    productClass: 'DIGITAL', category: 'AI Tools', brand: 'OpenAI', region: 'global',
    productType: 'DigitalCode', minPrice: '1000', maxPrice: '50000',
  });
  const json = JSON.stringify(q.filter);
  assert.match(json, /"productClass":"DIGITAL"/);
  assert.match(json, /"category":"AI Tools"/);
  assert.match(json, /"\^OpenAI\$"/);
  assert.match(json, /"\^global\$"/);
  assert.match(json, /"productType":"DigitalCode"/);
  assert.match(json, /"finalPrice":\{"\$gte":1000,"\$lte":50000\}/);
  assert.throws(() => core.buildPublicProductQuery({ productClass: 'BAD' }), { status: 400 });
  assert.throws(() => core.buildPublicProductQuery({ productType: 'BAD' }), { status: 400 });
  assert.throws(() => core.buildPublicProductQuery({ minPrice: '-1' }), { status: 400 });
  assert.throws(() => core.buildPublicProductQuery({ minPrice: '9000', maxPrice: '100' }), { status: 400 });
  assert.throws(() => core.buildPublicProductQuery({ maxPrice: 'abc' }), { status: 400 });

  // Subcategory scope resolved by the route (descendants + legacy names).
  const scoped = core.buildPublicProductQuery({}, {
    catalogMatch: { ids: [HEX, 'b'.repeat(24)], names: ['Games', 'MLBB'] },
  });
  assert.deepEqual(scoped.filter.$and[1], {
    $or: [
      { catalogId: { $in: [HEX, 'b'.repeat(24)] } },
      { catalogId: { $in: [null, undefined] }, category: { $in: ['Games', 'MLBB'] } },
    ],
  });
  // Raw subcategoryId alias validates like catalogId.
  const raw = core.buildPublicProductQuery({ subcategoryId: HEX.toUpperCase() }, { toId: (v) => v });
  assert.deepEqual(raw.filter.$and[1], { catalogId: HEX });
  assert.throws(() => core.buildPublicProductQuery({ catalogId: 'nope' }), { status: 400 });
});

test('buildPublicProductQuery: availability + section filters', () => {
  const inStock = JSON.stringify(core.buildPublicProductQuery({ availability: 'in_stock' }).filter);
  assert.match(inStock, /out_of_stock/);
  assert.match(inStock, /"stockCount":\{"\$gt":0\}/);
  const coming = core.buildPublicProductQuery({ availability: 'coming_soon' });
  assert.deepEqual(coming.filter.$and[1], { status: 'coming_soon' });
  const out = JSON.stringify(core.buildPublicProductQuery({ availability: 'out_of_stock' }).filter);
  assert.match(out, /"stockCount":0/);
  assert.throws(() => core.buildPublicProductQuery({ availability: 'maybe' }), { status: 400 });
  // Legacy inStock still works.
  assert.match(JSON.stringify(core.buildPublicProductQuery({ inStock: '1' }).filter), /\$gt/);

  for (const [section, field] of [
    ['featured', 'isFeatured'], ['popular', 'isPopular'], ['bestSeller', 'isBestSeller'],
    ['newArrival', 'isNewArrival'], ['specialOffer', 'isSpecialOffer'], ['isFeatured', 'isFeatured'],
  ]) {
    const q = core.buildPublicProductQuery({ section });
    assert.deepEqual(q.filter.$and[1], { [field]: true }, section);
  }
  const flash = core.buildPublicProductQuery({ section: 'flashSale' }, { now: new Date(NOW) });
  assert.equal(flash.filter.$and[1].flashSalePrice.$gt, 0);
  assert.throws(() => core.buildPublicProductQuery({ section: 'trending' }), { status: 400 });
});

test('buildPublicProductQuery: sorting + pagination (legacy defaults preserved)', () => {
  assert.deepEqual(core.buildPublicProductQuery({}).sort, { category: 1, name: 1, _id: 1 });
  assert.deepEqual(core.buildPublicProductQuery({ sort: 'sortOrder' }).sort, { sortOrder: 1, name: 1, _id: 1 });
  assert.deepEqual(core.buildPublicProductQuery({ sort: 'newest' }).sort, { createdAt: -1, _id: -1 });
  assert.deepEqual(core.buildPublicProductQuery({ sort: 'price_asc' }).sort, { finalPrice: 1, _id: 1 });
  assert.deepEqual(core.buildPublicProductQuery({ sort: 'priceDesc' }).sort, { finalPrice: -1, _id: 1 });
  assert.deepEqual(core.buildPublicProductQuery({ sort: 'name' }).sort, { name: 1, _id: 1 });
  assert.deepEqual(core.buildPublicProductQuery({ sort: 'bogus' }).sort, { category: 1, name: 1, _id: 1 });
  const page = core.buildPublicProductQuery({ page: '3', limit: '500' });
  assert.equal(page.page, 3);
  assert.equal(page.limit, 200); // capped, as before
  assert.equal(core.buildPublicProductQuery({ page: 'x', limit: '0' }).page, 1);
  assert.equal(core.buildPublicProductQuery({}).limit, 200);
});

test('sections: flag-backed definitions only, in contract order', () => {
  assert.deepEqual(core.PUBLIC_SECTIONS.map((s) => s.key),
    ['flashSale', 'featured', 'popular', 'bestSeller', 'newArrival', 'specialOffer']);
  assert.deepEqual(core.sectionClause('featured'), { isFeatured: true });
  assert.throws(() => core.sectionClause('trending'), { status: 400 });
});

test('static: store routes expose sections publicly and shape via allow-list', () => {
  const store = fs.readFileSync(
    path.join(__dirname, '..', '..', 'api-server', 'src', 'routes', 'store.ts'), 'utf8');
  assert.match(store, /flashsale\|sections\|payment-methods/); // public, no auth
  assert.match(store, /router\.get\("\/sections"/);
  assert.match(store, /core\.publicProductView\(p, \{ sanitizeImageUrl: safePublicImageUrl \}\)/);
  assert.match(store, /core\.publicVariantViews\(p/);
  assert.match(store, /core\.buildPublicProductQuery\(req\.query/);
  // No public handler may reference internal fields. (Admin/order code below
  // the public browsing block is out of scope for this check.)
  const pub = store.slice(store.indexOf('// ── GET /catalogs'), store.indexOf('// ── POST /orders'));
  assert.ok(pub.length > 1000);
  assert.ok(!/costPrice|baseCost|productSource|supplierId|supplierMappingId|apiProvider|apiProductSku/.test(pub));
});
