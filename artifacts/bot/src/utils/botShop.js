/**
 * Phase 5 Telegram Bot Shop — pure UI/navigation helpers.
 *
 * No DB, no Telegraf handlers here: every function takes plain product /
 * catalog objects (lean docs work) and returns plain data, so the shop
 * presentation rules are unit-testable without Mongo or Telegram.
 *
 * Customer-safety rules enforced here:
 *  - Product messages are built from an allow-list of customer fields only.
 *    Supplier cost / credentials / mapping ids / admin notes can never leak,
 *    because they are simply never read.
 *  - Discount / original price is shown only when it is real
 *    (original or flash price genuinely above the selling price).
 *  - Hidden / inactive products are not visible; out-of-stock and
 *    coming-soon products are visible but never purchasable.
 *  - All customer text is HTML-escaped before it enters a message.
 *  - Callback payloads are compact (< 64 bytes, Telegram's limit) and carry
 *    only ids / page numbers — never names or prices.
 */

const PAGE_SIZE = 10;
const CAPTION_LIMIT = 1024; // Telegram photo caption limit
const TEXT_LIMIT = 4096; // Telegram message text limit
const MAX_QUERY_LENGTH = 80;

const CLASSES = {
  GAME: { code: 'G', emoji: '🎮', labelEn: 'Game Products', labelMm: 'ဂိမ်းပစ္စည်းများ', route: '/game' },
  DIGITAL: { code: 'D', emoji: '💻', labelEn: 'Digital Products', labelMm: 'Digital ပစ္စည်းများ', route: '/digital' },
};
const CLASS_BY_CODE = { G: 'GAME', D: 'DIGITAL' };

// ── Escaping ────────────────────────────────────────────────────────────────

function escapeHtml(value = '') {
  return String(value ?? '')
    .replace(/&/g, '&amp;')
    .replace(/</g, '&lt;')
    .replace(/>/g, '&gt;')
    .replace(/"/g, '&quot;');
}

function escapeMarkdown(value = '') {
  return String(value ?? '').replace(/([\\_*`[\]()~>#+\-=|{}.!])/g, '\\$1');
}

function escapeRegex(str = '') {
  return String(str).replace(/[.*+?^${}()|[\]\\]/g, '\\$&');
}

// ── Availability ────────────────────────────────────────────────────────────

/**
 * Customer-facing availability, mirroring lib/product-core publicAvailability:
 * status + internal stock only (supplier availability is never consulted).
 * Returns 'hidden' | 'coming_soon' | 'out_of_stock' | 'in_stock'.
 */
function availability(item = {}) {
  if (!item || item.isActive === false || item.status === 'hidden') return 'hidden';
  if (item.status === 'coming_soon') return 'coming_soon';
  if (item.status === 'out_of_stock') return 'out_of_stock';
  // Phase 6: mirror publicAvailability — variant stock authoritative when
  // variants exist (parent stock 0 must not block a stocked variant).
  const variants = (Array.isArray(item.variants) ? item.variants : [])
    .filter((v) => v && v.variantId && v.status !== 'hidden');
  if (variants.length) {
    const anyIn = variants.some((v) => (v.status ?? 'active') === 'active'
      && (v.stockCount === -1 || Number(v.stockCount) > 0 || v.stockCount == null));
    if (anyIn) return 'in_stock';
    if (variants.every((v) => v.status === 'coming_soon')) return 'coming_soon';
    return 'out_of_stock';
  }
  const stock = item.stockCount;
  if (stock === -1 || Number(stock) > 0) return 'in_stock';
  return 'out_of_stock';
}

function isVisible(item = {}) {
  return availability(item) !== 'hidden';
}

function isPurchasable(item = {}) {
  return availability(item) === 'in_stock';
}

const AVAILABILITY_LABEL = {
  in_stock: { icon: '✅', en: 'In stock', mm: 'ပစ္စည်းရှိသည်' },
  out_of_stock: { icon: '📦', en: 'Out of stock', mm: 'ပစ္စည်းကုန်နေသည်' },
  coming_soon: { icon: '🔜', en: 'Coming soon', mm: 'မကြာမီလာမည်' },
  hidden: { icon: '🚫', en: 'Unavailable', mm: 'မရရှိနိုင်ပါ' },
};

function availabilityLabel(state, lang = 'en') {
  const l = AVAILABILITY_LABEL[state] || AVAILABILITY_LABEL.hidden;
  return lang === 'mm' ? `${l.icon} ${l.mm} (${l.en})` : `${l.icon} ${l.en}`;
}

// ── Pricing (display only; checkout pricing is untouched) ───────────────────

/** Flash-aware effective price: flash counts only when 0 < flash < final
 *  and now is inside the flash window (same rule as shop.js / the API). */
function effectivePrice(product = {}, now = new Date()) {
  const finalPrice = Number(product.finalPrice) || 0;
  const flash = Number(product.flashSalePrice);
  const start = product.flashSaleStart ? new Date(product.flashSaleStart) : null;
  const end = product.flashSaleEnd ? new Date(product.flashSaleEnd) : null;
  const isFlashSale = flash > 0 && flash < finalPrice
    && start && end && !Number.isNaN(start.getTime()) && !Number.isNaN(end.getTime())
    && now >= start && now <= end;
  return { price: isFlashSale ? flash : finalPrice, isFlashSale: Boolean(isFlashSale) };
}

/**
 * Real discount only. Compare-at is the higher of originalPrice / finalPrice,
 * shown only when genuinely above the price the customer pays.
 * Returns { price, compareAt|null, discountPct|null, isFlashSale }.
 */
function priceView(product = {}, now = new Date()) {
  const eff = effectivePrice(product, now);
  const compareAt = Math.max(Number(product.originalPrice) || 0, Number(product.finalPrice) || 0);
  const hasDiscount = eff.price > 0 && compareAt > eff.price;
  return {
    price: eff.price,
    isFlashSale: eff.isFlashSale,
    compareAt: hasDiscount ? compareAt : null,
    discountPct: hasDiscount ? Math.round(((compareAt - eff.price) / compareAt) * 100) : null,
  };
}

function variantPriceView(variant = {}) {
  const price = Number(variant.price) || 0;
  const original = Number(variant.originalPrice) || 0;
  const hasDiscount = price > 0 && original > price;
  return {
    price,
    isFlashSale: false,
    compareAt: hasDiscount ? original : null,
    discountPct: hasDiscount ? Math.round(((original - price) / original) * 100) : null,
  };
}

function formatKs(amount) {
  return `${Number(amount || 0).toLocaleString('en-US')} KS`;
}

// ── Variants ────────────────────────────────────────────────────────────────

/** Visible variants in admin order. Hidden variants never reach customers. */
function visibleVariants(product = {}) {
  return (Array.isArray(product.variants) ? product.variants : [])
    .filter((v) => v && v.variantId && v.status !== 'hidden')
    .slice()
    .sort((a, b) => (Number(a.sortOrder) || 0) - (Number(b.sortOrder) || 0)
      || String(a.name || '').localeCompare(String(b.name || '')));
}

/**
 * variantId can be up to 64 chars, too long for a callback next to a 24-char
 * product id. Buttons carry a short stable hash of the variantId instead;
 * the handler re-loads the product and matches the hash, so a renamed /
 * reordered / deleted variant resolves to a friendly "no longer available"
 * instead of silently selecting the wrong variant.
 */
function variantHash(variantId) {
  let h = 0x811c9dc5;
  const s = String(variantId || '');
  for (let i = 0; i < s.length; i += 1) {
    h ^= s.charCodeAt(i);
    h = Math.imul(h, 0x01000193) >>> 0;
  }
  return h.toString(16).padStart(8, '0');
}

function findVariantByHash(product, hash) {
  if (!/^[a-f0-9]{8}$/i.test(String(hash || ''))) return null;
  return visibleVariants(product).find((v) => variantHash(v.variantId) === String(hash).toLowerCase()) || null;
}

/**
 * Validate a variant selection against the live product.
 * Returns { ok:true, variant } or { ok:false, reason } where reason is
 * 'not_found' | 'out_of_stock' | 'coming_soon' | 'hidden'.
 */
function validateVariantSelection(product, hash) {
  if (!product || !isVisible(product)) return { ok: false, reason: 'hidden' };
  const variant = findVariantByHash(product, hash);
  if (!variant) return { ok: false, reason: 'not_found' };
  const state = availability(variant);
  if (state !== 'in_stock') return { ok: false, reason: state };
  // Parent status gates variant sales; parent stockCount does not (variant
  // stock is authoritative, matching checkout resolveOrderVariant).
  if (product.status === 'coming_soon' || product.status === 'out_of_stock') {
    return { ok: false, reason: product.status };
  }
  return { ok: true, variant };
}

function variantButtonLabel(variant, lang = 'en') {
  const state = availability(variant);
  const icon = AVAILABILITY_LABEL[state].icon;
  const pv = variantPriceView(variant);
  const priceLabel = pv.price ? ` · ${formatKs(pv.price)}` : '';
  const name = String(variant.name || 'Variant');
  const trimmed = name.length > 34 ? `${name.slice(0, 33)}…` : name;
  return `${icon} ${trimmed}${priceLabel}`;
}

// ── Callback payloads (compact, ids only) ───────────────────────────────────
// bs:cls:G|D                  class root
// bs:all:G|D:<page>           all products of a class
// bs:cat:G|D:<catalogId>:<page>
// bs:var:<productId>:<hash>   variant selection
// bs:srch:<page>              search pagination (query lives in session)
// bs:cancel                   cancel search prompt

const OBJECT_ID_RE = /^[a-f0-9]{24}$/i;

function isObjectId(value) {
  return OBJECT_ID_RE.test(String(value || ''));
}

function classCallback(productClass) {
  const cls = CLASSES[productClass];
  return cls ? `bs:cls:${cls.code}` : null;
}

function allCallback(productClass, page = 1) {
  const cls = CLASSES[productClass];
  return cls ? `bs:all:${cls.code}:${clampPage(page)}` : null;
}

function catalogCallback(productClass, catalogId, page = 1) {
  const cls = CLASSES[productClass];
  if (!cls || !isObjectId(catalogId)) return null;
  return `bs:cat:${cls.code}:${catalogId}:${clampPage(page)}`;
}

function variantCallback(productId, variant) {
  if (!isObjectId(productId) || !variant?.variantId) return null;
  return `bs:var:${productId}:${variantHash(variant.variantId)}`;
}

function searchPageCallback(page = 1) {
  return `bs:srch:${clampPage(page)}`;
}

function clampPage(page) {
  const n = Math.floor(Number(page));
  return Number.isFinite(n) && n > 0 ? Math.min(n, 9999) : 1;
}

/** Parse a bs:* callback. Returns null for anything malformed / stale-shaped. */
function parseBotShopCallback(data) {
  const parts = String(data || '').split(':');
  if (parts[0] !== 'bs') return null;
  const kind = parts[1];
  if (kind === 'cancel' && parts.length === 2) return { kind: 'cancel' };
  if (kind === 'cls' && CLASS_BY_CODE[parts[2]] && parts.length === 3) {
    return { kind: 'class', productClass: CLASS_BY_CODE[parts[2]] };
  }
  if (kind === 'all' && CLASS_BY_CODE[parts[2]] && parts.length === 4) {
    return { kind: 'all', productClass: CLASS_BY_CODE[parts[2]], page: clampPage(parts[3]) };
  }
  if (kind === 'cat' && CLASS_BY_CODE[parts[2]] && isObjectId(parts[3]) && parts.length === 5) {
    return { kind: 'catalog', productClass: CLASS_BY_CODE[parts[2]], catalogId: parts[3], page: clampPage(parts[4]) };
  }
  if (kind === 'var' && isObjectId(parts[2]) && /^[a-f0-9]{8}$/i.test(parts[3] || '') && parts.length === 4) {
    return { kind: 'variant', productId: parts[2], variantHash: parts[3].toLowerCase() };
  }
  if (kind === 'srch' && parts.length === 3) {
    return { kind: 'search', page: clampPage(parts[2]) };
  }
  return null;
}

function callbackBytes(data) {
  return Buffer.byteLength(String(data || ''), 'utf8');
}

// ── Sorting / pagination ────────────────────────────────────────────────────

/** Admin sortOrder first (then name); non-purchasable products sink last,
 *  matching the existing catalog view and the Mini App default sort. */
function sortProducts(products = []) {
  return [...products].filter(isVisible).sort((a, b) => {
    const stockDiff = Number(isPurchasable(b)) - Number(isPurchasable(a));
    if (stockDiff) return stockDiff;
    const orderDiff = (Number(a.sortOrder) || 0) - (Number(b.sortOrder) || 0);
    if (orderDiff) return orderDiff;
    return String(a.name || '').localeCompare(String(b.name || ''));
  });
}

function paginate(items = [], page = 1, pageSize = PAGE_SIZE) {
  const size = Math.max(1, Math.floor(pageSize) || PAGE_SIZE);
  const total = items.length;
  const totalPages = Math.max(1, Math.ceil(total / size));
  const safePage = Math.min(clampPage(page), totalPages);
  return {
    items: items.slice((safePage - 1) * size, safePage * size),
    total,
    totalPages,
    page: safePage,
    pageSize: size,
    hasPrev: safePage > 1,
    hasNext: safePage < totalPages,
  };
}

/** Prev / Page x/y / Next button specs for a callback builder (page) => data. */
function paginationRow(view, buildCallback) {
  if (!view || view.totalPages <= 1) return null;
  const row = [];
  if (view.hasPrev) row.push({ text: '⬅ Prev', callback: buildCallback(view.page - 1) });
  row.push({ text: `Page ${view.page}/${view.totalPages}`, callback: buildCallback(view.page) });
  if (view.hasNext) row.push({ text: 'Next ➡', callback: buildCallback(view.page + 1) });
  return row;
}

// ── Mini App deep links ─────────────────────────────────────────────────────

const DEFAULT_MINI_APP_URL = 'https://mental-gaming-store.vercel.app/';

/** Existing WebApp URL resolver (same precedence /start has always used):
 *  DB override → MINI_APP_URL → production .replit.app domain → default. */
function resolveMiniAppBaseUrl(status) {
  if (status?.miniAppButtonUrl) return status.miniAppButtonUrl;
  const explicit = process.env.MINI_APP_URL;
  if (explicit) return explicit;
  const domains = process.env.REPLIT_DOMAINS || '';
  const prodDomain = domains.split(',').map((d) => d.trim()).find((d) => d.endsWith('.replit.app'));
  if (prodDomain) return `https://${prodDomain}/`;
  return DEFAULT_MINI_APP_URL;
}

/** Append a Phase 4 Mini App route (/game, /digital, /search, /products/:id)
 *  to the existing base URL. Returns null for a non-http(s) base. */
function miniAppUrl(baseUrl, route = '/') {
  try {
    const url = new URL(String(baseUrl || DEFAULT_MINI_APP_URL));
    if (!/^https?:$/.test(url.protocol)) return null;
    const cleanRoute = `/${String(route || '/').replace(/^\/+/, '')}`;
    url.pathname = `${url.pathname.replace(/\/+$/, '')}${cleanRoute === '/' ? '/' : cleanRoute}`;
    url.hash = '';
    return url.toString();
  } catch (_) {
    return null;
  }
}

function miniAppProductUrl(baseUrl, productId) {
  if (!isObjectId(productId)) return null;
  return miniAppUrl(baseUrl, `/products/${productId}`);
}

// ── Search helpers ──────────────────────────────────────────────────────────

function normalizeQuery(raw) {
  return String(raw || '').trim().replace(/\s+/g, ' ').slice(0, MAX_QUERY_LENGTH);
}

const CANCEL_WORDS = new Set(['cancel', '/cancel', 'ပယ်ဖျက်', 'မရှာတော့ဘူး', 'stop']);

function isCancelText(raw) {
  return CANCEL_WORDS.has(normalizeQuery(raw).toLowerCase());
}

/** Case-insensitive substring match across customer fields (Burmese queries
 *  work as plain substrings). Used to re-rank DB candidates in memory. */
function matchesQuery(product = {}, query = '') {
  const q = normalizeQuery(query).toLowerCase();
  if (!q) return false;
  const fields = [product.name, product.category, product.brand, product.region,
    ...(Array.isArray(product.tags) ? product.tags : [])];
  return fields.some((f) => String(f || '').toLowerCase().includes(q));
}

/** Mongo filter for search: escaped regex over customer fields only. */
function searchFilter(query) {
  const regex = { $regex: escapeRegex(normalizeQuery(query)), $options: 'i' };
  return {
    $or: [{ name: regex }, { category: regex }, { brand: regex }, { region: regex }, { tags: regex }],
    isActive: true,
    status: { $nin: ['hidden'] },
  };
}

// ── Product message builder ─────────────────────────────────────────────────

const FIELD_LABELS = {
  category: ['Category', 'အမျိုးအစား'],
  region: ['Region', 'Region'],
  price: ['Price', 'စျေးနှုန်း'],
  availability: ['Availability', 'ရရှိနိုင်မှု'],
  duration: ['Duration', 'ကြာချိန်'],
  accountType: ['Account type', 'အကောင့်အမျိုးအစား'],
  warranty: ['Warranty', 'အာမခံ'],
  delivery: ['Delivery', 'ပို့ဆောင်ချိန်'],
};

function fieldLabel(key, lang) {
  const [en, mm] = FIELD_LABELS[key] || [key, key];
  if (lang === 'mm' && mm !== en) return `${mm} / ${en}`;
  return en;
}

function safePhotoUrl(product = {}) {
  const candidates = [product.imageUrl, ...(Array.isArray(product.galleryImages) ? product.galleryImages : [])];
  for (const c of candidates) {
    const value = String(c || '').trim();
    if (/^https?:\/\//i.test(value)) return value;
    // Telegram file_id style values are also sendable as-is.
    if (value && !/\s/.test(value) && value.length > 20) return value;
  }
  return null;
}

function truncateText(text, limit) {
  const s = String(text || '');
  if (s.length <= limit) return s;
  return `${s.slice(0, Math.max(0, limit - 1)).trimEnd()}…`;
}

/**
 * Build the customer product card.
 *
 * Allow-list only: name, category/brand, description, price (+ real
 * compare-at/discount), availability, region, duration, account type/source,
 * warranty, delivery estimate. Supplier cost, credentials, mapping ids and
 * admin notes are never read, so they cannot leak.
 *
 * Returns { text, photo, parseMode:'HTML', availability, purchasable,
 *           variants, buttonRows } where buttonRows are plain specs
 * ({text, callback|url|webApp}) the caller converts to Markup and extends
 * with Share/Back rows. `photo` is null when there is no usable image —
 * the caller then sends `text` as a plain message (text fallback).
 */
function buildProductMessage(product = {}, { lang = 'en', miniAppBaseUrl = null, now = new Date() } = {}) {
  const state = availability(product);
  const purchasable = state === 'in_stock';
  const pv = priceView(product, now);
  const variants = visibleVariants(product);
  const photo = safePhotoUrl(product);

  const lines = [];
  const emoji = String(product.emoji || '').trim();
  lines.push(`${emoji ? `${escapeHtml(emoji)} ` : ''}<b>${escapeHtml(product.name || 'Product')}</b>`);

  const categoryLine = [product.brand, product.category].map((v) => String(v || '').trim()).filter(Boolean).join(' · ');
  if (categoryLine) lines.push(`📂 ${fieldLabel('category', lang)}: ${escapeHtml(categoryLine)}`);
  if (product.region) lines.push(`🌍 ${fieldLabel('region', lang)}: ${escapeHtml(product.region)}`);

  if (pv.price > 0) {
    let priceLine = `💰 ${fieldLabel('price', lang)}: <b>${formatKs(pv.price)}</b>`;
    if (pv.compareAt) priceLine += ` <s>${formatKs(pv.compareAt)}</s>`;
    if (pv.discountPct) priceLine += ` (-${pv.discountPct}%)`;
    if (pv.isFlashSale) priceLine += ' 🔥';
    lines.push(priceLine);
  }

  lines.push(`📦 ${fieldLabel('availability', lang)}: ${availabilityLabel(state, lang)}`);
  if (product.planDuration) lines.push(`🗓 ${fieldLabel('duration', lang)}: ${escapeHtml(product.planDuration)}`);
  const accountLine = [product.accountType, product.accountSource].map((v) => String(v || '').trim()).filter(Boolean).join(' · ');
  if (accountLine) lines.push(`👤 ${fieldLabel('accountType', lang)}: ${escapeHtml(accountLine)}`);
  if (product.warrantyNote) lines.push(`🛡 ${fieldLabel('warranty', lang)}: ${escapeHtml(product.warrantyNote)}`);
  else if (Number(product.warrantyDays) > 0) lines.push(`🛡 ${fieldLabel('warranty', lang)}: ${Number(product.warrantyDays)} days`);
  if (product.waitingTime) lines.push(`⏱ ${fieldLabel('delivery', lang)}: ${escapeHtml(product.waitingTime)}`);
  if (product.description) lines.push('', `📝 ${escapeHtml(product.description)}`);

  if (variants.length) {
    lines.push('', lang === 'mm'
      ? '👇 Variant ရွေးပါ (Select a variant):'
      : '👇 Select a variant / Variant ရွေးပါ:');
  }

  const limit = photo ? CAPTION_LIMIT : TEXT_LIMIT;
  const text = truncateText(lines.join('\n'), limit);

  const buttonRows = [];
  if (variants.length) {
    for (const variant of variants) {
      const vState = availability(variant);
      if (purchasable && vState === 'in_stock') {
        buttonRows.push([{ text: variantButtonLabel(variant, lang), callback: variantCallback(product._id, variant), style: 'success' }]);
      } else if (vState === 'coming_soon' || state === 'coming_soon') {
        buttonRows.push([{ text: variantButtonLabel(variant, lang), callback: 'shop_coming_soon', style: 'primary' }]);
      } else {
        buttonRows.push([{ text: variantButtonLabel(variant, lang), callback: 'shop_out_of_stock', style: 'danger' }]);
      }
    }
  } else if (state === 'coming_soon') {
    buttonRows.push([{ text: '🔜 Coming Soon / မကြာမီလာမည်', callback: 'shop_coming_soon', style: 'primary' }]);
  } else if (purchasable) {
    buttonRows.push([{ text: lang === 'mm' ? '🛒 ဝယ်ယူမည် (Buy Now)' : '🛒 Buy Now / ဝယ်ယူမည်', callback: `order_start:${product._id}`, style: 'success' }]);
  } else if (state !== 'hidden') {
    buttonRows.push([{ text: '📦 Out of Stock / ပစ္စည်းကုန်နေသည်', callback: 'shop_out_of_stock', style: 'danger' }]);
  }

  if (miniAppBaseUrl) {
    const url = miniAppProductUrl(miniAppBaseUrl, product._id);
    if (url) buttonRows.push([{ text: '🛍 Open in Mini App', webApp: url }]);
  }

  // Sanitized variant view: cost / supplier mapping never leave this builder.
  const publicVariants = variants.map((v) => ({
    variantId: v.variantId,
    name: v.name,
    price: Number(v.price) || 0,
    originalPrice: v.originalPrice ?? null,
    stockCount: v.stockCount,
    status: v.status || 'active',
    sortOrder: Number(v.sortOrder) || 0,
    availability: availability(v),
  }));
  return { text, photo, parseMode: 'HTML', availability: state, purchasable, variants: publicVariants, buttonRows };
}

/** One-line product list button label with availability + real price. */
function productListLabel(product = {}) {
  const state = availability(product);
  const icon = AVAILABILITY_LABEL[state].icon;
  const pv = priceView(product);
  const priceLabel = pv.price ? ` · ${pv.isFlashSale ? '🔥' : ''}${formatKs(pv.price)}` : '';
  const name = String(product.name || 'Product');
  const budget = Math.max(12, 44 - priceLabel.length);
  const trimmed = name.length > budget ? `${name.slice(0, budget - 1)}…` : name;
  return `${icon} ${trimmed}${priceLabel}`;
}

module.exports = {
  PAGE_SIZE,
  CAPTION_LIMIT,
  TEXT_LIMIT,
  MAX_QUERY_LENGTH,
  CLASSES,
  CLASS_BY_CODE,
  DEFAULT_MINI_APP_URL,
  escapeHtml,
  escapeMarkdown,
  escapeRegex,
  availability,
  isVisible,
  isPurchasable,
  availabilityLabel,
  effectivePrice,
  priceView,
  variantPriceView,
  formatKs,
  visibleVariants,
  variantHash,
  findVariantByHash,
  validateVariantSelection,
  variantButtonLabel,
  isObjectId,
  classCallback,
  allCallback,
  catalogCallback,
  variantCallback,
  searchPageCallback,
  parseBotShopCallback,
  callbackBytes,
  clampPage,
  sortProducts,
  paginate,
  paginationRow,
  resolveMiniAppBaseUrl,
  miniAppUrl,
  miniAppProductUrl,
  normalizeQuery,
  isCancelText,
  matchesQuery,
  searchFilter,
  safePhotoUrl,
  buildProductMessage,
  productListLabel,
};
