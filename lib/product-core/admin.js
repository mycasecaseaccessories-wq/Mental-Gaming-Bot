'use strict';
// Phase 3 Admin Product Management: pure validation / query / CSV logic.
// No DB access here so bot tests can cover it and the API route stays thin.
// Cost and supplier fields are admin-only; views strip them unless asked.

const PRODUCT_SOURCES = ['OWN', 'API', 'MANUAL_SUPPLIER'];
const PRODUCT_CLASSES = ['GAME', 'DIGITAL'];
const resolveProductSource = (p) => (PRODUCT_SOURCES.includes(p && p.productSource) ? p.productSource : 'OWN');
const fail = (message, status = 400) => { throw Object.assign(new Error(message), { status }); };

const MERCHANDISING_FLAGS = ['isFeatured', 'isPopular', 'isBestSeller', 'isNewArrival', 'isSpecialOffer'];
const PRODUCT_STATUSES = ['active', 'out_of_stock', 'coming_soon', 'hidden'];
const VARIANT_STATUSES = ['active', 'out_of_stock', 'coming_soon', 'hidden'];
const PRODUCT_TYPES = ['DirectTopup', 'DigitalCode'];
const DELIVERY_MODES = ['Manual', 'Auto'];
const AVAILABILITY_SOURCES = ['AUTO', 'INTERNAL', 'SUPPLIER'];
const HEX24 = /^[a-f0-9]{24}$/i;
const SKU_RE = /^[A-Za-z0-9][A-Za-z0-9._-]{0,63}$/;
const SECRET_KEY = /(secret|password|passwd|token|api[-_]?key|authorization|credential|private[-_]?key)/i;

function assertNoSecretFields(obj, depth = 0) {
  if (!obj || typeof obj !== 'object') return;
  if (depth > 5) fail('Object nested too deeply');
  for (const [k, v] of Object.entries(obj)) {
    if (k !== 'credentialRef' && SECRET_KEY.test(k)) fail(`Secrets are not accepted here (field "${k}"). Use credentialRef.`);
    if (k.startsWith('$') || k.includes('.')) fail('Invalid field name');
    assertNoSecretFields(v, depth + 1);
  }
}

const isPlainObject = (v) => Boolean(v) && typeof v === 'object' && !Array.isArray(v);
function requireObject(body) { if (!isPlainObject(body)) fail('JSON object body required'); return body; }

function optText(v, label, max) {
  if (v === undefined) return undefined;
  if (v === null || v === '') return '';
  if (typeof v !== 'string' || v.trim().length > max) fail(`Invalid ${label}`);
  return v.trim();
}
function reqText(v, label, max) {
  const t = optText(v, label, max);
  if (!t) fail(`${label} is required`);
  return t;
}
function optMoney(v, label) {
  if (v === undefined) return undefined;
  if (v === null || v === '') return null;
  const n = Number(v);
  if (!Number.isFinite(n) || n < 0 || n > 1e12) fail(`Invalid ${label}`);
  return n;
}
function optInt(v, label, min, max) {
  if (v === undefined) return undefined;
  if (v === null || v === '') return null;
  const n = Number(v);
  if (!Number.isInteger(n) || n < min || n > max) fail(`Invalid ${label}`);
  return n;
}
function optBool(v, label) {
  if (v === undefined) return undefined;
  if (typeof v !== 'boolean') fail(`Invalid ${label}`);
  return v;
}
function optEnum(v, list, label, { nullable = false } = {}) {
  if (v === undefined) return undefined;
  if (v === null && nullable) return null;
  if (!list.includes(v)) fail(`Invalid ${label}`);
  return v;
}
function optId(v, label) {
  if (v === undefined) return undefined;
  if (v === null || v === '') return null;
  if (typeof v !== 'string' || !HEX24.test(v)) fail(`Invalid ${label}`);
  return v.toLowerCase();
}
function optSku(v, label = 'sku') {
  if (v === undefined) return undefined;
  if (v === null || v === '') return null;
  if (typeof v !== 'string' || !SKU_RE.test(v.trim())) fail(`Invalid ${label}`);
  return v.trim();
}
function validUrl(v) {
  try { const u = new URL(v); return u.protocol === 'https:' || u.protocol === 'http:'; } catch { return false; }
}
function optUrl(v, label) {
  if (v === undefined) return undefined;
  if (v === null || v === '') return null;
  if (typeof v !== 'string' || v.length > 2048 || !validUrl(v.trim())) fail(`Invalid ${label}`);
  return v.trim();
}
function optTags(v) {
  if (v === undefined) return undefined;
  if (!Array.isArray(v) || v.length > 30) fail('Invalid tags');
  const tags = v.map((t) => {
    if (typeof t !== 'string' || !t.trim() || t.trim().length > 40) fail('Invalid tags');
    return t.trim();
  });
  return [...new Set(tags)];
}
function optGallery(v) {
  if (v === undefined) return undefined;
  if (!Array.isArray(v) || v.length > 20) fail('Invalid galleryImages');
  return v.map((u) => optUrl(u, 'galleryImages') || fail('Invalid galleryImages'));
}

// Validates the additive Phase 3 fields plus the core editable fields.
// partial=true (PATCH): absent fields are omitted. partial=false (create):
// defaults are filled for the new fields; core required fields are checked
// by the route (catalog lookup can supply `category`).
function parseProductAdminFields(body, { partial = false } = {}) {
  requireObject(body);
  assertNoSecretFields(body);
  const out = {};
  const set = (k, v) => { if (v !== undefined) out[k] = v; };

  set('name', partial ? optText(body.name, 'name', 160) : (body.name === undefined ? undefined : reqText(body.name, 'name', 160)));
  if (partial && out.name === '') fail('Invalid name');
  set('category', optText(body.category, 'category', 100));
  if (partial && out.category === '') fail('Invalid category');
  set('region', optText(body.region, 'region', 100));
  set('description', optText(body.description, 'description', 5000));
  set('emoji', optText(body.emoji, 'emoji', 16));
  set('brand', optText(body.brand, 'brand', 80));
  set('accountSource', optText(body.accountSource, 'accountSource', 160));
  set('planDuration', optText(body.planDuration, 'planDuration', 100));
  set('accountType', optText(body.accountType, 'accountType', 160));
  set('waitingTime', optText(body.waitingTime, 'waitingTime', 100));
  set('warrantyNote', optText(body.warrantyNote, 'warrantyNote', 200));
  set('sku', optSku(body.sku));
  set('tags', optTags(body.tags));
  set('galleryImages', optGallery(body.galleryImages));
  set('imageUrl', optUrl(body.imageUrl, 'imageUrl'));
  set('supplierId', optId(body.supplierId, 'supplierId'));
  set('supplierMappingId', optId(body.supplierMappingId, 'supplierMappingId'));
  set('catalogId', optId(body.catalogId, 'catalogId'));
  set('productSource', optEnum(body.productSource, PRODUCT_SOURCES, 'productSource'));
  set('productClass', optEnum(body.productClass, PRODUCT_CLASSES, 'productClass', { nullable: true }));
  set('productType', optEnum(body.productType, PRODUCT_TYPES, 'productType'));
  set('deliveryMode', optEnum(body.deliveryMode, DELIVERY_MODES, 'deliveryMode'));
  set('status', optEnum(body.status, PRODUCT_STATUSES, 'status'));
  set('availabilitySource', optEnum(body.availabilitySource, AVAILABILITY_SOURCES, 'availabilitySource'));
  set('finalPrice', optMoney(body.finalPrice, 'finalPrice'));
  set('originalPrice', optMoney(body.originalPrice, 'originalPrice'));
  set('costPrice', optMoney(body.costPrice, 'costPrice'));
  set('flashSalePrice', optMoney(body.flashSalePrice, 'flashSalePrice'));
  set('stockCount', optInt(body.stockCount, 'stockCount', -1, 100000000));
  set('supplierStockCount', optInt(body.supplierStockCount, 'supplierStockCount', -1, 100000000));
  set('stockWarningThreshold', optInt(body.stockWarningThreshold, 'stockWarningThreshold', 0, 1000000));
  set('sortOrder', optInt(body.sortOrder, 'sortOrder', -1000000, 1000000));
  set('warrantyDays', optInt(body.warrantyDays, 'warrantyDays', 0, 3650));
  set('maxQuantity', optInt(body.maxQuantity, 'maxQuantity', 1, 100000));
  set('isActive', optBool(body.isActive, 'isActive'));
  for (const f of MERCHANDISING_FLAGS) set(f, optBool(body[f], f));

  if (out.originalPrice != null && out.finalPrice != null && out.originalPrice < out.finalPrice) {
    fail('originalPrice must not be below finalPrice');
  }
  if (!partial) {
    // Additive defaults so new documents are explicit; legacy docs untouched.
    const defaults = {
      sku: null, tags: [], galleryImages: [], brand: '', supplierId: null, supplierMappingId: null,
      originalPrice: null, costPrice: null, supplierStockCount: null, availabilitySource: 'AUTO',
      productSource: 'OWN', productClass: null, productType: 'DirectTopup', deliveryMode: 'Manual',
      status: 'active', stockCount: -1, sortOrder: 0, variants: [],
    };
    for (const f of MERCHANDISING_FLAGS) defaults[f] = false;
    for (const [k, v] of Object.entries(defaults)) if (out[k] === undefined) out[k] = v;
  }
  return out;
}

// Source rules. `supplier` / `mapping` are the resolved documents (or null);
// `productId` is set on edit so a mapping belonging to another product fails.
function validateSourceRequirements({ productSource, supplier = null, mapping = null, productId = null } = {}) {
  const source = resolveProductSource({ productSource });
  if (source === 'OWN') return source; // legacy preserved; refs optional
  if (!supplier) fail(`${source} product requires a supplier`, 400);
  if (source === 'MANUAL_SUPPLIER') {
    if (supplier.supplierType !== 'MANUAL') fail('MANUAL_SUPPLIER product requires a MANUAL supplier', 409);
    if (supplier.status === 'DISABLED') fail('Supplier is disabled', 409);
  }
  if (source === 'API') {
    if (supplier.supplierType !== 'API') fail('API product requires an API supplier', 409);
    if (supplier.status !== 'ACTIVE') fail('API product requires an ACTIVE supplier', 409);
    if (!mapping) fail('API product requires a supplier mapping', 400);
    if (mapping.status !== 'ACTIVE') fail('API product requires an ACTIVE supplier mapping', 409);
    if (String(mapping.supplierId) !== String(supplier._id)) fail('Mapping does not belong to the supplier', 409);
    if (productId && String(mapping.productId) !== String(productId)) fail('Mapping does not belong to this product', 409);
  }
  if (mapping && String(mapping.supplierId) !== String(supplier._id)) fail('Mapping does not belong to the supplier', 409);
  if (mapping && productId && String(mapping.productId) !== String(productId)) fail('Mapping does not belong to this product', 409);
  return source;
}

// ── Variants (embedded; independent price/stock/status, stable id) ──────────
function parseVariant(body, { partial = false } = {}) {
  requireObject(body);
  assertNoSecretFields(body);
  const out = {};
  const set = (k, v) => { if (v !== undefined) out[k] = v; };
  if (body.variantId !== undefined) {
    if (typeof body.variantId !== 'string' || !/^[A-Za-z0-9][A-Za-z0-9._-]{0,63}$/.test(body.variantId)) fail('Invalid variantId');
    out.variantId = body.variantId;
  }
  set('name', partial ? optText(body.name, 'name', 160) : (body.name === undefined ? undefined : reqText(body.name, 'name', 160)));
  if (partial && out.name === '') fail('Invalid name');
  set('sku', optSku(body.sku, 'variant sku'));
  set('price', optMoney(body.price, 'variant price'));
  set('originalPrice', optMoney(body.originalPrice, 'variant originalPrice'));
  set('costPrice', optMoney(body.costPrice, 'variant costPrice'));
  set('stockCount', optInt(body.stockCount, 'variant stockCount', -1, 100000000));
  set('status', optEnum(body.status, VARIANT_STATUSES, 'variant status'));
  set('sortOrder', optInt(body.sortOrder, 'variant sortOrder', -1000000, 1000000));
  set('supplierMappingId', optId(body.supplierMappingId, 'variant supplierMappingId'));
  set('imageUrl', optUrl(body.imageUrl, 'variant imageUrl'));
  if (body.attributes !== undefined) {
    if (!isPlainObject(body.attributes) || JSON.stringify(body.attributes).length > 2000) fail('Invalid variant attributes');
    const attrs = {};
    for (const [k, v] of Object.entries(body.attributes)) {
      if (typeof v !== 'string' || k.length > 40 || v.length > 120) fail('Invalid variant attributes');
      attrs[k] = v;
    }
    out.attributes = attrs;
  }
  if (!partial) {
    if (!out.name) fail('Variant name is required');
    if (out.price === undefined || out.price === null) fail('Variant price is required');
    const defaults = { sku: null, originalPrice: null, costPrice: null, stockCount: -1, status: 'active', sortOrder: 0, supplierMappingId: null, imageUrl: null, attributes: {} };
    for (const [k, v] of Object.entries(defaults)) if (out[k] === undefined) out[k] = v;
  }
  if (out.originalPrice != null && out.price != null && out.originalPrice < out.price) fail('Variant originalPrice must not be below price');
  return out;
}

// Returns a NEW variants array; the parent product price/stock are never
// touched by variant operations. variantId is immutable once created.
function applyVariantChange(variants, change) {
  const list = Array.isArray(variants) ? variants.map((v) => ({ ...v })) : [];
  if (change.type === 'add') {
    const v = change.variant;
    if (!v.variantId) fail('variantId is required');
    if (list.some((x) => x.variantId === v.variantId)) fail('Variant id already exists on this product', 409);
    if (v.sku && list.some((x) => x.sku && x.sku.toLowerCase() === v.sku.toLowerCase())) fail('Variant sku already exists on this product', 409);
    list.push(v);
  } else if (change.type === 'update') {
    const i = list.findIndex((x) => x.variantId === change.variantId);
    if (i < 0) fail('Variant not found', 404);
    const patch = { ...change.patch };
    delete patch.variantId; // stable id
    if (patch.sku && list.some((x, j) => j !== i && x.sku && x.sku.toLowerCase() === patch.sku.toLowerCase())) {
      fail('Variant sku already exists on this product', 409);
    }
    list[i] = { ...list[i], ...patch, variantId: change.variantId };
  } else if (change.type === 'remove') {
    const i = list.findIndex((x) => x.variantId === change.variantId);
    if (i < 0) fail('Variant not found', 404);
    list.splice(i, 1);
  } else fail('Invalid variant change');
  return list.sort((a, b) => (a.sortOrder ?? 0) - (b.sortOrder ?? 0) || String(a.name).localeCompare(String(b.name)));
}

// ── Categories (catalogs) ───────────────────────────────────────────────────
function parseCategoryFields(body, { partial = false } = {}) {
  requireObject(body);
  assertNoSecretFields(body);
  const out = {};
  const set = (k, v) => { if (v !== undefined) out[k] = v; };
  set('name', partial ? optText(body.name, 'name', 100) : (body.name === undefined ? undefined : reqText(body.name, 'name', 100)));
  if (partial && out.name === '') fail('Invalid name');
  set('description', optText(body.description, 'description', 2000));
  set('emoji', optText(body.emoji, 'emoji', 16));
  set('icon', optText(body.icon, 'icon', 64));
  set('imageUrl', optUrl(body.imageUrl, 'imageUrl'));
  set('parentCategory', optId(body.parentCategory, 'parentCategory'));
  set('productClass', optEnum(body.productClass, PRODUCT_CLASSES, 'productClass', { nullable: true }));
  set('sortOrder', optInt(body.sortOrder, 'sortOrder', -1000000, 1000000));
  set('isActive', optBool(body.isActive, 'isActive'));
  if (!partial) {
    if (!out.name) fail('Category name is required');
    const defaults = { description: '', emoji: '', icon: '', imageUrl: null, parentCategory: null, productClass: null, sortOrder: 0, isActive: true };
    for (const [k, v] of Object.entries(defaults)) if (out[k] === undefined) out[k] = v;
  }
  return out;
}

// categories: [{ _id|id, parentCategory }] with string-comparable ids.
function wouldCreateCycle(categories, categoryId, newParentId) {
  if (!newParentId) return false;
  if (String(categoryId) === String(newParentId)) return true;
  const parentOf = new Map(categories.map((c) => [String(c._id ?? c.id), c.parentCategory ? String(c.parentCategory) : null]));
  let cur = String(newParentId);
  const seen = new Set();
  while (cur) {
    if (cur === String(categoryId)) return true;
    if (seen.has(cur)) return true; // pre-existing cycle: refuse to extend it
    seen.add(cur);
    cur = parentOf.get(cur) ?? null;
  }
  return false;
}
function descendantIds(categories, categoryId) {
  const children = new Map();
  for (const c of categories) {
    const p = c.parentCategory ? String(c.parentCategory) : null;
    if (p) { if (!children.has(p)) children.set(p, []); children.get(p).push(String(c._id ?? c.id)); }
  }
  const out = [];
  const queue = [...(children.get(String(categoryId)) ?? [])];
  const seen = new Set(queue);
  while (queue.length) {
    const id = queue.shift();
    out.push(id);
    for (const k of children.get(id) ?? []) if (!seen.has(k)) { seen.add(k); queue.push(k); }
  }
  return out;
}

// ── Library list query ──────────────────────────────────────────────────────
const escapeRegExp = (s) => String(s).replace(/[.*+?^${}()|[\]\\]/g, '\\$&');
const SORTS = {
  sortOrder: { sortOrder: 1, name: 1 }, name: { name: 1 }, '-name': { name: -1 },
  price: { finalPrice: 1 }, '-price': { finalPrice: -1 },
  createdAt: { createdAt: 1 }, '-createdAt': { createdAt: -1 },
  stock: { stockCount: 1 }, '-stock': { stockCount: -1 },
};
// query: plain object of strings. extraIds: product ids matched via supplier
// mappings / supplier names (resolved by the route); toId converts hex ids.
function buildProductListQuery(query = {}, { extraIds = [], toId = (v) => v } = {}) {
  const clauses = [];
  const search = String(query.search ?? '').trim().slice(0, 120);
  if (search) {
    const rx = { $regex: escapeRegExp(search), $options: 'i' };
    const or = [{ name: rx }, { sku: rx }, { category: rx }, { brand: rx }, { tags: rx }, { 'variants.sku': rx }, { 'variants.name': rx }];
    if (HEX24.test(search)) or.push({ _id: toId(search.toLowerCase()) });
    if (extraIds.length) or.push({ _id: { $in: extraIds } });
    clauses.push({ $or: or });
  }
  if (query.productClass) {
    if (query.productClass === 'none') clauses.push({ productClass: { $in: [null, undefined] } });
    else if (PRODUCT_CLASSES.includes(query.productClass)) clauses.push({ productClass: query.productClass });
    else fail('Invalid productClass filter');
  }
  if (query.source) {
    if (!PRODUCT_SOURCES.includes(query.source)) fail('Invalid source filter');
    // Legacy documents without productSource are OWN.
    clauses.push(query.source === 'OWN'
      ? { $or: [{ productSource: 'OWN' }, { productSource: { $exists: false } }, { productSource: null }] }
      : { productSource: query.source });
  }
  if (query.supplierId) {
    if (!HEX24.test(query.supplierId)) fail('Invalid supplierId filter');
    clauses.push({ supplierId: toId(query.supplierId.toLowerCase()) });
  }
  if (query.catalogId) {
    if (!HEX24.test(query.catalogId)) fail('Invalid catalogId filter');
    clauses.push({ catalogId: toId(query.catalogId.toLowerCase()) });
  }
  if (query.category) clauses.push({ category: String(query.category).slice(0, 100) });
  if (query.status) {
    if (!PRODUCT_STATUSES.includes(query.status)) fail('Invalid status filter');
    clauses.push({ status: query.status });
  }
  if (query.productType) {
    if (!PRODUCT_TYPES.includes(query.productType)) fail('Invalid productType filter');
    clauses.push({ productType: query.productType });
  }
  if (query.deliveryMode) {
    if (!DELIVERY_MODES.includes(query.deliveryMode)) fail('Invalid deliveryMode filter');
    clauses.push({ deliveryMode: query.deliveryMode });
  }
  if (query.stock) {
    if (query.stock === 'in') clauses.push({ $or: [{ stockCount: -1 }, { stockCount: { $gt: 0 } }] });
    else if (query.stock === 'out') clauses.push({ stockCount: 0 });
    else if (query.stock === 'unlimited') clauses.push({ stockCount: -1 });
    else if (query.stock === 'low') clauses.push({ $expr: { $and: [{ $gt: ['$stockCount', 0] }, { $lte: ['$stockCount', { $ifNull: ['$stockWarningThreshold', 5] }] }] } });
    else fail('Invalid stock filter');
  }
  if (query.hasVariants === 'true') clauses.push({ 'variants.0': { $exists: true } });
  else if (query.hasVariants === 'false') clauses.push({ $or: [{ variants: { $exists: false } }, { variants: { $size: 0 } }] });
  else if (query.hasVariants) fail('Invalid hasVariants filter');
  if (query.flag) {
    if (!MERCHANDISING_FLAGS.includes(query.flag)) fail('Invalid flag filter');
    clauses.push({ [query.flag]: true });
  }
  const sort = SORTS[query.sort ?? 'sortOrder'];
  if (!sort) fail('Invalid sort');
  const pageRaw = Number(query.page ?? 1);
  const page = Number.isSafeInteger(pageRaw) && pageRaw > 0 ? pageRaw : 1;
  const limitRaw = Number(query.limit ?? 24);
  const limit = Number.isSafeInteger(limitRaw) && limitRaw > 0 ? Math.min(limitRaw, 100) : 24;
  return { filter: clauses.length > 1 ? { $and: clauses } : clauses[0] ?? {}, sort, page, limit };
}

// ── Bulk ordering / flags ───────────────────────────────────────────────────
function parseBulkOrdering(body) {
  requireObject(body);
  assertNoSecretFields(body);
  if (!Array.isArray(body.items) || !body.items.length || body.items.length > 200) fail('items must be an array of 1-200 entries');
  const seen = new Set();
  return body.items.map((item) => {
    if (!isPlainObject(item)) fail('Invalid ordering item');
    const id = optId(item.id, 'id');
    if (!id) fail('Ordering item id is required');
    if (seen.has(id)) fail('Duplicate product id in ordering items', 409);
    seen.add(id);
    const set = {};
    const sortOrder = optInt(item.sortOrder, 'sortOrder', -1000000, 1000000);
    if (sortOrder !== undefined && sortOrder !== null) set.sortOrder = sortOrder;
    for (const f of MERCHANDISING_FLAGS) {
      const v = optBool(item[f], f);
      if (v !== undefined) set[f] = v;
    }
    if (!Object.keys(set).length) fail('Ordering item has no sortOrder or flags');
    return { id, set };
  });
}

function parseStockUpdate(body) {
  requireObject(body);
  assertNoSecretFields(body);
  const out = {};
  const stockCount = optInt(body.stockCount, 'stockCount', -1, 100000000);
  if (stockCount !== undefined && stockCount !== null) out.stockCount = stockCount;
  const supplierStockCount = optInt(body.supplierStockCount, 'supplierStockCount', -1, 100000000);
  if (supplierStockCount !== undefined) out.supplierStockCount = supplierStockCount;
  const status = optEnum(body.status, PRODUCT_STATUSES, 'status');
  if (status !== undefined) out.status = status;
  const availabilitySource = optEnum(body.availabilitySource, AVAILABILITY_SOURCES, 'availabilitySource');
  if (availabilitySource !== undefined) out.availabilitySource = availabilitySource;
  if (!Object.keys(out).length) fail('No stock fields to update');
  // Consistency is reported, never silently rewritten.
  const warnings = [];
  if (out.stockCount === 0 && out.status === 'active') warnings.push('stockCount is 0 but status stays active');
  if (out.stockCount > 0 && out.status === 'out_of_stock') warnings.push('stockCount is above 0 but status is out_of_stock');
  return { set: out, warnings };
}

// ── CSV ─────────────────────────────────────────────────────────────────────
function csvCell(v) {
  let s = v === null || v === undefined ? '' : Array.isArray(v) ? v.join('|') : String(v);
  if (/^[=+\-@\t\r]/.test(s)) s = `'${s}`; // spreadsheet formula injection guard
  return /[",\n\r]/.test(s) ? `"${s.replace(/"/g, '""')}"` : s;
}
function toCsv(rows, columns) {
  const lines = [columns.join(',')];
  for (const row of rows) lines.push(columns.map((c) => csvCell(row[c])).join(','));
  return `${lines.join('\r\n')}\r\n`;
}
// Minimal RFC 4180 parser: quoted cells, embedded commas/newlines, CRLF.
function parseCsv(text) {
  if (typeof text !== 'string' || !text.trim()) fail('CSV content is required');
  if (text.length > 512 * 1024) fail('CSV too large (max 512KB)');
  const rows = [];
  let row = []; let cell = ''; let quoted = false;
  const src = text.replace(/^\uFEFF/, '');
  for (let i = 0; i < src.length; i++) {
    const ch = src[i];
    if (quoted) {
      if (ch === '"' && src[i + 1] === '"') { cell += '"'; i++; }
      else if (ch === '"') quoted = false;
      else cell += ch;
    } else if (ch === '"') quoted = true;
    else if (ch === ',') { row.push(cell); cell = ''; }
    else if (ch === '\n' || ch === '\r') {
      if (ch === '\r' && src[i + 1] === '\n') i++;
      row.push(cell); cell = '';
      if (row.some((c) => c.trim() !== '')) rows.push(row);
      row = [];
    } else cell += ch;
  }
  if (quoted) fail('Malformed CSV: unterminated quote');
  row.push(cell);
  if (row.some((c) => c.trim() !== '')) rows.push(row);
  if (!rows.length) fail('CSV has no rows');
  const headers = rows[0].map((h) => h.trim());
  if (headers.some((h) => !h) || new Set(headers).size !== headers.length) fail('CSV header row is invalid');
  if (rows.length - 1 > 500) fail('CSV has too many rows (max 500)');
  return rows.slice(1).map((cells, i) => ({
    rowNumber: i + 2,
    values: Object.fromEntries(headers.map((h, j) => [h, (cells[j] ?? '').trim()])),
  }));
}

const IMPORT_COLUMNS = ['id', 'sku', 'name', 'category', 'brand', 'productClass', 'productSource', 'productType',
  'deliveryMode', 'status', 'finalPrice', 'originalPrice', 'costPrice', 'stockCount', 'sortOrder', 'tags', 'description'];
// Plans an import without writing. existing: [{_id, sku}]. mode 'create-only'
// (default) never overwrites; 'upsert' updates only rows whose id matches an
// existing product. Duplicates (in-file or against existing sku) are errors.
function planProductImport(parsedRows, existing = [], { mode = 'create-only' } = {}) {
  if (!['create-only', 'upsert'].includes(mode)) fail('Invalid import mode');
  const byId = new Map(existing.map((p) => [String(p._id), p]));
  const bySku = new Map(existing.filter((p) => p.sku).map((p) => [String(p.sku).toLowerCase(), p]));
  const seenSku = new Set(); const seenId = new Set();
  const creates = []; const updates = []; const errors = [];
  for (const { rowNumber, values } of parsedRows) {
    try {
      for (const k of Object.keys(values)) if (!IMPORT_COLUMNS.includes(k)) fail(`Unknown column "${k}"`);
      const body = { ...values };
      if (body.tags) body.tags = body.tags.split('|').map((t) => t.trim()).filter(Boolean);
      for (const k of Object.keys(body)) if (body[k] === '') delete body[k];
      const id = body.id; delete body.id;
      const fields = parseProductAdminFields(body, { partial: Boolean(id) });
      if (fields.productSource && fields.productSource !== 'OWN') {
        fail('Import only supports OWN products; use the product API for supplier-sourced products');
      }
      delete fields.variants;
      if (id) {
        if (!HEX24.test(id)) fail('Invalid id');
        if (seenId.has(id.toLowerCase())) fail('Duplicate id in file');
        seenId.add(id.toLowerCase());
        if (mode !== 'upsert') fail('Row has an id but mode is create-only (no silent overwrite)');
        if (!byId.has(id.toLowerCase())) fail('Id does not match an existing product');
      } else if (!fields.name || !fields.category || fields.finalPrice === undefined || fields.finalPrice === null) {
        fail('New rows require name, category and finalPrice');
      }
      if (fields.sku) {
        const key = fields.sku.toLowerCase();
        if (seenSku.has(key)) fail(`Duplicate sku "${fields.sku}" in file`);
        seenSku.add(key);
        const clash = bySku.get(key);
        if (clash && String(clash._id) !== String(id ?? '').toLowerCase()) fail(`Sku "${fields.sku}" already exists`);
      }
      if (id) updates.push({ rowNumber, id: id.toLowerCase(), fields });
      else creates.push({ rowNumber, fields });
    } catch (err) {
      errors.push({ rowNumber, error: err.message });
    }
  }
  return { mode, creates, updates, errors, summary: { total: parsedRows.length, create: creates.length, update: updates.length, error: errors.length } };
}

// ── Views / audit ───────────────────────────────────────────────────────────
function variantView(v, { includeCost = false } = {}) {
  const out = {
    variantId: v.variantId, name: v.name, sku: v.sku ?? null, price: v.price,
    originalPrice: v.originalPrice ?? null, stockCount: v.stockCount ?? -1,
    status: v.status ?? 'active', sortOrder: v.sortOrder ?? 0,
    supplierMappingId: v.supplierMappingId ? String(v.supplierMappingId) : null,
    imageUrl: v.imageUrl ?? null, attributes: v.attributes ?? {},
  };
  if (includeCost) out.costPrice = v.costPrice ?? null;
  return out;
}
// Allow-list admin view. Cost fields only with includeCost (MANAGER+ routes);
// this view is never used for public responses.
function adminProductView(p, { includeCost = false } = {}) {
  const out = {
    id: String(p._id), name: p.name, sku: p.sku ?? null, brand: p.brand ?? '',
    tags: p.tags ?? [], galleryImages: p.galleryImages ?? [],
    category: p.category, catalogId: p.catalogId ? String(p.catalogId) : null,
    region: p.region, emoji: p.emoji ?? '', description: p.description ?? '',
    imageUrl: p.imageUrl ?? null,
    productSource: resolveProductSource(p), productClass: p.productClass ?? null,
    productType: p.productType, deliveryMode: p.deliveryMode ?? 'Manual',
    supplierId: p.supplierId ? String(p.supplierId) : null,
    supplierMappingId: p.supplierMappingId ? String(p.supplierMappingId) : null,
    finalPrice: p.finalPrice, originalPrice: p.originalPrice ?? null,
    flashSalePrice: p.flashSalePrice ?? null,
    stockCount: p.stockCount, supplierStockCount: p.supplierStockCount ?? null,
    availabilitySource: p.availabilitySource ?? 'AUTO',
    stockWarningThreshold: p.stockWarningThreshold ?? 5,
    status: p.status ?? (p.isActive ? 'active' : 'hidden'), isActive: p.isActive !== false,
    sortOrder: p.sortOrder ?? 0,
    accountSource: p.accountSource ?? '', planDuration: p.planDuration ?? '',
    accountType: p.accountType ?? '', waitingTime: p.waitingTime ?? '',
    warrantyDays: p.warrantyDays ?? 0, warrantyNote: p.warrantyNote ?? '',
    maxQuantity: p.maxQuantity ?? null,
    variants: (Array.isArray(p.variants) ? p.variants : []).map((v) => variantView(v, { includeCost })),
    createdAt: p.createdAt ?? null, updatedAt: p.updatedAt ?? null,
  };
  for (const f of MERCHANDISING_FLAGS) out[f] = Boolean(p[f]);
  if (includeCost) { out.costPrice = p.costPrice ?? null; out.baseCost = p.baseCost ?? null; out.baseCurrency = p.baseCurrency ?? null; }
  return out;
}
function categoryView(c, productCount = null) {
  return {
    id: String(c._id), name: c.name, description: c.description ?? '', emoji: c.emoji ?? '',
    icon: c.icon ?? '', imageUrl: c.imageUrl ?? null,
    parentCategoryId: c.parentCategory ? String(c.parentCategory) : null,
    productClass: c.productClass ?? null, sortOrder: c.sortOrder ?? 0,
    isActive: c.isActive !== false, productCount,
    createdAt: c.createdAt ?? null, updatedAt: c.updatedAt ?? null,
  };
}
// Audit details must never carry secrets or bulk payloads.
function sanitizeAuditDetails(details, depth = 0) {
  if (depth > 4) return '[truncated]';
  if (Array.isArray(details)) return details.slice(0, 50).map((d) => sanitizeAuditDetails(d, depth + 1));
  if (isPlainObject(details)) {
    const out = {};
    for (const [k, v] of Object.entries(details)) {
      if (SECRET_KEY.test(k) && k !== 'credentialRef') continue;
      if (k === 'credentialRef') { out.hasCredentialRef = Boolean(v); continue; }
      out[k] = sanitizeAuditDetails(v, depth + 1);
    }
    return out;
  }
  if (typeof details === 'string') return details.slice(0, 500);
  return details;
}

module.exports = {
  MERCHANDISING_FLAGS, PRODUCT_STATUSES, VARIANT_STATUSES, AVAILABILITY_SOURCES, IMPORT_COLUMNS,
  assertNoSecretFields, parseProductAdminFields, validateSourceRequirements,
  parseVariant, applyVariantChange, parseCategoryFields, wouldCreateCycle, descendantIds,
  buildProductListQuery, parseBulkOrdering, parseStockUpdate,
  toCsv, parseCsv, planProductImport, adminProductView, variantView, categoryView, sanitizeAuditDetails,
};
