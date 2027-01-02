const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');
const core = require('../../../lib/product-core');
const Product = require('../src/models/Product');
const Catalog = require('../src/models/Catalog');

const HEX = 'a'.repeat(24);
const HEX2 = 'b'.repeat(24);

test('product fields: defaults, validation, secrets rejected', () => {
  const f = core.parseProductAdminFields({ name: 'X', sku: 'SKU-1', tags: ['a', 'a', 'b'], isFeatured: true, costPrice: 100 });
  assert.equal(f.sku, 'SKU-1');
  assert.deepEqual(f.tags, ['a', 'b']);
  assert.equal(f.isFeatured, true);
  assert.equal(f.isPopular, false);
  assert.deepEqual(f.variants, []);
  assert.equal(f.availabilitySource, 'AUTO');
  assert.throws(() => core.parseProductAdminFields({ sku: 'bad sku!' }), { status: 400 });
  assert.throws(() => core.parseProductAdminFields({ apiKey: 'x' }), { status: 400 });
  assert.throws(() => core.parseProductAdminFields({ galleryImages: ['javascript:alert(1)'] }), { status: 400 });
  assert.throws(() => core.parseProductAdminFields({ finalPrice: 200, originalPrice: 100 }), { status: 400 });
  assert.throws(() => core.parseProductAdminFields({ stockCount: -2 }), { status: 400 });
  const patch = core.parseProductAdminFields({ brand: 'Acme' }, { partial: true });
  assert.deepEqual(Object.keys(patch), ['brand']); // PATCH never fills defaults
});

test('model: additive fields + variants validate, legacy doc still valid', () => {
  const legacy = { name: 'n', category: 'c', region: 'r', baseCurrency: 'MMK', baseCost: 1, finalPrice: 2 };
  assert.equal(new Product(legacy).validateSync(), undefined);
  const p = new Product({ ...legacy, sku: 'S1', tags: ['t'], brand: 'B', isFeatured: true, costPrice: 5,
    variants: [{ variantId: 'v1', name: '1 Month', price: 3000, stockCount: 4 }] });
  assert.equal(p.validateSync(), undefined);
  assert.equal(p.variants[0].status, 'active');
  assert.ok(new Product({ ...legacy, variants: [{ name: 'no id', price: 1 }] }).validateSync());
  const cat = new Catalog({ name: 'Games', productClass: 'GAME', icon: 'gamepad' });
  assert.equal(cat.validateSync(), undefined);
  assert.ok(new Catalog({ name: 'X', productClass: 'BAD' }).validateSync().errors.productClass);
});

test('source validation: OWN legacy, MANUAL needs manual supplier, API needs active supplier+mapping', () => {
  assert.equal(core.validateSourceRequirements({ productSource: undefined }), 'OWN');
  assert.equal(core.validateSourceRequirements({ productSource: 'OWN', supplier: null }), 'OWN');
  assert.throws(() => core.validateSourceRequirements({ productSource: 'MANUAL_SUPPLIER' }), { status: 400 });
  assert.throws(() => core.validateSourceRequirements({
    productSource: 'MANUAL_SUPPLIER', supplier: { _id: HEX, supplierType: 'API', status: 'ACTIVE' },
  }), { status: 409 });
  assert.equal(core.validateSourceRequirements({
    productSource: 'MANUAL_SUPPLIER', supplier: { _id: HEX, supplierType: 'MANUAL', status: 'INACTIVE' },
  }), 'MANUAL_SUPPLIER');
  const supplier = { _id: HEX, supplierType: 'API', status: 'ACTIVE' };
  assert.throws(() => core.validateSourceRequirements({ productSource: 'API', supplier }), { status: 400 });
  assert.throws(() => core.validateSourceRequirements({
    productSource: 'API', supplier: { ...supplier, status: 'MAINTENANCE' },
    mapping: { status: 'ACTIVE', supplierId: HEX, productId: HEX2 },
  }), { status: 409 });
  assert.throws(() => core.validateSourceRequirements({
    productSource: 'API', supplier, productId: HEX2,
    mapping: { status: 'ACTIVE', supplierId: HEX, productId: 'c'.repeat(24) },
  }), { status: 409 });
  assert.equal(core.validateSourceRequirements({
    productSource: 'API', supplier, productId: HEX2,
    mapping: { status: 'ACTIVE', supplierId: HEX, productId: HEX2 },
  }), 'API');
});

test('variants: stable id, duplicate sku, parent price/stock untouched', () => {
  const parent = { finalPrice: 1000, stockCount: 7, variants: [] };
  let variants = core.applyVariantChange(parent.variants, {
    type: 'add', variant: core.parseVariant({ variantId: 'v1', name: 'A', sku: 'A1', price: 500, stockCount: 2 }),
  });
  assert.throws(() => core.applyVariantChange(variants, {
    type: 'add', variant: core.parseVariant({ variantId: 'v1', name: 'B', price: 1 }),
  }), { status: 409 });
  assert.throws(() => core.applyVariantChange(variants, {
    type: 'add', variant: core.parseVariant({ variantId: 'v2', name: 'B', sku: 'a1', price: 1 }),
  }), { status: 409 });
  variants = core.applyVariantChange(variants, { type: 'update', variantId: 'v1', patch: { variantId: 'hacked', price: 600, stockCount: 0 } });
  assert.equal(variants[0].variantId, 'v1'); // id immutable
  assert.equal(variants[0].price, 600);
  assert.equal(parent.finalPrice, 1000);
  assert.equal(parent.stockCount, 7);
  assert.deepEqual(core.applyVariantChange(variants, { type: 'remove', variantId: 'v1' }), []);
  assert.throws(() => core.applyVariantChange([], { type: 'remove', variantId: 'nope' }), { status: 404 });
  assert.throws(() => core.parseVariant({ name: 'A' }), { status: 400 }); // price required
});

test('category hierarchy: cycle prevention and descendants', () => {
  const cats = [
    { _id: '1', parentCategory: null }, { _id: '2', parentCategory: '1' }, { _id: '3', parentCategory: '2' },
  ];
  assert.equal(core.wouldCreateCycle(cats, '1', '3'), true);
  assert.equal(core.wouldCreateCycle(cats, '1', '1'), true);
  assert.equal(core.wouldCreateCycle(cats, '3', '1'), false);
  assert.equal(core.wouldCreateCycle(cats, '3', null), false);
  assert.deepEqual(core.descendantIds(cats, '1').sort(), ['2', '3']);
  assert.throws(() => core.parseCategoryFields({ name: 'X', productClass: 'BAD' }), { status: 400 });
});

test('library query: search, filters, sorting, pagination bounds', () => {
  const q = core.buildProductListQuery(
    { search: 'a+b', source: 'OWN', stock: 'low', hasVariants: 'true', flag: 'isFeatured', sort: '-price', page: '2', limit: '500' },
    { extraIds: [HEX], toId: (v) => v },
  );
  const json = JSON.stringify(q.filter);
  assert.equal(q.filter.$and[0].$or[0].name.$regex, 'a\\+b'); // regex escaped
  assert.match(json, /productSource/);
  assert.match(json, /variants\.0/);
  assert.deepEqual(q.sort, { finalPrice: -1 });
  assert.equal(q.page, 2);
  assert.equal(q.limit, 100); // capped
  assert.throws(() => core.buildProductListQuery({ sort: 'evil' }), { status: 400 });
  assert.throws(() => core.buildProductListQuery({ stock: 'evil' }), { status: 400 });
  assert.throws(() => core.buildProductListQuery({ supplierId: 'nope' }), { status: 400 });
});

test('bulk ordering + stock update validation', () => {
  const items = core.parseBulkOrdering({ items: [{ id: HEX, sortOrder: 3, isPopular: true }] });
  assert.deepEqual(items, [{ id: HEX, set: { sortOrder: 3, isPopular: true } }]);
  assert.throws(() => core.parseBulkOrdering({ items: [{ id: HEX, sortOrder: 1 }, { id: HEX, sortOrder: 2 }] }), { status: 409 });
  assert.throws(() => core.parseBulkOrdering({ items: [{ id: HEX }] }), { status: 400 });
  const { set, warnings } = core.parseStockUpdate({ stockCount: 0, status: 'active' });
  assert.equal(set.stockCount, 0);
  assert.equal(warnings.length, 1); // reported, not silently rewritten
  assert.throws(() => core.parseStockUpdate({ stockCount: -5 }), { status: 400 });
});

test('csv: export escaping, formula guard, parse round-trip', () => {
  const csv = core.toCsv([{ name: '=SUM(A1)', note: 'a,"b"\nc' }], ['name', 'note']);
  assert.match(csv, /'=SUM\(A1\)/);
  const parsed = core.parseCsv('name,category,finalPrice\r\n"Widget, Pro",Games,1000\r\n"Say ""hi""",Digital,2000\r\n');
  assert.equal(parsed.length, 2);
  assert.equal(parsed[0].values.name, 'Widget, Pro');
  assert.equal(parsed[1].values.name, 'Say "hi"');
  assert.equal(parsed[1].rowNumber, 3);
  assert.throws(() => core.parseCsv('a,a\n1,2'), { status: 400 });
});

test('csv import plan: no silent overwrite, duplicate detection, error report', () => {
  const existing = [{ _id: HEX, sku: 'OLD-1' }];
  const rows = core.parseCsv([
    'id,sku,name,category,finalPrice',
    ',NEW-1,New,Games,1000',
    ',old-1,Dupe,Games,1000',
    `${HEX},,Renamed,,`,
    ',NEW-1,DupeInFile,Games,500',
    ',BAD-1,Missing price,Games,',
  ].join('\n'));
  const plan = core.planProductImport(rows, existing, { mode: 'create-only' });
  assert.equal(plan.summary.create, 1);
  assert.equal(plan.summary.update, 0);
  assert.equal(plan.summary.error, 4); // dupe sku, id in create-only, dupe in file, missing price
  const upsert = core.planProductImport(rows, existing, { mode: 'upsert' });
  assert.equal(upsert.summary.update, 1);
  assert.equal(upsert.updates[0].id, HEX);
  const apiRow = core.parseCsv('name,category,finalPrice,productSource\nX,Games,100,API');
  assert.equal(core.planProductImport(apiRow, []).summary.error, 1);
});

test('views: cost only with includeCost; audit sanitizer strips secrets', () => {
  const p = { _id: HEX, name: 'X', category: 'c', region: 'r', productType: 'DirectTopup', finalPrice: 10,
    costPrice: 7, baseCost: 7, stockCount: -1, isActive: true,
    variants: [{ variantId: 'v1', name: 'A', price: 5, costPrice: 3 }] };
  const pub = JSON.stringify(core.adminProductView(p));
  assert.ok(!pub.includes('costPrice') && !pub.includes('baseCost'));
  const admin = core.adminProductView(p, { includeCost: true });
  assert.equal(admin.costPrice, 7);
  assert.equal(admin.variants[0].costPrice, 3);
  const clean = core.sanitizeAuditDetails({ apiKey: 'leak', credentialRef: 'SUPPLIER_X', name: 'ok', nested: { token: 'leak2' } });
  assert.ok(!JSON.stringify(clean).includes('leak'));
  assert.equal(clean.hasCredentialRef, true);
});

test('static: product-management is MANAGER-gated; publicProduct has no cost/supplier fields', () => {
  const src = (f) => fs.readFileSync(path.join(__dirname, '..', '..', 'api-server', 'src', 'routes', f), 'utf8');
  assert.match(src('admin.ts'), /router\.use\("\/admin\/product-management", telegramAuth, adminAuth, requireManager/);
  const store = src('store.ts');
  const pub = store.slice(store.indexOf('function publicProduct'), store.indexOf('function safeId'));
  assert.ok(pub.length > 100 && !/costPrice|supplier|baseCost|productSource|variants/.test(pub));
  // Supplier cost changes must not touch selling price.
  const suppliers = src('suppliers.ts');
  assert.ok(!/finalPrice/.test(suppliers));
  assert.match(src('adminProducts.ts'), /confirm.*true.*required to apply a price/);
});

test('backup coverage includes Phase 2 raw collections via models', () => {
  const Backup = require('../src/services/BackupService');
  for (const name of ['Supplier', 'SupplierProduct', 'PricingRule', 'PriceHistory']) {
    assert.ok(Backup.COLLECTIONS.includes(name), `${name} must be backed up`);
    const Model = require(`../src/models/${name}`);
    assert.ok(Model.collection.name.length > 0);
  }
  assert.equal(require('../src/models/Supplier').collection.name, 'suppliers');
  assert.equal(require('../src/models/SupplierProduct').collection.name, 'supplierproducts');
  assert.equal(require('../src/models/PricingRule').collection.name, 'pricingrules');
  assert.equal(require('../src/models/PriceHistory').collection.name, 'pricehistories');
});
