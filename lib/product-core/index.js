'use strict';
// Shared product-source / supplier / pricing rules. Plain CommonJS so the bot
// and the API bundle can both use it. Supplier data and costs are admin-only.

const PRODUCT_SOURCES = ['OWN', 'API', 'MANUAL_SUPPLIER'];
const PRODUCT_CLASSES = ['GAME', 'DIGITAL'];
const SUPPLIER_TYPES = ['API', 'MANUAL'];
const SUPPLIER_STATUSES = ['ACTIVE', 'INACTIVE', 'MAINTENANCE', 'DISABLED'];
const CURRENCIES = ['MMK', 'USD', 'BRL', 'PHP'];
const CAPABILITIES = ['AUTH_TEST', 'PRODUCT_LIST', 'PRICE_SYNC', 'STOCK_SYNC', 'BALANCE', 'CREATE_ORDER', 'ORDER_STATUS', 'AVAILABILITY', 'TOPUP', 'DIGITAL_CODE', 'VERIFY_PLAYER'];
const AUTH_TYPES = ['NONE', 'API_KEY', 'BEARER', 'HMAC', 'BASIC'];
const AVAILABILITY = ['AVAILABLE', 'UNAVAILABLE', 'UNKNOWN', 'MAINTENANCE'];
const MAPPING_STATUSES = ['ACTIVE', 'INACTIVE'];
const PRICING_MODES = ['FIXED', 'COST_PLUS', 'PERCENTAGE_MARKUP', 'FIXED_MARKUP'];

class ProductCoreError extends Error {
  constructor(status, message) { super(message); this.status = status; }
}
const fail = (message, status = 400) => { throw new ProductCoreError(status, message); };

const resolveProductSource = (p) => (PRODUCT_SOURCES.includes(p && p.productSource) ? p.productSource : 'OWN');

// ── Decimal-safe money: BigInt with 6 decimal places ────────────────────────
const SCALE = 1000000n;
function toUnits(value, label = 'amount') {
  const s = typeof value === 'number' ? String(value) : value;
  if (typeof s !== 'string' || !/^\d{1,12}(\.\d{1,6})?$/.test(s)) fail(`Invalid ${label}`);
  const [i, f = ''] = s.split('.');
  return BigInt(i) * SCALE + BigInt(f.padEnd(6, '0'));
}
function fromUnits(u) {
  const f = String(u % SCALE).padStart(6, '0').replace(/0+$/, '');
  return `${u / SCALE}${f ? `.${f}` : ''}`;
}
const ceilDiv = (a, b) => (a + b - 1n) / b;

// Returns a whole-MMK selling price (rounded up). Preview only: never writes.
function calculatePrice(rule, { cost, currency = 'MMK', rateToMMK } = {}) {
  if (!rule || !PRICING_MODES.includes(rule.mode)) fail('Invalid pricing mode');
  if (rule.mode === 'FIXED') return Number(ceilDiv(toUnits(rule.fixedPrice, 'fixedPrice'), SCALE));
  if (!CURRENCIES.includes(currency)) fail('Invalid currency');
  let c = toUnits(cost, 'cost');
  if (currency !== 'MMK') {
    if (rateToMMK === undefined || rateToMMK === null) fail(`No MMK rate for ${currency}`, 409);
    const rate = toUnits(rateToMMK, 'rateToMMK');
    if (rate <= 0n) fail(`No MMK rate for ${currency}`, 409);
    c = ceilDiv(c * rate, SCALE);
  }
  const pct = () => ceilDiv(c * toUnits(rule.percent, 'percent'), 100n * SCALE);
  let total;
  if (rule.mode === 'PERCENTAGE_MARKUP') total = c + pct();
  else if (rule.mode === 'FIXED_MARKUP') total = c + toUnits(rule.amount, 'amount');
  else total = c + pct() + toUnits(rule.amount, 'amount'); // COST_PLUS
  return Number(ceilDiv(total, SCALE));
}

function parsePricingRule(body) {
  const mode = body && body.mode;
  if (!PRICING_MODES.includes(mode)) fail('Invalid pricing mode');
  const need = { FIXED: ['fixedPrice'], PERCENTAGE_MARKUP: ['percent'], FIXED_MARKUP: ['amount'], COST_PLUS: ['percent', 'amount'] }[mode];
  const rule = { mode };
  for (const k of need) rule[k] = fromUnits(toUnits(body[k], k));
  return rule;
}

// ── Input validation ────────────────────────────────────────────────────────
const SECRET_KEY = /(secret|password|passwd|token|api[-_]?key|authorization|credential|private[-_]?key)/i;
function assertNoSecrets(obj, depth = 0) {
  if (!obj || typeof obj !== 'object') return;
  if (depth > 4) fail('Object nested too deeply');
  for (const [k, v] of Object.entries(obj)) {
    if (k !== 'credentialRef' && SECRET_KEY.test(k)) fail(`Secrets are not accepted here (field "${k}"). Use credentialRef.`);
    if (k.startsWith('$') || k.includes('.')) fail('Invalid field name');
    assertNoSecrets(v, depth + 1);
  }
}
const text = (v, label, max, required = true) => {
  if (v === undefined || v === null || v === '') { if (required) fail(`${label} is required`); return ''; }
  if (typeof v !== 'string' || v.trim().length > max || (required && !v.trim())) fail(`Invalid ${label}`);
  return v.trim();
};
const oneOf = (v, list, label) => (list.includes(v) ? v : fail(`Invalid ${label}`));
const subset = (v, list, label) => {
  if (!Array.isArray(v) || v.some((x) => !list.includes(x))) fail(`Invalid ${label}`);
  return [...new Set(v)];
};
function baseUrl(v) {
  if (v === undefined || v === null || v === '') return null;
  let u;
  try { u = new URL(v); } catch { fail('Invalid apiBaseUrl'); }
  if (u.protocol !== 'https:' || u.username || u.password || u.search || u.hash) fail('apiBaseUrl must be plain https without credentials or query');
  return u.toString();
}
function credentialRef(v) {
  if (v === undefined || v === null || v === '') return null;
  if (typeof v !== 'string' || !/^SUPPLIER_[A-Z0-9_]{1,64}$/.test(v)) fail('credentialRef must be an env var name like SUPPLIER_ACME');
  return v;
}

function parseSupplier(body, partial = false) {
  assertNoSecrets(body);
  const out = {};
  const has = (k) => !partial || body[k] !== undefined;
  if (!partial) {
    out.code = text(body.code, 'code', 40).toLowerCase();
    if (!/^[a-z0-9_-]+$/.test(out.code)) fail('Invalid code');
    out.supplierType = oneOf(body.supplierType, SUPPLIER_TYPES, 'supplierType');
  } else if (body.code !== undefined || body.supplierType !== undefined) fail('code and supplierType cannot be changed');
  if (has('name')) out.name = text(body.name, 'name', 120);
  if (has('status')) out.status = oneOf(body.status ?? 'INACTIVE', SUPPLIER_STATUSES, 'status');
  if (has('supportedCurrencies')) out.supportedCurrencies = subset(body.supportedCurrencies ?? ['MMK'], CURRENCIES, 'supportedCurrencies');
  if (has('supportedCapabilities')) out.supportedCapabilities = subset(body.supportedCapabilities ?? [], CAPABILITIES, 'supportedCapabilities');
  if (has('apiBaseUrl')) out.apiBaseUrl = baseUrl(body.apiBaseUrl);
  if (has('authType')) out.authType = oneOf(body.authType ?? 'NONE', AUTH_TYPES, 'authType');
  if (has('credentialRef')) out.credentialRef = credentialRef(body.credentialRef);
  return out;
}

// Allow-list output, so a stray secret stored on a document is never returned.
const pick = (d, keys) => Object.fromEntries(keys.map((k) => [k, d[k] ?? null]));
const supplierView = (d) => ({
  supplierId: String(d._id),
  ...pick(d, ['code', 'name', 'supplierType', 'status', 'supportedCurrencies', 'supportedCapabilities', 'apiBaseUrl', 'authType',
    'connectionStatus', 'lastSuccessfulConnectionAt', 'lastError', 'createdAt', 'updatedAt']),
  hasCredentialRef: Boolean(d.credentialRef),
});
const mappingView = (d) => ({
  id: String(d._id), productId: String(d.productId), supplierId: String(d.supplierId),
  ...pick(d, ['externalProductId', 'externalSku', 'supplierProductName', 'supplierCost', 'supplierCurrency', 'availability',
    'status', 'lastSyncedAt', 'metadata', 'createdAt', 'updatedAt']),
});

// ── Services (repositories are MongoDB-style collections) ───────────────────
const dup = (message) => (err) => { if (err && err.code === 11000) fail(message, 409); throw err; };

async function createSupplier(suppliers, body, now = new Date()) {
  const doc = { ...parseSupplier(body), connectionStatus: 'NOT_TESTED', lastSuccessfulConnectionAt: null, lastError: null, createdAt: now, updatedAt: now };
  if (await suppliers.findOne({ code: doc.code })) fail('Supplier code already exists', 409);
  const r = await suppliers.insertOne(doc).catch(dup('Supplier code already exists'));
  return supplierView({ ...doc, _id: r.insertedId });
}
async function updateSupplier(suppliers, _id, body, now = new Date()) {
  const set = parseSupplier(body, true);
  if (!Object.keys(set).length) fail('No fields to update');
  const r = await suppliers.updateOne({ _id }, { $set: { ...set, updatedAt: now } });
  if (!r.matchedCount) fail('Supplier not found', 404);
  return supplierView(await suppliers.findOne({ _id }));
}

function parseMappingFields(body, supplier, partial) {
  assertNoSecrets(body);
  const out = {};
  const has = (k) => !partial || body[k] !== undefined;
  if (has('supplierProductName')) out.supplierProductName = text(body.supplierProductName, 'supplierProductName', 200);
  if (has('supplierCost')) out.supplierCost = fromUnits(toUnits(body.supplierCost, 'supplierCost'));
  if (has('supplierCurrency')) out.supplierCurrency = oneOf(body.supplierCurrency, supplier.supportedCurrencies || [], 'supplierCurrency');
  if (has('availability')) out.availability = oneOf(body.availability ?? 'UNKNOWN', AVAILABILITY, 'availability');
  if (has('status')) out.status = oneOf(body.status ?? 'ACTIVE', MAPPING_STATUSES, 'mapping status');
  if (has('metadata')) {
    const m = body.metadata ?? {};
    if (typeof m !== 'object' || Array.isArray(m) || JSON.stringify(m).length > 4000) fail('Invalid metadata');
    out.metadata = m;
  }
  return out;
}
// toId converts a validated 24-hex string into the repository's id type.
async function createMapping({ products, suppliers, mappings }, body, toId, now = new Date()) {
  const hex = (v, l) => (typeof v === 'string' && /^[a-f0-9]{24}$/i.test(v) ? toId(v) : fail(`Invalid ${l}`));
  const productId = hex(body.productId, 'productId');
  const supplierId = hex(body.supplierId, 'supplierId');
  const externalProductId = text(body.externalProductId, 'externalProductId', 120);
  const externalSku = text(body.externalSku, 'externalSku', 120, false);
  if (!(await products.findOne({ _id: productId }))) fail('Product not found', 404);
  const supplier = await suppliers.findOne({ _id: supplierId });
  if (!supplier) fail('Supplier not found', 404);
  if (supplier.status === 'DISABLED') fail('Supplier is disabled', 409);
  const key = { supplierId, externalProductId, externalSku };
  if (await mappings.findOne(key)) fail('This supplier product is already mapped', 409);
  const doc = { productId, ...key, ...parseMappingFields(body, supplier, false), lastSyncedAt: null, createdAt: now, updatedAt: now };
  const r = await mappings.insertOne(doc).catch(dup('This supplier product is already mapped'));
  return mappingView({ ...doc, _id: r.insertedId });
}
async function updateMapping({ suppliers, mappings }, _id, body, now = new Date()) {
  const current = await mappings.findOne({ _id });
  if (!current) fail('Mapping not found', 404);
  if (['productId', 'supplierId', 'externalProductId', 'externalSku'].some((k) => body[k] !== undefined)) fail('Mapping identity cannot be changed');
  const supplier = await suppliers.findOne({ _id: current.supplierId });
  if (!supplier) fail('Supplier not found', 404);
  if (supplier.status === 'DISABLED' && body.status === 'ACTIVE') fail('Supplier is disabled', 409);
  const set = parseMappingFields(body, supplier, true);
  if (!Object.keys(set).length) fail('No fields to update');
  await mappings.updateOne({ _id }, { $set: { ...set, updatedAt: now } });
  return mappingView(await mappings.findOne({ _id }));
}

// Internal stock and supplier availability are reported separately. This is an
// admin diagnostic; checkout validation is not changed by it.
function resolveAvailability(product, mappings = [], suppliersById = new Map()) {
  const source = resolveProductSource(product);
  const internalStock = source === 'OWN' ? product.stockCount : null;
  let supplierAvailability = null;
  if (source !== 'OWN') {
    const usable = mappings.filter((m) => {
      const s = suppliersById.get(String(m.supplierId));
      return m.status === 'ACTIVE' && s && s.status === 'ACTIVE' && s.supplierType === (source === 'API' ? 'API' : 'MANUAL');
    });
    supplierAvailability = usable.some((m) => m.availability === 'AVAILABLE') ? 'AVAILABLE'
      : usable.some((m) => m.availability === 'UNKNOWN') ? 'UNKNOWN' : 'UNAVAILABLE';
  }
  let state = 'AVAILABLE';
  if (!product.isActive || product.status === 'hidden') state = 'DISABLED';
  else if (product.status === 'coming_soon') state = 'COMING_SOON';
  else if (product.status === 'out_of_stock' || product.stockCount === 0 || supplierAvailability === 'UNAVAILABLE') state = 'OUT_OF_STOCK';
  else if (supplierAvailability === 'UNKNOWN') state = 'UNKNOWN';
  return { productSource: source, state, internalStock, supplierAvailability };
}

module.exports = {
  PRODUCT_SOURCES, PRODUCT_CLASSES, SUPPLIER_TYPES, SUPPLIER_STATUSES, PRICING_MODES, ProductCoreError,
  resolveProductSource, resolveAvailability, calculatePrice, parsePricingRule, parseSupplier,
  createSupplier, updateSupplier, createMapping, updateMapping, supplierView, mappingView,
  assertNoSecrets,
  // Phase 3 admin product management (pure logic in ./admin.js)
  ...require('./admin'),
  // Phase 4 public shop shaping/query logic (pure logic in ./public.js)
  ...require('./public'),
  // Phase 5 variant checkout rules (pure logic in ./variant.js)
  ...require('./variant'),
  // Phase 7 supplier connector core: framework + mock only (./supplier.js)
  ...require('./supplier'),
};
