'use strict';
// Phase 7 supplier connector core: pure / injectable logic only.
// No network, no DB, no real supplier calls, no secret storage.
// Secrets are passed in by the caller (read from the env var named by
// credentialRef) and are never logged, returned, or persisted here.
// A sync preview is a plan only: it never activates a product, overwrites a
// mapping, or changes a selling price.

const crypto = require('node:crypto');

// Legacy Phase 2 capabilities plus the Phase 7 connector operations.
// NOTE: parseSupplier() in index.js still restricts supportedCapabilities to
// the legacy six; widening that list is an API/models decision, not done here.
const SUPPLIER_CAPABILITIES = [
  'AUTH_TEST', 'PRODUCT_LIST', 'PRICE_SYNC', 'STOCK_SYNC', 'BALANCE',
  'CREATE_ORDER', 'ORDER_STATUS', 'AVAILABILITY',
  'TOPUP', 'DIGITAL_CODE', 'VERIFY_PLAYER',
];
const SUPPLIER_AUTH_TYPES = ['NONE', 'API_KEY', 'BEARER', 'BASIC', 'HMAC'];
const SUPPLIER_AVAILABILITY_STATES = ['AVAILABLE', 'UNAVAILABLE', 'MAINTENANCE', 'UNKNOWN'];
const SUPPLIER_TYPES_LIST = ['API', 'MANUAL'];
const SUPPLIER_STATUSES_LIST = ['ACTIVE', 'INACTIVE', 'MAINTENANCE', 'DISABLED'];
const SUPPLIER_CURRENCIES = ['MMK', 'USD', 'BRL', 'PHP'];
const SUPPLIER_LOG_TYPES = [
  'AUTH_TEST', 'BALANCE', 'PRODUCT_LIST', 'PRICE_SYNC', 'STOCK_SYNC',
  'AVAILABILITY', 'CREATE_ORDER', 'ORDER_STATUS', 'VERIFY_PLAYER', 'OTHER',
];
const SUPPLIER_ERROR_CLASSIFICATIONS = [
  'auth', 'timeout', 'rate_limit', 'server', 'client', 'maintenance',
  'network', 'unsupported', 'circuit_open', 'validation', 'unknown',
];
// Only these operations may ever be retried automatically. Order creation is
// deliberately absent: a timed-out createOrder may already exist upstream,
// so blind retry could double-fulfil. It needs a status check / manual review.
const IDEMPOTENT_OPERATIONS = [
  'AUTH_TEST', 'BALANCE', 'PRODUCT_LIST', 'PRICE_SYNC', 'STOCK_SYNC',
  'AVAILABILITY', 'ORDER_STATUS', 'VERIFY_PLAYER',
];
const NON_IDEMPOTENT_OPERATIONS = ['CREATE_ORDER', 'TOPUP', 'DIGITAL_CODE'];
const CONNECTOR_METHODS = {
  AUTH_TEST: 'testAuth',
  BALANCE: 'getBalance',
  PRODUCT_LIST: 'listProducts',
  PRICE_SYNC: 'listProducts',
  STOCK_SYNC: 'getAvailability',
  AVAILABILITY: 'getAvailability',
  CREATE_ORDER: 'createOrder',
  TOPUP: 'createOrder',
  DIGITAL_CODE: 'createOrder',
  ORDER_STATUS: 'getOrderStatus',
  VERIFY_PLAYER: 'verifyPlayer',
};
const DEFAULT_TIMEOUT_MS = 10000;
const DEFAULT_STALE_AFTER_MS = 60 * 60 * 1000;
const REDACTED = '[REDACTED]';

class SupplierError extends Error {
  constructor(message, { status = 400, code = 'SUPPLIER_ERROR', classification = 'validation', retryable = false, errors } = {}) {
    super(message);
    this.name = 'SupplierError';
    this.status = status;
    this.code = code;
    this.classification = classification;
    this.retryable = retryable;
    if (errors) this.errors = errors;
  }
}
const fail = (message, opts) => { throw new SupplierError(message, opts); };
const unsupported = (capability) => fail(`Supplier capability not supported: ${capability}`, {
  status: 501, code: 'UNSUPPORTED', classification: 'unsupported', retryable: false,
});

// ── Decimal-safe money (BigInt, 6dp, same scale as index.js) ────────────────
const SCALE = 1000000n;
const DECIMAL_RE = /^\d{1,12}(\.\d{1,6})?$/;
function parseDecimalToUnits(value) {
  const s = typeof value === 'number' ? String(value) : value;
  if (typeof s !== 'string' || !DECIMAL_RE.test(s.trim())) return null;
  const [i, f = ''] = s.trim().split('.');
  return BigInt(i) * SCALE + BigInt(f.padEnd(6, '0'));
}
function formatUnits(u) {
  const neg = u < 0n;
  const abs = neg ? -u : u;
  const f = String(abs % SCALE).padStart(6, '0').replace(/0+$/, '');
  return `${neg ? '-' : ''}${abs / SCALE}${f ? `.${f}` : ''}`;
}
const normalizeDecimal = (value) => {
  const u = parseDecimalToUnits(value);
  return u === null ? null : formatUnits(u);
};

// Cost change, decimal-safe. Currency is preserved; a currency switch is
// rejected rather than silently compared across currencies.
function buildCostChange({ previousCost, currentCost, currency, previousCurrency, currentCurrency } = {}) {
  const prevCur = previousCurrency || currency;
  const curCur = currentCurrency || currency;
  if (!SUPPLIER_CURRENCIES.includes(curCur)) fail(`Invalid currency: ${curCur}`);
  if (prevCur && prevCur !== curCur) fail(`Currency changed (${prevCur} -> ${curCur}); cost change not comparable`, { status: 409, code: 'CURRENCY_CHANGED' });
  const prev = parseDecimalToUnits(previousCost);
  const cur = parseDecimalToUnits(currentCost);
  if (prev === null) fail('Invalid previousCost');
  if (cur === null) fail('Invalid currentCost');
  const change = cur - prev;
  let percentChange = null;
  if (prev > 0n) {
    // percent with 4dp via BigInt: change/prev*100, scaled by 10^4
    const scaled = (change * 1000000n) / prev; // 100 * 10^4
    const neg = scaled < 0n; const abs = neg ? -scaled : scaled;
    const frac = String(abs % 10000n).padStart(4, '0').replace(/0+$/, '');
    percentChange = `${neg ? '-' : ''}${abs / 10000n}${frac ? `.${frac}` : ''}`;
  }
  return {
    previous: formatUnits(prev),
    current: formatUnits(cur),
    change: formatUnits(change),
    direction: change > 0n ? 'INCREASE' : change < 0n ? 'DECREASE' : 'UNCHANGED',
    percentChange,
    currency: curCur,
  };
}

// ── Secret hygiene ──────────────────────────────────────────────────────────
const SECRET_KEY_RE = /(secret|password|passwd|token|api[-_]?key|authorization|credential(?!ref)|private[-_]?key|signature)/i;
function maskSecret(value) {
  if (value === undefined || value === null || value === '') return null;
  const s = String(value);
  if (s.length <= 8) return '****';
  return `****${s.slice(-4)}`;
}
function sanitizeMessage(message, knownSecrets = []) {
  let s = String(message ?? '');
  for (const secret of knownSecrets) {
    if (secret) s = s.split(String(secret)).join(REDACTED);
  }
  s = s
    .replace(/\b(Bearer|Basic)\s+[A-Za-z0-9._~+/=-]+/gi, `$1 ${REDACTED}`)
    .replace(/((?:api[-_]?key|secret|password|token|authorization)\s*[:=]\s*)[^\s,;]+/gi, `$1${REDACTED}`)
    .replace(/https?:\/\/[^/\s:@]+:[^/\s@]+@/gi, (m) => `${m.split('://')[0]}://${REDACTED}@`);
  return s.length > 300 ? `${s.slice(0, 297)}...` : s;
}
// Deep redaction for logs/responses. Returns a copy; input is not mutated.
function redactSecrets(value, knownSecrets = [], depth = 0, seen = new WeakSet()) {
  if (typeof value === 'string') return sanitizeMessage(value, knownSecrets);
  if (!value || typeof value !== 'object') return value;
  if (seen.has(value)) return '[CIRCULAR]';
  if (depth > 6) return '[TRUNCATED]';
  seen.add(value);
  if (Array.isArray(value)) return value.map((v) => redactSecrets(v, knownSecrets, depth + 1, seen));
  const out = {};
  for (const [k, v] of Object.entries(value)) {
    out[k] = SECRET_KEY_RE.test(k) ? REDACTED : redactSecrets(v, knownSecrets, depth + 1, seen);
  }
  return out;
}

// ── SSRF guard for apiBaseUrl ───────────────────────────────────────────────
// Literal-host guard only: it cannot stop DNS rebinding. The HTTP layer that
// eventually calls a supplier must also resolve + pin / egress-allowlist.
function ipv4Parts(host) {
  const m = /^(\d{1,3})\.(\d{1,3})\.(\d{1,3})\.(\d{1,3})$/.exec(host);
  if (!m) return null;
  const parts = m.slice(1).map(Number);
  return parts.some((p) => p > 255) ? 'invalid' : parts;
}
function isPrivateIpv4([a, b]) {
  return a === 0 || a === 10 || a === 127
    || (a === 169 && b === 254) // link-local / cloud metadata
    || (a === 172 && b >= 16 && b <= 31)
    || (a === 192 && b === 168)
    || (a === 192 && b === 0) // 192.0.0/24, 192.0.2/24 documentation
    || (a === 198 && (b === 18 || b === 19 || b === 51)) // benchmarking + TEST-NET-2
    || (a === 203 && b === 0) // TEST-NET-3
    || (a === 100 && b >= 64 && b <= 127) // CGNAT shared space
    || a >= 224; // multicast + reserved
}
function isPrivateOrReservedHost(hostname) {
  if (!hostname || typeof hostname !== 'string') return true;
  let host = hostname.trim().toLowerCase().replace(/\.$/, '');
  if (host.startsWith('[') && host.endsWith(']')) host = host.slice(1, -1);
  if (host === 'localhost' || host.endsWith('.localhost') || host.endsWith('.local')
    || host.endsWith('.internal') || host === 'metadata.google.internal') return true;
  const v4 = ipv4Parts(host);
  if (v4 === 'invalid') return true;
  if (v4) return isPrivateIpv4(v4);
  if (host.includes(':')) { // IPv6 literal
    const mapped = /::ffff:(\d+\.\d+\.\d+\.\d+)$/.exec(host);
    if (mapped) { const p = ipv4Parts(mapped[1]); return !p || p === 'invalid' || isPrivateIpv4(p); }
    // URL parsers normalize ::ffff:127.0.0.1 to ::ffff:7f00:1
    const mappedHex = /::ffff:([0-9a-f]{1,4}):([0-9a-f]{1,4})$/.exec(host);
    if (mappedHex) {
      const hi = parseInt(mappedHex[1], 16); const lo = parseInt(mappedHex[2], 16);
      return isPrivateIpv4([hi >> 8, hi & 255, lo >> 8, lo & 255]);
    }
    return host === '::1' || host === '::'
      || /^fe[89ab]/.test(host) // fe80::/10 link-local
      || /^f[cd]/.test(host) // fc00::/7 unique-local
      || host.startsWith('ff') // multicast
      || host.startsWith('2001:db8'); // documentation
  }
  if (!host.includes('.')) return true; // single-label intranet hostname
  return false;
}
const isLoopbackHost = (h) => ['localhost', '127.0.0.1', '::1', '[::1]'].includes(String(h).toLowerCase());

function validateApiBaseUrl(value, { allowHttpLocalhost = false } = {}) {
  if (value === undefined || value === null || value === '') return null;
  if (typeof value !== 'string' || value.length > 500) fail('Invalid apiBaseUrl');
  let u;
  try { u = new URL(value); } catch { fail('Invalid apiBaseUrl'); }
  if (u.username || u.password) fail('apiBaseUrl must not contain credentials');
  if (u.search || u.hash) fail('apiBaseUrl must not contain query or fragment');
  const loopback = isLoopbackHost(u.hostname);
  if (u.protocol === 'http:') {
    // Plain http only for an explicitly opted-in local test double.
    if (!(allowHttpLocalhost && loopback)) fail('apiBaseUrl must use https');
  } else if (u.protocol !== 'https:') {
    fail('apiBaseUrl must use https');
  }
  const localTestDouble = allowHttpLocalhost && loopback && u.protocol === 'http:';
  if (!localTestDouble && isPrivateOrReservedHost(u.hostname)) {
    fail('apiBaseUrl host is private, loopback, link-local, or reserved', { code: 'SSRF_BLOCKED', classification: 'validation' });
  }
  return u.toString().replace(/\/$/, '');
}

// credentialRef names an env var (SUPPLIER_...); it is never the secret itself.
function validateCredentialRef(value, authType = 'NONE') {
  if (value === undefined || value === null || value === '') {
    if (authType && authType !== 'NONE') fail('credentialRef is required when authType is not NONE');
    return null;
  }
  if (typeof value !== 'string' || !/^SUPPLIER_[A-Z0-9_]{1,64}$/.test(value)) {
    fail('credentialRef must be an env var name like SUPPLIER_ACME (never the secret value)');
  }
  return value;
}

const intInRange = (v, label, min, max, fallback, errors) => {
  if (v === undefined || v === null) return fallback;
  if (!Number.isInteger(v) || v < min || v > max) { errors.push(`${label} must be an integer ${min}-${max}`); return fallback; }
  return v;
};

// Collect-all-errors validation. checkSupplierConfig never throws;
// validateSupplierConfig throws SupplierError carrying .errors.
function checkSupplierConfig(config, opts = {}) {
  const errors = [];
  if (!config || typeof config !== 'object' || Array.isArray(config)) {
    return { valid: false, errors: ['supplier config must be an object'], config: null };
  }
  for (const k of Object.keys(config)) {
    if (k !== 'credentialRef' && SECRET_KEY_RE.test(k)) errors.push(`Secrets are not accepted here (field "${k}"). Use credentialRef.`);
  }
  const code = typeof config.code === 'string' ? config.code.trim().toLowerCase() : '';
  if (!/^[a-z0-9][a-z0-9_-]{1,39}$/.test(code)) errors.push('code must be 2-40 chars of a-z, 0-9, _ or -');
  const name = typeof config.name === 'string' ? config.name.trim() : '';
  if (!name || name.length > 120) errors.push('name is required (max 120 chars)');
  const supplierType = config.supplierType ?? config.type;
  if (!SUPPLIER_TYPES_LIST.includes(supplierType)) errors.push(`supplierType must be one of ${SUPPLIER_TYPES_LIST.join('/')}`);
  const status = config.status ?? 'INACTIVE';
  if (!SUPPLIER_STATUSES_LIST.includes(status)) errors.push(`status must be one of ${SUPPLIER_STATUSES_LIST.join('/')}`);
  const currencies = config.supportedCurrencies ?? config.currencies ?? ['MMK'];
  if (!Array.isArray(currencies) || !currencies.length || currencies.some((c) => !SUPPLIER_CURRENCIES.includes(c))) {
    errors.push(`supportedCurrencies must be a non-empty subset of ${SUPPLIER_CURRENCIES.join('/')}`);
  }
  const capabilities = config.supportedCapabilities ?? config.capabilities ?? [];
  if (!Array.isArray(capabilities) || capabilities.some((c) => !SUPPLIER_CAPABILITIES.includes(c))) {
    errors.push(`supportedCapabilities must be a subset of ${SUPPLIER_CAPABILITIES.join('/')}`);
  }
  const authType = config.authType ?? 'NONE';
  if (!SUPPLIER_AUTH_TYPES.includes(authType)) errors.push(`authType must be one of ${SUPPLIER_AUTH_TYPES.join('/')}`);
  let apiBaseUrl = null;
  try { apiBaseUrl = validateApiBaseUrl(config.apiBaseUrl, opts); } catch (e) { errors.push(e.message); }
  if (supplierType === 'API' && status === 'ACTIVE' && !apiBaseUrl && !errors.some((e) => e.includes('apiBaseUrl'))) {
    errors.push('apiBaseUrl is required for an ACTIVE API supplier');
  }
  let credentialRef = null;
  try { credentialRef = validateCredentialRef(config.credentialRef, supplierType === 'API' ? authType : 'NONE'); }
  catch (e) { errors.push(e.message); }
  const timeoutMs = intInRange(config.timeoutMs, 'timeoutMs', 100, 60000, DEFAULT_TIMEOUT_MS, errors);
  const maxRetries = intInRange(config.maxRetries ?? config.retryMaxAttempts, 'maxRetries', 0, 5, 2, errors);
  const retryBaseDelayMs = intInRange(config.retryBaseDelayMs, 'retryBaseDelayMs', 10, 10000, 250, errors);
  const retryMaxDelayMs = intInRange(config.retryMaxDelayMs, 'retryMaxDelayMs', 10, 60000, 5000, errors);
  if (retryMaxDelayMs < retryBaseDelayMs) errors.push('retryMaxDelayMs must be >= retryBaseDelayMs');
  if (errors.length) return { valid: false, errors, config: null };
  return {
    valid: true,
    errors: [],
    config: {
      code, name, supplierType, status,
      supportedCurrencies: [...new Set(currencies)],
      supportedCapabilities: [...new Set(capabilities)],
      apiBaseUrl, authType, credentialRef,
      timeoutMs, maxRetries, retryBaseDelayMs, retryMaxDelayMs,
    },
  };
}
function validateSupplierConfig(config, opts = {}) {
  const { valid, errors, config: normalized } = checkSupplierConfig(config, opts);
  if (!valid) fail(`Invalid supplier config: ${errors.join('; ')}`, { code: 'INVALID_SUPPLIER_CONFIG', errors });
  return normalized;
}

// ── Auth headers ────────────────────────────────────────────────────────────
// `secret` is supplied by the caller from process.env[credentialRef]. It is
// used to build the header and never logged or returned anywhere else.
function buildAuthHeaders(authType, secret, opts = {}) {
  if (!SUPPLIER_AUTH_TYPES.includes(authType)) fail(`Invalid authType: ${authType}`);
  if (authType === 'NONE') return {};
  if (typeof secret !== 'string' || !secret) {
    fail('Supplier credential is not configured', { status: 503, code: 'AUTH_NOT_CONFIGURED', classification: 'auth' });
  }
  if (authType === 'API_KEY') {
    const header = opts.apiKeyHeader || 'X-API-Key';
    if (!/^[A-Za-z0-9-]{1,64}$/.test(header)) fail('Invalid apiKeyHeader');
    return { [header]: secret };
  }
  if (authType === 'BEARER') return { Authorization: `Bearer ${secret}` };
  if (authType === 'BASIC') {
    const pair = opts.username ? `${opts.username}:${secret}` : secret;
    if (!pair.includes(':')) fail('BASIC auth needs username (opts.username or "user:pass" secret)', { code: 'AUTH_NOT_CONFIGURED', classification: 'auth' });
    return { Authorization: `Basic ${Buffer.from(pair, 'utf8').toString('base64')}` };
  }
  // HMAC-SHA256 over "<timestamp>.<body>"
  const timestamp = String(opts.timestamp ?? Math.floor(Date.now() / 1000));
  const body = opts.body === undefined || opts.body === null ? ''
    : typeof opts.body === 'string' ? opts.body : JSON.stringify(opts.body);
  const signature = crypto.createHmac('sha256', secret).update(`${timestamp}.${body}`).digest('hex');
  return { 'X-Timestamp': timestamp, 'X-Signature': signature };
}
function verifyHmacSignature(secret, timestamp, body, signature) {
  if (!secret || !timestamp || !signature) return false;
  const expected = crypto.createHmac('sha256', secret)
    .update(`${timestamp}.${typeof body === 'string' ? body : JSON.stringify(body ?? '')}`).digest();
  let given;
  try { given = Buffer.from(String(signature), 'hex'); } catch { return false; }
  return given.length === expected.length && crypto.timingSafeEqual(given, expected);
}

function generateCorrelationId(prefix = 'sup') {
  const clean = String(prefix).replace(/[^A-Za-z0-9_-]/g, '').slice(0, 16) || 'sup';
  return `${clean}_${crypto.randomUUID()}`;
}

// ── Failure classification ──────────────────────────────────────────────────
function classifySupplierFailure(err) {
  const status = err && (err.httpStatus ?? err.statusCode ?? (Number.isInteger(err.status) && err.status >= 100 ? err.status : null));
  const code = (err && err.code) || null;
  const message = sanitizeMessage((err && err.message) || err || 'Unknown supplier failure');
  let classification = (err && err.classification) || null;
  if (!classification) {
    if (code === 'UNSUPPORTED') classification = 'unsupported';
    else if (code === 'CIRCUIT_OPEN') classification = 'circuit_open';
    else if (code === 'ETIMEDOUT' || code === 'ECONNABORTED' || code === 'SUPPLIER_TIMEOUT' || /timed?\s?out/i.test(message)) classification = 'timeout';
    else if (['ECONNRESET', 'ECONNREFUSED', 'ENOTFOUND', 'EAI_AGAIN', 'EPIPE'].includes(code)) classification = 'network';
    else if (status === 401 || status === 403) classification = 'auth';
    else if (status === 408) classification = 'timeout';
    else if (status === 429) classification = 'rate_limit';
    else if (status === 503 && /maint/i.test(message)) classification = 'maintenance';
    else if (status >= 500) classification = 'server';
    else if (status >= 400) classification = 'client';
    else classification = 'unknown';
  }
  const retryable = err && typeof err.retryable === 'boolean' ? err.retryable
    : ['timeout', 'rate_limit', 'server', 'network'].includes(classification);
  return { classification, retryable, httpStatus: status ?? null, code, message };
}

// ── Reliability primitives (injectable clock / sleep / random) ─────────────
function withTimeout(fn, timeoutMs = DEFAULT_TIMEOUT_MS, { operation = 'supplier call' } = {}) {
  if (!Number.isFinite(timeoutMs) || timeoutMs <= 0) fail('timeoutMs must be positive');
  const controller = new AbortController();
  let timer;
  const timeout = new Promise((_, reject) => {
    timer = setTimeout(() => {
      controller.abort();
      reject(new SupplierError(`${operation} timed out after ${timeoutMs}ms`, {
        status: 504, code: 'SUPPLIER_TIMEOUT', classification: 'timeout', retryable: true,
      }));
    }, timeoutMs);
    if (timer.unref) timer.unref();
  });
  const work = Promise.resolve().then(() => (typeof fn === 'function' ? fn(controller.signal) : fn));
  return Promise.race([work, timeout]).finally(() => clearTimeout(timer));
}

function computeBackoffDelay(attempt, { baseDelayMs = 250, maxDelayMs = 5000, random = Math.random } = {}) {
  const exp = Math.min(maxDelayMs, baseDelayMs * 2 ** Math.max(0, attempt - 1));
  return Math.round(exp / 2 + random() * (exp / 2)); // equal jitter
}
const defaultSleep = (ms) => new Promise((r) => setTimeout(r, ms));

// Retries ONLY idempotent operations and ONLY retryable failures.
// createOrder (and TOPUP/DIGITAL_CODE) always run exactly once.
async function withRetry(fn, opts = {}) {
  const {
    operation = null, maxRetries = 2, baseDelayMs = 250, maxDelayMs = 5000,
    sleep = defaultSleep, random = Math.random, onRetry = null,
  } = opts;
  const idempotent = opts.idempotent !== undefined ? Boolean(opts.idempotent)
    : operation !== null && IDEMPOTENT_OPERATIONS.includes(operation);
  const attempts = idempotent ? Math.max(1, Math.min(6, maxRetries + 1)) : 1;
  let lastError;
  for (let attempt = 1; attempt <= attempts; attempt += 1) {
    try {
      return await fn(attempt);
    } catch (err) {
      lastError = err;
      const { retryable } = classifySupplierFailure(err);
      if (attempt >= attempts || !retryable) throw err;
      const delayMs = computeBackoffDelay(attempt, { baseDelayMs, maxDelayMs, random });
      if (onRetry) onRetry({ attempt, delayMs, operation, error: classifySupplierFailure(err) });
      await sleep(delayMs);
    }
  }
  throw lastError;
}

function createCircuitBreaker({ failureThreshold = 5, resetTimeoutMs = 30000, now = Date.now } = {}) {
  let state = 'CLOSED';
  let failures = 0;
  let openedAt = null;
  const snapshot = () => ({ state, failures, failureThreshold, resetTimeoutMs, openedAt });
  return {
    snapshot,
    state: () => snapshot().state,
    reset() { state = 'CLOSED'; failures = 0; openedAt = null; },
    async execute(fn) {
      if (state === 'OPEN') {
        if (now() - openedAt >= resetTimeoutMs) state = 'HALF_OPEN';
        else fail('Supplier circuit breaker is open', { status: 503, code: 'CIRCUIT_OPEN', classification: 'circuit_open' });
      }
      try {
        const result = await fn();
        state = 'CLOSED'; failures = 0; openedAt = null;
        return result;
      } catch (err) {
        failures += 1;
        if (state === 'HALF_OPEN' || failures >= failureThreshold) { state = 'OPEN'; openedAt = now(); }
        throw err;
      }
    },
  };
}

// Token bucket. tryAcquire never waits; caller decides to queue or reject.
function createRateLimiter({ capacity = 60, refillPerSecond = 1, now = Date.now } = {}) {
  if (!(capacity >= 1) || !(refillPerSecond > 0)) fail('Invalid rate limiter config');
  let tokens = capacity;
  let last = now();
  const refill = () => {
    const t = now();
    tokens = Math.min(capacity, tokens + ((t - last) / 1000) * refillPerSecond);
    last = t;
  };
  return {
    tryAcquire(n = 1) {
      refill();
      if (tokens >= n) { tokens -= n; return { allowed: true, remaining: Math.floor(tokens), retryAfterMs: 0 }; }
      return { allowed: false, remaining: Math.floor(tokens), retryAfterMs: Math.ceil(((n - tokens) / refillPerSecond) * 1000) };
    },
    snapshot() { refill(); return { capacity, refillPerSecond, tokens: Math.floor(tokens) }; },
  };
}

// ── Connector interface ─────────────────────────────────────────────────────
function validateConnector(adapter) {
  const errors = [];
  if (!adapter || typeof adapter !== 'object') return { valid: false, errors: ['adapter must be an object'], capabilities: [] };
  const capabilities = adapter.capabilities;
  if (!Array.isArray(capabilities) || !capabilities.length) errors.push('adapter.capabilities must be a non-empty array');
  else {
    for (const cap of capabilities) {
      if (!SUPPLIER_CAPABILITIES.includes(cap)) errors.push(`unknown capability: ${cap}`);
      else if (typeof adapter[CONNECTOR_METHODS[cap]] !== 'function') {
        errors.push(`capability ${cap} declared but method ${CONNECTOR_METHODS[cap]}() is missing`);
      }
    }
  }
  return { valid: !errors.length, errors, capabilities: Array.isArray(capabilities) ? [...capabilities] : [] };
}
function assertCapability(adapter, capability) {
  if (!SUPPLIER_CAPABILITIES.includes(capability)) fail(`Unknown capability: ${capability}`);
  if (!adapter || !Array.isArray(adapter.capabilities) || !adapter.capabilities.includes(capability)
    || typeof adapter[CONNECTOR_METHODS[capability]] !== 'function') unsupported(capability);
  return true;
}
// Unsupported capability => explicit UNSUPPORTED error, never a fake success.
async function callConnector(adapter, capability, ...args) {
  assertCapability(adapter, capability);
  return adapter[CONNECTOR_METHODS[capability]](...args);
}

// ── Sanitized API logs ──────────────────────────────────────────────────────
// Allow-listed fields only: no headers, payloads, or secrets can leak in.
function buildSupplierApiLogEntry(input = {}) {
  const type = SUPPLIER_LOG_TYPES.includes(input.type) ? input.type : 'OTHER';
  const at = input.time ? new Date(input.time) : new Date();
  const failure = input.error ? classifySupplierFailure(input.error) : null;
  const httpStatus = Number.isInteger(input.httpStatus) && input.httpStatus >= 100 && input.httpStatus <= 599
    ? input.httpStatus : failure ? failure.httpStatus : null;
  const success = input.success !== undefined ? Boolean(input.success) : !failure && (httpStatus === null || httpStatus < 400);
  return {
    supplierId: input.supplierId ? String(input.supplierId) : null,
    supplierCode: input.supplierCode ? String(input.supplierCode).slice(0, 40) : null,
    type,
    time: Number.isNaN(at.getTime()) ? new Date().toISOString() : at.toISOString(),
    durationMs: Number.isFinite(input.durationMs) && input.durationMs >= 0 ? Math.round(input.durationMs) : null,
    httpStatus,
    success,
    errorCode: success ? null : (input.errorCode || (failure && failure.code) || 'SUPPLIER_ERROR'),
    classification: success ? null : (input.classification || (failure && failure.classification) || 'unknown'),
    message: sanitizeMessage(input.message || (failure && failure.message) || (success ? 'ok' : 'supplier call failed'), input.knownSecrets || []),
    correlationId: input.correlationId ? String(input.correlationId).slice(0, 80) : generateCorrelationId(),
    mock: Boolean(input.mock),
  };
}
function matchesSupplierLogFilter(entry, filter = {}) {
  if (!entry) return false;
  if (filter.supplierId && String(entry.supplierId) !== String(filter.supplierId)) return false;
  if (filter.supplierCode && entry.supplierCode !== filter.supplierCode) return false;
  if (filter.type && entry.type !== filter.type) return false;
  if (filter.status === 'success' && !entry.success) return false;
  if (filter.status === 'failure' && entry.success) return false;
  if (filter.success !== undefined && entry.success !== Boolean(filter.success)) return false;
  if (filter.errorCode && entry.errorCode !== filter.errorCode) return false;
  if (filter.classification && entry.classification !== filter.classification) return false;
  const t = new Date(entry.time).getTime();
  if (filter.from && t < new Date(filter.from).getTime()) return false;
  if (filter.to && t > new Date(filter.to).getTime()) return false;
  return true;
}
const filterSupplierApiLogs = (entries, filter) => (entries || []).filter((e) => matchesSupplierLogFilter(e, filter));

// ── Availability ────────────────────────────────────────────────────────────
function normalizeAvailability(value) {
  if (value === true || value === 1) return 'AVAILABLE';
  if (value === false || value === 0) return 'UNAVAILABLE';
  if (typeof value !== 'string') return 'UNKNOWN';
  const v = value.trim().toUpperCase().replace(/[\s-]+/g, '_');
  if (['AVAILABLE', 'IN_STOCK', 'INSTOCK', 'ACTIVE', 'ONLINE', 'YES'].includes(v)) return 'AVAILABLE';
  if (['UNAVAILABLE', 'OUT_OF_STOCK', 'OUTOFSTOCK', 'SOLD_OUT', 'INACTIVE', 'OFFLINE', 'NO'].includes(v)) return 'UNAVAILABLE';
  if (['MAINTENANCE', 'MAINT', 'DOWN_FOR_MAINTENANCE'].includes(v)) return 'MAINTENANCE';
  return 'UNKNOWN';
}
function isStale(lastSyncedAt, staleAfterMs = DEFAULT_STALE_AFTER_MS, now = new Date()) {
  if (!lastSyncedAt) return true;
  const t = new Date(lastSyncedAt).getTime();
  if (Number.isNaN(t)) return true;
  return new Date(now).getTime() - t > staleAfterMs;
}
// Unknown or stale is NEVER reported as in stock.
function assessAvailability({ availability, lastSyncedAt, staleAfterMs = DEFAULT_STALE_AFTER_MS, now = new Date() } = {}) {
  const normalized = normalizeAvailability(availability);
  const stale = isStale(lastSyncedAt, staleAfterMs, now);
  const inStock = normalized === 'AVAILABLE' && !stale;
  const customerState = inStock ? 'AVAILABLE'
    : normalized === 'UNAVAILABLE' || normalized === 'MAINTENANCE' ? 'UNAVAILABLE' : 'UNKNOWN';
  return { availability: normalized, stale, inStock, customerState, lastSyncedAt: lastSyncedAt || null };
}

// ── Balance (per supplier; never combined, never fabricated) ────────────────
function buildBalanceRecord(input = {}) {
  const now = input.now ? new Date(input.now) : new Date();
  const staleAfterMs = input.staleAfterMs ?? DEFAULT_STALE_AFTER_MS;
  if (input.supported === false) {
    return {
      supplierId: input.supplierId ? String(input.supplierId) : null,
      supported: false, status: 'UNSUPPORTED', balance: null, currency: null,
      fetchedAt: null, stale: true, mock: Boolean(input.mock),
    };
  }
  const balance = input.balance === undefined || input.balance === null ? null : normalizeDecimal(input.balance);
  if (input.balance !== undefined && input.balance !== null && balance === null) fail('Invalid balance');
  if (balance !== null && !SUPPLIER_CURRENCIES.includes(input.currency)) fail('Invalid balance currency');
  const fetchedAt = input.fetchedAt ? new Date(input.fetchedAt) : (balance !== null ? now : null);
  const stale = balance === null || isStale(fetchedAt, staleAfterMs, now);
  return {
    supplierId: input.supplierId ? String(input.supplierId) : null,
    supported: true,
    status: balance === null ? 'UNKNOWN' : stale ? 'STALE' : 'OK',
    balance, currency: balance === null ? null : input.currency,
    fetchedAt: fetchedAt && !Number.isNaN(fetchedAt.getTime()) ? fetchedAt.toISOString() : null,
    stale, mock: Boolean(input.mock),
  };
}
function markBalanceStale(record, { now = new Date(), staleAfterMs = DEFAULT_STALE_AFTER_MS } = {}) {
  if (!record || record.supported === false || record.balance === null) return { ...record };
  const stale = isStale(record.fetchedAt, staleAfterMs, now);
  return { ...record, stale, status: stale ? 'STALE' : 'OK' };
}
// Balances stay per-supplier. `combined` is explicitly null: summing across
// suppliers/currencies would fabricate a number nobody can spend.
function summarizeBalances(records = [], opts = {}) {
  return {
    balances: records.map((r) => markBalanceStale(r, opts)),
    combined: null,
    note: 'Balances are per supplier and are never combined.',
  };
}

// ── External product normalization + sync preview (plan only) ───────────────
const cleanId = (v, max = 120) => (typeof v === 'string' || typeof v === 'number'
  ? String(v).trim().slice(0, max) || null : null);

function normalizeExternalVariant(raw, { supportedCurrencies } = {}) {
  const errors = []; const flags = [];
  if (!raw || typeof raw !== 'object') return { valid: false, errors: ['variant must be an object'], flags, variant: null };
  const externalVariantId = cleanId(raw.externalVariantId ?? raw.id ?? raw.variantId);
  const externalSku = cleanId(raw.externalSku ?? raw.sku) || '';
  if (!externalVariantId && !externalSku) errors.push('variant needs externalVariantId or sku');
  let cost = null;
  if (raw.cost === undefined || raw.cost === null || raw.cost === '') flags.push('MISSING_PRICE');
  else { cost = normalizeDecimal(raw.cost); if (cost === null) errors.push('invalid variant cost'); }
  const currency = raw.currency ? String(raw.currency).toUpperCase() : null;
  if (cost !== null && !currency) flags.push('MISSING_CURRENCY');
  if (currency && supportedCurrencies && !supportedCurrencies.includes(currency)) errors.push(`unsupported currency ${currency}`);
  return {
    valid: !errors.length, errors, flags,
    variant: errors.length ? null : {
      externalVariantId, externalSku,
      name: cleanId(raw.name, 200),
      cost, currency,
      availability: normalizeAvailability(raw.availability ?? raw.stockStatus),
    },
  };
}

function normalizeExternalProduct(raw, { supportedCurrencies } = {}) {
  const errors = []; const flags = [];
  if (!raw || typeof raw !== 'object' || Array.isArray(raw)) {
    return { valid: false, errors: ['external product must be an object'], flags, product: null };
  }
  const externalProductId = cleanId(raw.externalProductId ?? raw.id);
  const externalSku = cleanId(raw.externalSku ?? raw.sku) || '';
  const name = cleanId(raw.name ?? raw.supplierProductName, 200);
  if (!externalProductId) errors.push('externalProductId is required');
  if (!name) errors.push('name is required');
  let cost = null;
  const rawCost = raw.cost ?? raw.price ?? raw.supplierCost;
  if (rawCost === undefined || rawCost === null || rawCost === '') flags.push('MISSING_PRICE');
  else { cost = normalizeDecimal(rawCost); if (cost === null) errors.push('invalid cost (decimal string expected)'); }
  const currency = (raw.currency ?? raw.supplierCurrency)
    ? String(raw.currency ?? raw.supplierCurrency).toUpperCase() : null;
  if (cost !== null && !currency) flags.push('MISSING_CURRENCY');
  if (currency && !SUPPLIER_CURRENCIES.includes(currency)) errors.push(`unsupported currency ${currency}`);
  if (currency && supportedCurrencies && !supportedCurrencies.includes(currency)) errors.push(`currency ${currency} not supported by this supplier`);
  const variants = [];
  if (raw.variants !== undefined) {
    if (!Array.isArray(raw.variants)) errors.push('variants must be an array');
    else {
      const seen = new Set();
      for (const v of raw.variants) {
        const r = normalizeExternalVariant(v, { supportedCurrencies });
        errors.push(...r.errors); flags.push(...r.flags);
        if (r.variant) {
          const key = `${r.variant.externalVariantId || ''}|${r.variant.externalSku}`;
          if (seen.has(key)) flags.push('DUPLICATE_VARIANT');
          seen.add(key);
          variants.push(r.variant);
        }
      }
    }
  }
  return {
    valid: !errors.length, errors, flags: [...new Set(flags)],
    product: errors.length ? null : {
      externalProductId, externalSku, name, cost, currency,
      availability: normalizeAvailability(raw.availability ?? raw.stockStatus),
      variants,
    },
  };
}

const mappingKey = (m) => `${String(m.supplierId ?? '')}|${m.externalProductId ?? ''}|${m.externalSku ?? ''}`;
function findDuplicateMappings(mappings = []) {
  const byKey = new Map();
  for (const m of mappings) {
    const key = mappingKey(m);
    if (!byKey.has(key)) byKey.set(key, []);
    byKey.get(key).push(m);
  }
  return [...byKey.entries()].filter(([, rows]) => rows.length > 1)
    .map(([key, rows]) => ({ key, count: rows.length, ids: rows.map((r) => String(r._id ?? r.id ?? '')) }));
}

// Preview diff only. Nothing here writes, activates, overwrites, or reprices.
function buildSyncPreview({ supplierId, externalProducts = [], existingMappings = [], supportedCurrencies, now = new Date() } = {}) {
  if (!Array.isArray(externalProducts)) fail('externalProducts must be an array');
  const existingByKey = new Map();
  for (const m of existingMappings) {
    const key = `${m.externalProductId ?? ''}|${m.externalSku ?? ''}`;
    if (!existingByKey.has(key)) existingByKey.set(key, []);
    existingByKey.get(key).push(m);
  }
  const seenInBatch = new Set();
  const items = externalProducts.map((raw) => {
    const { valid, errors, flags, product } = normalizeExternalProduct(raw, { supportedCurrencies });
    if (!valid || !product) {
      return {
        externalProductId: cleanId(raw && (raw.externalProductId ?? raw.id)),
        externalSku: cleanId(raw && (raw.externalSku ?? raw.sku)) || '',
        status: 'INVALID', flags, errors, product: null, existingMappingId: null, changes: null,
      };
    }
    const key = `${product.externalProductId}|${product.externalSku}`;
    const itemFlags = [...flags];
    if (seenInBatch.has(key)) itemFlags.push('DUPLICATE_IN_BATCH');
    seenInBatch.add(key);
    const existing = existingByKey.get(key) || [];
    if (existing.length > 1) itemFlags.push('DUPLICATE_EXISTING_MAPPING');
    const current = existing[0] || null;
    let changes = null;
    let status = 'NEW';
    if (itemFlags.includes('DUPLICATE_IN_BATCH')) status = 'DUPLICATE';
    else if (current) {
      let price = null;
      if (product.cost !== null && current.supplierCost !== undefined && current.supplierCost !== null) {
        try {
          price = buildCostChange({
            previousCost: current.supplierCost, currentCost: product.cost,
            previousCurrency: current.supplierCurrency, currentCurrency: product.currency || current.supplierCurrency,
          });
        } catch (e) { itemFlags.push(e.code === 'CURRENCY_CHANGED' ? 'CURRENCY_CHANGED' : 'INVALID_EXISTING_COST'); }
      } else if (product.cost === null) itemFlags.push('MISSING_PRICE');
      const prevAvailability = normalizeAvailability(current.availability);
      const availability = { previous: prevAvailability, current: product.availability, changed: prevAvailability !== product.availability };
      changes = { price, availability };
      status = (price && price.direction !== 'UNCHANGED') || availability.changed ? 'CHANGED' : 'UNCHANGED';
    }
    return {
      externalProductId: product.externalProductId,
      externalSku: product.externalSku,
      status, flags: [...new Set(itemFlags)], errors: [],
      product,
      existingMappingId: current ? String(current._id ?? current.id ?? '') || null : null,
      changes,
    };
  });
  const summary = { total: items.length, new: 0, changed: 0, unchanged: 0, duplicate: 0, invalid: 0, missingPrice: 0 };
  for (const item of items) {
    if (item.status === 'NEW') summary.new += 1;
    else if (item.status === 'CHANGED') summary.changed += 1;
    else if (item.status === 'UNCHANGED') summary.unchanged += 1;
    else if (item.status === 'DUPLICATE') summary.duplicate += 1;
    else if (item.status === 'INVALID') summary.invalid += 1;
    if (item.flags.includes('MISSING_PRICE')) summary.missingPrice += 1;
  }
  return {
    supplierId: supplierId ? String(supplierId) : null,
    generatedAt: new Date(now).toISOString(),
    items,
    summary,
    plan: {
      autoActivate: false,
      autoOverwrite: false,
      sellingPriceChange: false,
      note: 'Preview only. An admin must approve mapping/cost changes; selling prices never change automatically.',
    },
  };
}

// ── Mapping validation ──────────────────────────────────────────────────────
const MAPPING_STATUSES_LIST = ['ACTIVE', 'INACTIVE', 'DISABLED'];
function isMappingUsable(mapping, supplier) {
  if (!mapping || mapping.status !== 'ACTIVE') return false;
  if (supplier && supplier.status !== 'ACTIVE') return false;
  return true;
}
function validateMapping(mapping, { supplier, existingMappings = [] } = {}) {
  const errors = []; const flags = [];
  if (!mapping || typeof mapping !== 'object') return { valid: false, usable: false, errors: ['mapping must be an object'], flags };
  if (!cleanId(mapping.productId)) errors.push('productId is required');
  if (!cleanId(mapping.supplierId)) errors.push('supplierId is required');
  if (!cleanId(mapping.externalProductId)) errors.push('externalProductId is required');
  if (mapping.externalSku !== undefined && mapping.externalSku !== null && typeof mapping.externalSku !== 'string') errors.push('externalSku must be a string');
  // Variant mapping fields (optional; both sides or neither is clearest)
  const hasInternalVariant = Boolean(cleanId(mapping.variantId ?? mapping.internalVariantId));
  const hasExternalVariant = Boolean(cleanId(mapping.externalVariantId));
  if (hasInternalVariant !== hasExternalVariant) flags.push('PARTIAL_VARIANT_MAPPING');
  if (mapping.supplierCost === undefined || mapping.supplierCost === null || mapping.supplierCost === '') flags.push('MISSING_PRICE');
  else if (normalizeDecimal(mapping.supplierCost) === null) errors.push('supplierCost must be a decimal string');
  if (mapping.supplierCurrency && !SUPPLIER_CURRENCIES.includes(mapping.supplierCurrency)) errors.push('invalid supplierCurrency');
  if (supplier && mapping.supplierCurrency && Array.isArray(supplier.supportedCurrencies)
    && !supplier.supportedCurrencies.includes(mapping.supplierCurrency)) errors.push('supplierCurrency not supported by supplier');
  const status = mapping.status ?? 'ACTIVE';
  if (!MAPPING_STATUSES_LIST.includes(status)) errors.push(`status must be one of ${MAPPING_STATUSES_LIST.join('/')}`);
  if (status !== 'ACTIVE') flags.push('MAPPING_DISABLED');
  const dupes = existingMappings.filter((m) => mappingKey(m) === mappingKey(mapping)
    && String(m._id ?? m.id ?? '') !== String(mapping._id ?? mapping.id ?? ''));
  if (dupes.length) errors.push('duplicate mapping for supplier + externalProductId + externalSku');
  const usable = !errors.length && isMappingUsable({ ...mapping, status }, supplier);
  return { valid: !errors.length, usable, errors, flags };
}
function buildMappingHistoryEntry({ mappingId, supplierId, action, actor, changes, reason, now = new Date() } = {}) {
  if (!action || typeof action !== 'string') fail('history action is required');
  return {
    mappingId: mappingId ? String(mappingId) : null,
    supplierId: supplierId ? String(supplierId) : null,
    action: action.slice(0, 60),
    actor: actor ? String(actor).slice(0, 80) : null,
    changes: changes ? redactSecrets(changes) : null,
    reason: reason ? sanitizeMessage(reason) : null,
    at: new Date(now).toISOString(),
  };
}

// ── Order preparation (draft only — no submission, refund, or completion) ──
function duplicateGuardKey({ supplierId, internalOrderId, externalProductId, externalVariantId } = {}) {
  return crypto.createHash('sha256')
    .update([supplierId, internalOrderId, externalProductId, externalVariantId || ''].map((v) => String(v ?? '')).join('|'))
    .digest('hex');
}
function buildSupplierOrderDraft(input = {}) {
  const internalOrderId = cleanId(input.internalOrderId ?? input.orderId, 80);
  const supplierId = cleanId(input.supplierId, 80);
  const externalProductId = cleanId(input.externalProductId);
  if (!internalOrderId) fail('internalOrderId is required');
  if (!supplierId) fail('supplierId is required');
  if (!externalProductId) fail('externalProductId is required');
  const costSnapshot = normalizeDecimal(input.costSnapshot ?? input.supplierCost);
  if (costSnapshot === null) fail('costSnapshot must be a decimal string');
  const currency = input.currency ?? input.supplierCurrency;
  if (!SUPPLIER_CURRENCIES.includes(currency)) fail('invalid currency');
  const quantity = input.quantity ?? 1;
  if (!Number.isInteger(quantity) || quantity < 1 || quantity > 1000) fail('quantity must be an integer 1-1000');
  const externalVariantId = cleanId(input.externalVariantId);
  const guardKey = duplicateGuardKey({ supplierId, internalOrderId, externalProductId, externalVariantId });
  return {
    internalOrderId,
    supplierId,
    mappingId: cleanId(input.mappingId, 80),
    externalProductId,
    externalSku: cleanId(input.externalSku) || '',
    externalVariantId,
    variantId: cleanId(input.variantId ?? input.internalVariantId, 80),
    quantity,
    costSnapshot,
    currency,
    correlationId: input.correlationId ? String(input.correlationId).slice(0, 80) : generateCorrelationId(),
    idempotencyKey: guardKey,
    duplicateGuardKey: guardKey,
    status: 'PREPARED',
    submissionStatus: 'NOT_SUBMITTED',
    submitted: false,
    supplierOrderId: null,
    mock: Boolean(input.mock),
    preparedAt: new Date(input.now || Date.now()).toISOString(),
  };
}
function checkDuplicateSubmission(draft, existing = []) {
  const key = draft && (draft.duplicateGuardKey || draft.idempotencyKey);
  if (!key) fail('draft has no duplicateGuardKey');
  const found = (existing || []).find((d) => d && (d.duplicateGuardKey === key || d.idempotencyKey === key));
  return { duplicate: Boolean(found), duplicateGuardKey: key, existing: found || null };
}
function assertNoDuplicateSubmission(draft, existing = []) {
  const { duplicate } = checkDuplicateSubmission(draft, existing);
  if (duplicate) {
    fail('Duplicate supplier order submission blocked', {
      status: 409, code: 'DUPLICATE_SUBMISSION', classification: 'client',
    });
  }
  return true;
}

// ── Mock adapter (MOCK ONLY — no network, every response labelled) ──────────
const MOCK_PRODUCTS = [
  { externalProductId: 'MOCK-1', externalSku: 'MOCK-SKU-1', name: 'Mock Product One', cost: '1.25', currency: 'USD', availability: 'AVAILABLE', variants: [{ externalVariantId: 'MOCK-1-A', externalSku: 'MOCK-SKU-1A', name: 'Mock Variant A', cost: '1.50', currency: 'USD', availability: 'AVAILABLE' }] },
  { externalProductId: 'MOCK-2', externalSku: 'MOCK-SKU-2', name: 'Mock Product Two', cost: '2.00', currency: 'USD', availability: 'UNAVAILABLE', variants: [] },
  { externalProductId: 'MOCK-3', externalSku: 'MOCK-SKU-3', name: 'Mock Product Three', cost: null, currency: 'USD', availability: 'UNKNOWN', variants: [] },
];
class MockSupplierAdapter {
  constructor(opts = {}) {
    this.mock = true;
    this.label = 'MOCK';
    this.supplierCode = opts.supplierCode || 'mock-supplier';
    this.capabilities = opts.capabilities || [...SUPPLIER_CAPABILITIES];
    this.products = opts.products || MOCK_PRODUCTS;
    this.balance = opts.balance ?? '100.00';
    this.currency = opts.currency || 'USD';
    this.scenario = opts.scenario || 'success';
    this.now = opts.now || (() => new Date());
    this.submittedKeys = new Set();
    this.calls = [];
  }

  _scenario(opts) { return (opts && opts.scenario) || this.scenario; }

  _record(method, scenario) { this.calls.push({ method, scenario, mock: true, at: new Date(this.now()).toISOString() }); }

  _maybeFail(scenario) {
    if (scenario === 'auth_fail') fail('MOCK authentication failed', { status: 401, code: 'MOCK_AUTH_FAILED', classification: 'auth' });
    if (scenario === 'maintenance') fail('MOCK supplier under maintenance', { status: 503, code: 'MOCK_MAINTENANCE', classification: 'maintenance' });
    if (scenario === 'timeout') fail('MOCK supplier call timed out', { status: 504, code: 'SUPPLIER_TIMEOUT', classification: 'timeout', retryable: true });
    if (scenario === 'server_error') fail('MOCK supplier server error', { status: 500, code: 'MOCK_SERVER_ERROR', classification: 'server', retryable: true });
    if (scenario === 'rate_limit') fail('MOCK rate limited', { status: 429, code: 'MOCK_RATE_LIMIT', classification: 'rate_limit', retryable: true });
  }

  async testAuth(opts = {}) {
    assertCapability(this, 'AUTH_TEST');
    const scenario = this._scenario(opts);
    this._record('testAuth', scenario);
    this._maybeFail(scenario === 'fail' ? 'auth_fail' : scenario);
    return { mock: true, label: 'MOCK', ok: true, supplierCode: this.supplierCode, checkedAt: new Date(this.now()).toISOString() };
  }

  async getBalance(opts = {}) {
    assertCapability(this, 'BALANCE');
    const scenario = this._scenario(opts);
    this._record('getBalance', scenario);
    this._maybeFail(scenario);
    return buildBalanceRecord({
      supplierId: opts.supplierId || this.supplierCode,
      balance: this.balance, currency: this.currency,
      fetchedAt: this.now(), now: this.now(), mock: true,
    });
  }

  async listProducts(opts = {}) {
    assertCapability(this, 'PRODUCT_LIST');
    const scenario = this._scenario(opts);
    this._record('listProducts', scenario);
    this._maybeFail(scenario);
    let products = this.products.map((p) => ({ ...p, variants: (p.variants || []).map((v) => ({ ...v })) }));
    if (scenario === 'price_change') {
      products = products.map((p, i) => (i === 0 && p.cost ? { ...p, cost: '1.75', availability: 'UNAVAILABLE' } : p));
    }
    return { mock: true, label: 'MOCK', supplierCode: this.supplierCode, products, fetchedAt: new Date(this.now()).toISOString() };
  }

  async getAvailability(externalProductId, opts = {}) {
    assertCapability(this, 'AVAILABILITY');
    const scenario = this._scenario(opts);
    this._record('getAvailability', scenario);
    this._maybeFail(scenario);
    const product = this.products.find((p) => p.externalProductId === externalProductId);
    const assessed = assessAvailability({
      availability: product ? product.availability : 'UNKNOWN',
      lastSyncedAt: this.now(), now: this.now(),
    });
    return { mock: true, label: 'MOCK', externalProductId, ...assessed };
  }

  // Mock submission only: records the idempotency key in memory so the
  // duplicate path can be exercised. Nothing leaves this process.
  async createOrder(draft, opts = {}) {
    assertCapability(this, 'CREATE_ORDER');
    const scenario = this._scenario(opts);
    this._record('createOrder', scenario);
    if (!draft || !draft.duplicateGuardKey) fail('MOCK createOrder needs a prepared draft with duplicateGuardKey');
    if (scenario === 'duplicate' || this.submittedKeys.has(draft.duplicateGuardKey)) {
      fail('MOCK duplicate supplier order', { status: 409, code: 'DUPLICATE_SUBMISSION', classification: 'client' });
    }
    this._maybeFail(scenario === 'fail' ? 'server_error' : scenario);
    this.submittedKeys.add(draft.duplicateGuardKey);
    return {
      mock: true, label: 'MOCK', ok: true,
      supplierOrderId: `MOCK-ORDER-${draft.duplicateGuardKey.slice(0, 12)}`,
      internalOrderId: draft.internalOrderId,
      correlationId: draft.correlationId,
      status: 'MOCK_SUBMITTED',
    };
  }

  async getOrderStatus(supplierOrderId, opts = {}) {
    assertCapability(this, 'ORDER_STATUS');
    const scenario = this._scenario(opts);
    this._record('getOrderStatus', scenario);
    this._maybeFail(scenario);
    return { mock: true, label: 'MOCK', supplierOrderId, status: 'MOCK_COMPLETED' };
  }

  async verifyPlayer(playerId, opts = {}) {
    assertCapability(this, 'VERIFY_PLAYER');
    const scenario = this._scenario(opts);
    this._record('verifyPlayer', scenario);
    this._maybeFail(scenario);
    return { mock: true, label: 'MOCK', playerId: String(playerId ?? ''), verified: scenario !== 'fail' };
  }
}
const createMockSupplierAdapter = (opts) => new MockSupplierAdapter(opts);

module.exports = {
  SupplierError,
  SUPPLIER_CAPABILITIES, CAPABILITIES: SUPPLIER_CAPABILITIES,
  SUPPLIER_AUTH_TYPES, SUPPLIER_AVAILABILITY_STATES, SUPPLIER_CURRENCIES,
  SUPPLIER_LOG_TYPES, SUPPLIER_ERROR_CLASSIFICATIONS,
  IDEMPOTENT_OPERATIONS, NON_IDEMPOTENT_OPERATIONS, CONNECTOR_METHODS,
  DEFAULT_TIMEOUT_MS, DEFAULT_STALE_AFTER_MS,
  checkSupplierConfig, validateSupplierConfig, validateApiBaseUrl,
  isPrivateOrReservedHost, validateCredentialRef,
  buildAuthHeaders, verifyHmacSignature, maskSecret, redactSecrets, sanitizeMessage,
  generateCorrelationId, classifySupplierFailure,
  withTimeout, withRetry, computeBackoffDelay, createCircuitBreaker, createRateLimiter,
  validateConnector, assertCapability, callConnector,
  buildSupplierApiLogEntry, matchesSupplierLogFilter, filterSupplierApiLogs,
  normalizeAvailability, isStale, assessAvailability,
  buildBalanceRecord, markBalanceStale, summarizeBalances,
  normalizeDecimal, parseDecimalToUnits, formatUnits, buildCostChange,
  normalizeExternalProduct, normalizeExternalVariant, buildSyncPreview,
  findDuplicateMappings, validateMapping, isMappingUsable, buildMappingHistoryEntry,
  duplicateGuardKey, buildSupplierOrderDraft, checkDuplicateSubmission, assertNoDuplicateSubmission,
  MockSupplierAdapter, createMockSupplierAdapter, MOCK_PRODUCTS,
};
