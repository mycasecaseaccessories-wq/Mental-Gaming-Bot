'use strict';
// Phase 4 Mini App shop: public (customer-facing) product shaping and query
// logic. Pure CommonJS, no DB access, so bot tests cover it and the API route
// stays thin. Everything here is an allow-list: cost, supplier, mapping and
// source fields on a product document can never reach a public response
// because they are simply never copied out.

const PRODUCT_CLASSES = ['GAME', 'DIGITAL'];
const PRODUCT_TYPES = ['DirectTopup', 'DigitalCode'];
const HEX24 = /^[a-f0-9]{24}$/i;
const fail = (message, status = 400) => { throw Object.assign(new Error(message), { status }); };
const escapeRegExp = (s) => String(s).replace(/[.*+?^${}()|[\]\\]/g, '\\$&');
const isPlainObject = (v) => Boolean(v) && typeof v === 'object' && !Array.isArray(v);
const text = (v) => (typeof v === 'string' ? v : '');
const num = (v) => (typeof v === 'number' && Number.isFinite(v) ? v : null);

// Image URLs are sanitized by the caller (the API drops Telegram file URLs
// that embed the bot token). Default: https URLs without credentials only.
function defaultSanitizeImageUrl(value) {
  if (typeof value !== 'string' || !value.trim()) return null;
  try {
    const u = new URL(value);
    if (u.protocol !== 'https:' || u.username || u.password) return null;
    // Telegram Bot API file URLs embed the bot token in the path.
    if (u.hostname.toLowerCase() === 'api.telegram.org' && u.pathname.startsWith('/file/bot')) return null;
    if (/(?:^|[/?#&=])bot\d{5,}:[A-Za-z0-9_-]{20,}(?=$|[/?#&=])/i.test(u.href)) return null;
    return u.href;
  } catch { return null; }
}

// A flash price only counts when it is a real discount inside its window:
// 0 < flash < final. Same rule the store API has always used.
function effectivePrice(p, now = Date.now()) {
  const flash = num(p && p.flashSalePrice);
  const final = num(p && p.finalPrice);
  if (
    flash !== null && flash > 0 && final !== null && flash < final &&
    p.flashSaleStart && p.flashSaleEnd &&
    new Date(p.flashSaleStart).getTime() <= now &&
    new Date(p.flashSaleEnd).getTime() >= now
  ) return flash;
  return p.finalPrice;
}

function productStatus(p) {
  return p.status ?? (p.isActive ? 'active' : 'hidden');
}

// Customer-facing availability, derived only from status + internal stock.
// Supplier-side availability is internal and never consulted here.
function publicAvailability(p) {
  const status = productStatus(p);
  if (status === 'coming_soon') return 'coming_soon';
  if (status === 'out_of_stock' || status === 'hidden') return 'out_of_stock';
  // Phase 6: variant stock is authoritative when variants exist — checkout
  // (resolveOrderVariant) lets a stocked variant sell when parent stock is
  // 0, so display must agree. Missing variant status = active (legacy).
  const variants = (Array.isArray(p.variants) ? p.variants : [])
    .filter((v) => v && v.variantId && v.status !== 'hidden');
  if (variants.length) {
    const anyIn = variants.some((v) => (v.status ?? 'active') === 'active'
      && (v.stockCount === -1 || v.stockCount > 0 || v.stockCount == null));
    if (anyIn) return 'in_stock';
    if (variants.every((v) => v.status === 'coming_soon')) return 'coming_soon';
    return 'out_of_stock';
  }
  if (!(p.stockCount === -1 || p.stockCount > 0)) return 'out_of_stock';
  return 'in_stock';
}

// Checkout field definitions are admin-authored config the Mini App renders;
// copy only the known keys so a stray stored field cannot leak.
function publicCheckoutFields(fields) {
  if (!Array.isArray(fields)) return null;
  return fields.filter(isPlainObject).map((f) => ({
    key: text(f.key),
    label: text(f.label),
    fieldType: ['text', 'number', 'email', 'textarea'].includes(f.fieldType) ? f.fieldType : 'text',
    required: f.required !== false,
    placeholder: text(f.placeholder),
    helpText: text(f.helpText),
    sortOrder: num(f.sortOrder) ?? 0,
  }));
}

function publicGallery(p, sanitize) {
  const raw = Array.isArray(p.galleryImages) ? p.galleryImages.slice(0, 20) : [];
  const out = [];
  for (const u of raw) {
    const safe = sanitize(u);
    if (safe && !out.includes(safe)) out.push(safe);
  }
  return out;
}

const visibleVariants = (p) =>
  (Array.isArray(p.variants) ? p.variants : []).filter((v) => isPlainObject(v) && v.status !== 'hidden');

// Customer-safe variant view (allow-list: no costPrice/supplierMappingId).
// Checkout accepts variantId since Phase 5; the backend re-validates
// price/stock server-side, so this view is presentation only.
function publicVariantView(v, { sanitizeImageUrl = defaultSanitizeImageUrl } = {}) {
  const attributes = {};
  if (isPlainObject(v.attributes)) {
    for (const [k, val] of Object.entries(v.attributes).slice(0, 20)) {
      if (typeof val === 'string') attributes[String(k).slice(0, 40)] = val.slice(0, 120);
    }
  }
  const original = num(v.originalPrice);
  return {
    variantId: text(v.variantId),
    name: text(v.name),
    sku: typeof v.sku === 'string' && v.sku ? v.sku : null,
    price: v.price,
    originalPrice: original !== null && original > v.price ? original : null,
    stockCount: num(v.stockCount) ?? -1,
    inStock: (v.status ?? 'active') === 'active' && (v.stockCount === -1 || v.stockCount > 0),
    status: v.status ?? 'active',
    sortOrder: num(v.sortOrder) ?? 0,
    imageUrl: sanitizeImageUrl(v.imageUrl ?? null),
    attributes,
  };
}

function publicVariantViews(p, opts = {}) {
  return visibleVariants(p)
    .map((v) => publicVariantView(v, opts))
    .sort((a, b) => a.sortOrder - b.sortOrder || a.name.localeCompare(b.name));
}

// The public product allow-list. Additive over the pre-Phase-4 shape: every
// field the old publicProduct returned keeps its name and meaning.
function publicProductView(p, { sanitizeImageUrl = defaultSanitizeImageUrl, now = Date.now() } = {}) {
  const effective = effectivePrice(p, now);
  const onSale = effective < p.finalPrice;
  const status = productStatus(p);
  const availability = publicAvailability(p);
  const original = num(p.originalPrice);
  const compareAt = Math.max(original ?? 0, num(p.finalPrice) ?? 0);
  const variants = visibleVariants(p);
  const variantPrices = variants.map((v) => num(v.price)).filter((v) => v !== null);
  return {
    id: String(p._id),
    name: p.name,
    category: p.category,
    region: p.region,
    productType: p.productType,
    price: p.finalPrice,
    effectivePrice: effective,
    onSale,
    flashSaleEnd: onSale ? p.flashSaleEnd : null,
    maxQuantity: p.maxQuantity ?? null,
    inStock: availability === 'in_stock',
    stockCount: p.stockCount,
    imageUrl: sanitizeImageUrl(p.imageUrl ?? null),
    description: p.description,
    accountSource: p.accountSource ?? '',
    planDuration: p.planDuration ?? '',
    accountType: p.accountType ?? '',
    warrantyDays: p.warrantyDays ?? 0,
    warrantyNote: p.warrantyNote ?? '',
    waitingTime: p.waitingTime ?? '',
    catalogId: p.catalogId ? String(p.catalogId) : null,
    sortOrder: p.sortOrder ?? 0,
    // List responses carry the product's own override (null = inherit);
    // the detail endpoint replaces this with the fully resolved config.
    checkoutFields: publicCheckoutFields(p.checkoutFieldsOverride ?? null),
    status,
    // ── Phase 4 additive fields ──
    productClass: PRODUCT_CLASSES.includes(p.productClass) ? p.productClass : null,
    brand: text(p.brand),
    emoji: text(p.emoji),
    sku: typeof p.sku === 'string' && p.sku ? p.sku : null,
    tags: (Array.isArray(p.tags) ? p.tags : []).filter((t) => typeof t === 'string').slice(0, 30),
    galleryImages: publicGallery(p, sanitizeImageUrl),
    originalPrice: original !== null && original > p.finalPrice ? original : null,
    discountPct: compareAt > effective && compareAt > 0
      ? Math.round((1 - effective / compareAt) * 100)
      : null,
    availability,
    isFeatured: Boolean(p.isFeatured),
    isPopular: Boolean(p.isPopular),
    isBestSeller: Boolean(p.isBestSeller),
    isNewArrival: Boolean(p.isNewArrival),
    isSpecialOffer: Boolean(p.isSpecialOffer),
    hasVariants: variants.length > 0,
    variantCount: variants.length,
    priceFrom: variantPrices.length ? Math.min(...variantPrices) : null,
    createdAt: p.createdAt ?? null,
    updatedAt: p.updatedAt ?? null,
  };
}

// Public catalog (category/subcategory) allow-list.
function publicCatalogView(c, { sanitizeImageUrl = defaultSanitizeImageUrl, productCount = 0, totalProductCount } = {}) {
  const out = {
    id: String(c._id),
    name: c.name,
    description: text(c.description),
    emoji: text(c.emoji),
    icon: text(c.icon),
    imageUrl: sanitizeImageUrl(c.imageUrl ?? null),
    sortOrder: c.sortOrder ?? 0,
    parentCategoryId: c.parentCategory ? String(c.parentCategory) : null,
    productClass: PRODUCT_CLASSES.includes(c.productClass) ? c.productClass : null,
    checkoutFields: publicCheckoutFields(c.checkoutFields) ?? [],
    productCount,
  };
  if (totalProductCount !== undefined) out.totalProductCount = totalProductCount;
  return out;
}

// ── Featured sections ───────────────────────────────────────────────────────
// Backed only by the Phase 3 merchandising flags (and the live flash-sale
// window). A section with nothing flagged is an empty array, never filled
// with invented picks. Order-derived trending stays on GET /popular.
const PUBLIC_SECTIONS = [
  { key: 'flashSale', field: null },
  { key: 'featured', field: 'isFeatured' },
  { key: 'popular', field: 'isPopular' },
  { key: 'bestSeller', field: 'isBestSeller' },
  { key: 'newArrival', field: 'isNewArrival' },
  { key: 'specialOffer', field: 'isSpecialOffer' },
];
const SECTION_BY_NAME = new Map();
for (const s of PUBLIC_SECTIONS) {
  SECTION_BY_NAME.set(s.key, s);
  if (s.field) SECTION_BY_NAME.set(s.field, s);
}

function flashSaleClause(now = new Date()) {
  return {
    flashSalePrice: { $gt: 0 },
    flashSaleStart: { $lte: now },
    flashSaleEnd: { $gte: now },
    $expr: { $lt: ['$flashSalePrice', '$finalPrice'] },
  };
}

function sectionClause(name, now = new Date()) {
  const section = SECTION_BY_NAME.get(name);
  if (!section) fail(`Invalid section filter: ${String(name).slice(0, 40)}`);
  return section.field ? { [section.field]: true } : flashSaleClause(now);
}

// ── Public product list query ───────────────────────────────────────────────
const PUBLIC_SORTS = {
  // Legacy default, unchanged: category, then name.
  default: { category: 1, name: 1, _id: 1 },
  sortOrder: { sortOrder: 1, name: 1, _id: 1 }, // admin order
  admin: { sortOrder: 1, name: 1, _id: 1 },
  newest: { createdAt: -1, _id: -1 },
  oldest: { createdAt: 1, _id: 1 },
  price_asc: { finalPrice: 1, _id: 1 },
  priceAsc: { finalPrice: 1, _id: 1 },
  price: { finalPrice: 1, _id: 1 },
  price_desc: { finalPrice: -1, _id: 1 },
  priceDesc: { finalPrice: -1, _id: 1 },
  '-price': { finalPrice: -1, _id: 1 },
  name: { name: 1, _id: 1 },
  name_desc: { name: -1, _id: 1 },
  '-name': { name: -1, _id: 1 },
};

// query: plain object of strings (req.query). Options:
//  - toId(hex) converts a validated id for the driver in use.
//  - catalogMatch {ids, names}: route-resolved catalog/subcategory scope
//    (ids already include descendants when requested; names cover legacy
//    products that carry only the category string). When omitted, a raw
//    catalogId/subcategoryId param is validated and matched exactly.
//  - searchCatalogIds: catalog ids whose name matched the search term, so
//    searching a category/subcategory name finds its products.
//  - now: clock for the flash-sale window.
// Invalid values for the new enum/range filters throw {status:400}; legacy
// params (sort/page/limit/inStock) keep their lenient fallback behaviour.
function buildPublicProductQuery(query = {}, { toId = (v) => v, catalogMatch = null, searchCatalogIds = [], now = new Date() } = {}) {
  const clauses = [{ isActive: true, status: { $nin: ['hidden'] } }];
  const q = (k) => (typeof query[k] === 'string' && query[k] !== '' ? query[k] : undefined);

  const search = q('search')?.trim().slice(0, 80);
  if (search) {
    const rx = { $regex: escapeRegExp(search), $options: 'i' };
    const or = [{ name: rx }, { category: rx }, { brand: rx }, { tags: rx }, { region: rx }];
    if (searchCatalogIds.length) or.push({ catalogId: { $in: searchCatalogIds } });
    clauses.push({ $or: or });
  }

  const productClass = q('productClass') ?? q('class');
  if (productClass !== undefined) {
    if (!PRODUCT_CLASSES.includes(productClass)) fail('Invalid productClass filter');
    clauses.push({ productClass });
  }

  if (catalogMatch) {
    const or = [{ catalogId: { $in: catalogMatch.ids } }];
    if (catalogMatch.names?.length) {
      or.push({ catalogId: { $in: [null, undefined] }, category: { $in: catalogMatch.names } });
    }
    clauses.push({ $or: or });
  } else {
    const catalogId = q('catalogId') ?? q('subcategoryId');
    if (catalogId !== undefined) {
      if (!HEX24.test(catalogId)) fail('Bad catalog id');
      clauses.push({ catalogId: toId(catalogId.toLowerCase()) });
    }
  }

  const category = q('category');
  if (category !== undefined) clauses.push({ category: category.slice(0, 100) });

  for (const key of ['brand', 'region']) {
    const v = q(key)?.trim().slice(0, 100);
    if (v) clauses.push({ [key]: { $regex: `^${escapeRegExp(v)}$`, $options: 'i' } });
  }

  const productType = q('productType');
  if (productType !== undefined) {
    if (!PRODUCT_TYPES.includes(productType)) fail('Invalid productType filter');
    clauses.push({ productType });
  }

  const priceBound = (key) => {
    const v = q(key);
    if (v === undefined) return undefined;
    const n = Number(v);
    if (!Number.isFinite(n) || n < 0) fail(`Invalid ${key} filter`);
    return n;
  };
  const minPrice = priceBound('minPrice');
  const maxPrice = priceBound('maxPrice');
  if (minPrice !== undefined && maxPrice !== undefined && minPrice > maxPrice) {
    fail('minPrice must not exceed maxPrice');
  }
  if (minPrice !== undefined || maxPrice !== undefined) {
    const range = {};
    if (minPrice !== undefined) range.$gte = minPrice;
    if (maxPrice !== undefined) range.$lte = maxPrice;
    clauses.push({ finalPrice: range });
  }

  const inStockClause = () => [
    { status: { $nin: ['hidden', 'out_of_stock', 'coming_soon'] } },
    { $or: [{ stockCount: -1 }, { stockCount: { $gt: 0 } }] },
  ];
  const availability = q('availability');
  if (availability !== undefined && availability !== 'all') {
    if (availability === 'in_stock') clauses.push(...inStockClause());
    else if (availability === 'coming_soon') clauses.push({ status: 'coming_soon' });
    else if (availability === 'out_of_stock') {
      clauses.push(
        { status: { $nin: ['hidden', 'coming_soon'] } },
        { $or: [{ status: 'out_of_stock' }, { stockCount: 0 }] },
      );
    } else fail('Invalid availability filter');
  }
  if (query.inStock === '1' || query.inStock === 'true') clauses.push(...inStockClause());

  const section = q('section') ?? q('flag');
  if (section !== undefined) clauses.push(sectionClause(section, now));

  const sort = PUBLIC_SORTS[q('sort')] ?? PUBLIC_SORTS.default;
  const pageRaw = Number(query.page);
  const page = Number.isInteger(pageRaw) && pageRaw >= 1 ? pageRaw : 1;
  const limitRaw = Number(query.limit);
  const limit = Number.isInteger(limitRaw) && limitRaw >= 1 ? Math.min(200, limitRaw) : 200;

  return {
    filter: clauses.length > 1 ? { $and: clauses } : clauses[0],
    sort: { ...sort },
    page,
    limit,
  };
}

module.exports = {
  PUBLIC_SECTIONS, PUBLIC_SORTS,
  defaultSanitizeImageUrl, effectivePrice, publicAvailability,
  publicCheckoutFields, publicVariantView, publicVariantViews,
  publicProductView, publicCatalogView,
  flashSaleClause, sectionClause, buildPublicProductQuery,
};
