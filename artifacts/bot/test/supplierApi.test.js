const test = require('node:test');
const assert = require('node:assert/strict');
const crypto = require('node:crypto');
const core = require('../../../lib/product-core');

// Phase 7 supplier connector core: framework + mock only, no network.
const validConfig = {
  code: 'acme', name: 'Acme', supplierType: 'API', status: 'ACTIVE',
  supportedCurrencies: ['USD'], supportedCapabilities: ['BALANCE', 'PRODUCT_LIST', 'CREATE_ORDER'],
  apiBaseUrl: 'https://api.acme.example.com/v1', authType: 'API_KEY', credentialRef: 'SUPPLIER_ACME',
};

// ── Config validation ───────────────────────────────────────────────────────
test('config: valid API supplier normalizes with reliability defaults', () => {
  const c = core.validateSupplierConfig(validConfig);
  assert.equal(c.code, 'acme');
  assert.equal(c.apiBaseUrl, 'https://api.acme.example.com/v1');
  assert.equal(c.timeoutMs, core.DEFAULT_TIMEOUT_MS);
  assert.equal(c.maxRetries, 2);
  assert.ok(!('apiKey' in c) && !JSON.stringify(c).includes('secret-value'));
});

test('config: invalid fields are all collected, not just the first', () => {
  const r = core.checkSupplierConfig({
    code: 'BAD CODE!', name: '', supplierType: 'OTHER', status: 'LIVE',
    supportedCurrencies: ['EUR'], supportedCapabilities: ['FLY'],
    authType: 'OAUTH', timeoutMs: 5, maxRetries: 99, retryBaseDelayMs: 1,
  });
  assert.equal(r.valid, false);
  assert.equal(r.config, null);
  assert.ok(r.errors.length >= 8, r.errors.join('; '));
  assert.throws(() => core.validateSupplierConfig({}), (e) => e.code === 'INVALID_SUPPLIER_CONFIG' && e.errors.length > 1);
});

test('config: raw secrets rejected; credentialRef must be an env var name', () => {
  assert.equal(core.checkSupplierConfig({ ...validConfig, apiKey: 'sk-live-123' }).valid, false);
  for (const bad of ['sk-live-123456', 'supplier_acme', 'SUPPLIER-acme', 'ACME_KEY', 'SUPPLIER_ACME ']) {
    assert.equal(core.checkSupplierConfig({ ...validConfig, credentialRef: bad }).valid, false, bad);
  }
  // auth without a credentialRef, and ACTIVE API supplier without a base URL
  assert.equal(core.checkSupplierConfig({ ...validConfig, credentialRef: null }).valid, false);
  assert.equal(core.checkSupplierConfig({ ...validConfig, apiBaseUrl: null }).valid, false);
  // MANUAL supplier needs neither
  const manual = core.validateSupplierConfig({ code: 'manual1', name: 'Manual', supplierType: 'MANUAL', status: 'ACTIVE' });
  assert.equal(manual.apiBaseUrl, null);
  assert.equal(manual.authType, 'NONE');
});

test('config: timeout/retry bounds enforced', () => {
  for (const patch of [{ timeoutMs: 99 }, { timeoutMs: 60001 }, { timeoutMs: 1.5 }, { maxRetries: -1 }, { maxRetries: 6 },
    { retryBaseDelayMs: 5000, retryMaxDelayMs: 100 }]) {
    assert.equal(core.checkSupplierConfig({ ...validConfig, ...patch }).valid, false, JSON.stringify(patch));
  }
  assert.equal(core.checkSupplierConfig({ ...validConfig, timeoutMs: 100, maxRetries: 0 }).valid, true);
});

// ── SSRF guard ──────────────────────────────────────────────────────────────
test('ssrf: private/loopback/link-local/metadata/reserved hosts rejected', () => {
  const blocked = [
    'https://127.0.0.1/v1', 'https://10.0.0.5/', 'https://172.16.1.1/', 'https://172.31.255.1/',
    'https://192.168.1.1/', 'https://169.254.169.254/latest/meta-data/', 'https://0.0.0.0/',
    'https://100.64.0.1/', 'https://[::1]/', 'https://[fe80::1]/', 'https://[fd00::1]/',
    'https://[::ffff:127.0.0.1]/', 'https://localhost/', 'https://api.localhost/',
    'https://metadata.google.internal/', 'https://db.internal/', 'https://intranet/',
    'https://2130706433/', 'https://0x7f000001/',
  ];
  for (const url of blocked) {
    assert.throws(() => core.validateApiBaseUrl(url), /private|https/, url);
  }
  assert.equal(core.validateApiBaseUrl('https://api.acme.example.com/v1'), 'https://api.acme.example.com/v1');
  assert.equal(core.isPrivateOrReservedHost('8.8.8.8'), false);
  assert.equal(core.isPrivateOrReservedHost('172.32.0.1'), false);
});

test('ssrf: scheme, credentials-in-URL, query; http only for opted-in localhost', () => {
  assert.throws(() => core.validateApiBaseUrl('http://api.acme.example.com/'), /https/);
  assert.throws(() => core.validateApiBaseUrl('ftp://api.acme.example.com/'), /https/);
  assert.throws(() => core.validateApiBaseUrl('https://user:pass@api.acme.example.com/'), /credentials/);
  assert.throws(() => core.validateApiBaseUrl('https://api.acme.example.com/?key=1'), /query/);
  assert.throws(() => core.validateApiBaseUrl('not a url'), /Invalid/);
  assert.throws(() => core.validateApiBaseUrl('http://localhost:8080/'), /https/);
  assert.equal(core.validateApiBaseUrl('http://localhost:8080/', { allowHttpLocalhost: true }), 'http://localhost:8080');
  // the opt-in never opens http to a public host, nor https to loopback
  assert.throws(() => core.validateApiBaseUrl('http://api.acme.example.com/', { allowHttpLocalhost: true }), /https/);
  assert.throws(() => core.validateApiBaseUrl('https://127.0.0.1/', { allowHttpLocalhost: true }), /private/);
});

// ── Auth headers + secret hygiene ───────────────────────────────────────────
test('auth headers: NONE, API_KEY, BEARER, BASIC, HMAC', () => {
  assert.deepEqual(core.buildAuthHeaders('NONE', null), {});
  assert.deepEqual(core.buildAuthHeaders('API_KEY', 'k-123'), { 'X-API-Key': 'k-123' });
  assert.deepEqual(core.buildAuthHeaders('API_KEY', 'k-123', { apiKeyHeader: 'X-Acme-Key' }), { 'X-Acme-Key': 'k-123' });
  assert.deepEqual(core.buildAuthHeaders('BEARER', 'tok'), { Authorization: 'Bearer tok' });
  const basic = core.buildAuthHeaders('BASIC', 'pass', { username: 'user' });
  assert.equal(Buffer.from(basic.Authorization.slice(6), 'base64').toString(), 'user:pass');
  const hmac = core.buildAuthHeaders('HMAC', 'shh', { timestamp: '1700000000', body: '{"a":1}' });
  const expected = crypto.createHmac('sha256', 'shh').update('1700000000.{"a":1}').digest('hex');
  assert.deepEqual(hmac, { 'X-Timestamp': '1700000000', 'X-Signature': expected });
  assert.equal(core.verifyHmacSignature('shh', '1700000000', '{"a":1}', expected), true);
  assert.equal(core.verifyHmacSignature('shh', '1700000000', '{"a":2}', expected), false);
  assert.equal(core.verifyHmacSignature('wrong', '1700000000', '{"a":1}', expected), false);
});

test('auth headers: missing secret / bad type fails without leaking', () => {
  for (const type of ['API_KEY', 'BEARER', 'BASIC', 'HMAC']) {
    assert.throws(() => core.buildAuthHeaders(type, ''), (e) => e.code === 'AUTH_NOT_CONFIGURED' && e.classification === 'auth');
  }
  assert.throws(() => core.buildAuthHeaders('OAUTH', 'x'), /Invalid authType/);
  assert.throws(() => core.buildAuthHeaders('BASIC', 'no-colon'), /BASIC/);
});

test('redaction: deep, key-based, string-based, non-mutating; masking', () => {
  const input = {
    supplier: 'acme', apiKey: 'sk-1', nested: { Authorization: 'Bearer abc', note: 'token=xyz done', list: [{ password: 'p' }] },
    url: 'https://user:pass@api.example.com/', credentialRef: 'SUPPLIER_ACME',
  };
  const out = core.redactSecrets(input, ['sk-1']);
  const s = JSON.stringify(out);
  for (const leak of ['sk-1', 'Bearer abc', 'xyz', 'user:pass', '"p"']) assert.ok(!s.includes(leak), leak);
  assert.equal(input.apiKey, 'sk-1'); // original untouched
  assert.equal(core.maskSecret('sk-live-12345678'), '****5678');
  assert.equal(core.maskSecret('short'), '****');
  assert.equal(core.maskSecret(''), null);
  assert.ok(!core.sanitizeMessage('failed with Bearer abc.def and api_key=zzz').includes('abc.def'));
});

// ── Connector interface ─────────────────────────────────────────────────────
test('connector: declared capability needs its method; unsupported is explicit', async () => {
  assert.equal(core.validateConnector(core.createMockSupplierAdapter()).valid, true);
  const broken = { capabilities: ['BALANCE', 'FLY'] };
  const r = core.validateConnector(broken);
  assert.equal(r.valid, false);
  assert.ok(r.errors.some((e) => e.includes('getBalance')) && r.errors.some((e) => e.includes('FLY')));
  const limited = core.createMockSupplierAdapter({ capabilities: ['BALANCE'] });
  assert.equal((await core.callConnector(limited, 'BALANCE')).mock, true);
  await assert.rejects(core.callConnector(limited, 'CREATE_ORDER', {}),
    (e) => e.code === 'UNSUPPORTED' && e.classification === 'unsupported' && e.retryable === false);
  await assert.rejects(core.callConnector({}, 'BALANCE'), (e) => e.code === 'UNSUPPORTED');
});

// ── Reliability ─────────────────────────────────────────────────────────────
test('timeout: slow call rejects as classified timeout, fast call passes', async () => {
  assert.equal(await core.withTimeout(async () => 'ok', 1000), 'ok');
  await assert.rejects(core.withTimeout(() => new Promise((r) => setTimeout(r, 200)), 20),
    (e) => e.code === 'SUPPLIER_TIMEOUT' && e.classification === 'timeout' && e.retryable === true);
});

test('retry: idempotent op retries retryable failures with backoff', async () => {
  let calls = 0; const delays = [];
  const result = await core.withRetry(async () => {
    calls += 1;
    if (calls < 3) throw Object.assign(new Error('boom'), { status: 503 });
    return 'ok';
  }, { operation: 'BALANCE', maxRetries: 3, sleep: async (ms) => delays.push(ms), random: () => 0 });
  assert.equal(result, 'ok');
  assert.equal(calls, 3);
  assert.deepEqual(delays, [125, 250]); // equal jitter, random=0
  assert.equal(core.computeBackoffDelay(10, { baseDelayMs: 250, maxDelayMs: 5000, random: () => 1 }), 5000);
});

test('retry: createOrder is NEVER blind-retried; non-retryable stops early', async () => {
  for (const operation of ['CREATE_ORDER', 'TOPUP', 'DIGITAL_CODE', undefined]) {
    let calls = 0;
    await assert.rejects(core.withRetry(async () => {
      calls += 1;
      throw Object.assign(new Error('timed out'), { code: 'SUPPLIER_TIMEOUT' });
    }, { operation, maxRetries: 5, sleep: async () => {} }));
    assert.equal(calls, 1, String(operation));
  }
  let calls = 0;
  await assert.rejects(core.withRetry(async () => {
    calls += 1;
    throw Object.assign(new Error('unauthorized'), { status: 401 });
  }, { operation: 'BALANCE', maxRetries: 5, sleep: async () => {} }));
  assert.equal(calls, 1); // auth failure is not retryable
});

test('failure classification: auth/timeout/rate/server/client/maintenance/unknown', () => {
  const cases = [
    [{ status: 401 }, 'auth', false], [{ status: 403 }, 'auth', false],
    [{ status: 408 }, 'timeout', true], [{ code: 'ETIMEDOUT' }, 'timeout', true],
    [{ status: 429 }, 'rate_limit', true], [{ status: 500 }, 'server', true],
    [{ status: 503, message: 'under maintenance' }, 'maintenance', false],
    [{ status: 400 }, 'client', false], [{ code: 'ECONNRESET' }, 'network', true],
    [new Error('???'), 'unknown', false],
  ];
  for (const [err, classification, retryable] of cases) {
    const r = core.classifySupplierFailure(err);
    assert.equal(r.classification, classification, JSON.stringify(err));
    assert.equal(r.retryable, retryable, JSON.stringify(err));
  }
});

test('circuit breaker: opens at threshold, half-open probe, closes on success', async () => {
  let now = 1000;
  const breaker = core.createCircuitBreaker({ failureThreshold: 2, resetTimeoutMs: 5000, now: () => now });
  const failOnce = () => breaker.execute(async () => { throw new Error('down'); });
  await assert.rejects(failOnce(), /down/);
  await assert.rejects(failOnce(), /down/);
  assert.equal(breaker.state(), 'OPEN');
  await assert.rejects(breaker.execute(async () => 'never'), (e) => e.code === 'CIRCUIT_OPEN');
  now += 5000; // half-open: one probe allowed
  await assert.rejects(failOnce(), /down/);
  assert.equal(breaker.state(), 'OPEN'); // probe failed -> open again
  now += 5000;
  assert.equal(await breaker.execute(async () => 'ok'), 'ok');
  assert.equal(breaker.state(), 'CLOSED');
  assert.equal(breaker.snapshot().failures, 0);
});

test('rate limiter: token bucket with injectable clock', () => {
  let now = 0;
  const limiter = core.createRateLimiter({ capacity: 2, refillPerSecond: 1, now: () => now });
  assert.equal(limiter.tryAcquire().allowed, true);
  assert.equal(limiter.tryAcquire().allowed, true);
  const denied = limiter.tryAcquire();
  assert.equal(denied.allowed, false);
  assert.equal(denied.retryAfterMs, 1000);
  now += 1000;
  assert.equal(limiter.tryAcquire().allowed, true);
  assert.match(core.generateCorrelationId(), /^sup_[0-9a-f-]{36}$/);
});

// ── Sanitized logs ──────────────────────────────────────────────────────────
test('api log: allow-listed + sanitized, headers/payloads/secrets stripped', () => {
  const entry = core.buildSupplierApiLogEntry({
    supplierId: 's1', supplierCode: 'acme', type: 'CREATE_ORDER', durationMs: 42.6,
    httpStatus: 401, success: false, correlationId: 'corr-1',
    message: 'auth failed Bearer abc.def api_key=zzz',
    headers: { Authorization: 'Bearer abc.def' }, payload: { apiKey: 'zzz' }, apiKey: 'zzz',
  });
  assert.deepEqual(Object.keys(entry).sort(), ['classification', 'correlationId', 'durationMs', 'errorCode',
    'httpStatus', 'message', 'mock', 'success', 'supplierCode', 'supplierId', 'time', 'type']);
  const s = JSON.stringify(entry);
  assert.ok(!s.includes('abc.def') && !s.includes('zzz'));
  assert.equal(entry.durationMs, 43);
  const ok = core.buildSupplierApiLogEntry({ supplierId: 's1', type: 'BALANCE', httpStatus: 200 });
  assert.equal(ok.success, true);
  assert.equal(ok.errorCode, null);
  assert.ok(ok.correlationId);
});

test('api log filters: supplier/type/date/status/error', () => {
  const entries = [
    core.buildSupplierApiLogEntry({ supplierId: 's1', type: 'BALANCE', time: '2027-01-01T00:00:00Z', httpStatus: 200 }),
    core.buildSupplierApiLogEntry({ supplierId: 's1', type: 'CREATE_ORDER', time: '2027-01-02T00:00:00Z', httpStatus: 429, errorCode: 'RATE', classification: 'rate_limit' }),
    core.buildSupplierApiLogEntry({ supplierId: 's2', type: 'BALANCE', time: '2027-01-03T00:00:00Z', httpStatus: 500, errorCode: 'SRV', classification: 'server' }),
  ];
  assert.equal(core.filterSupplierApiLogs(entries, { supplierId: 's1' }).length, 2);
  assert.equal(core.filterSupplierApiLogs(entries, { type: 'BALANCE' }).length, 2);
  assert.equal(core.filterSupplierApiLogs(entries, { status: 'failure' }).length, 2);
  assert.equal(core.filterSupplierApiLogs(entries, { status: 'success' }).length, 1);
  assert.equal(core.filterSupplierApiLogs(entries, { errorCode: 'RATE' }).length, 1);
  assert.equal(core.filterSupplierApiLogs(entries, { classification: 'server' }).length, 1);
  assert.equal(core.filterSupplierApiLogs(entries, { from: '2027-01-02T00:00:00Z', to: '2027-01-02T23:59:59Z' }).length, 1);
  assert.equal(core.filterSupplierApiLogs(entries, {}).length, 3);
});

// ── Sync preview ────────────────────────────────────────────────────────────
const existing = [
  { _id: 'm1', supplierId: 's1', externalProductId: 'X1', externalSku: 'A', supplierCost: '1.25', supplierCurrency: 'USD', availability: 'AVAILABLE', status: 'ACTIVE' },
  { _id: 'm2', supplierId: 's1', externalProductId: 'X2', externalSku: '', supplierCost: '2.00', supplierCurrency: 'USD', availability: 'AVAILABLE', status: 'ACTIVE' },
];

test('sync preview: new/changed/unchanged with price + availability diff', () => {
  const preview = core.buildSyncPreview({
    supplierId: 's1', supportedCurrencies: ['USD'], existingMappings: existing,
    externalProducts: [
      { id: 'X1', sku: 'A', name: 'One', cost: '1.75', currency: 'USD', availability: 'out_of_stock' },
      { id: 'X2', name: 'Two', cost: '2.0', currency: 'USD', availability: 'AVAILABLE' },
      { id: 'X3', name: 'Three', cost: '3.50', currency: 'USD', availability: 'AVAILABLE',
        variants: [{ id: 'X3-A', sku: 'A', name: 'V', cost: '3.75', currency: 'USD' }] },
    ],
  });
  assert.deepEqual(preview.summary, { total: 3, new: 1, changed: 1, unchanged: 1, duplicate: 0, invalid: 0, missingPrice: 0 });
  const [changed, unchanged, fresh] = preview.items;
  assert.equal(changed.status, 'CHANGED');
  assert.equal(changed.existingMappingId, 'm1');
  assert.deepEqual(
    { p: changed.changes.price.previous, c: changed.changes.price.current, d: changed.changes.price.change, dir: changed.changes.price.direction },
    { p: '1.25', c: '1.75', d: '0.5', dir: 'INCREASE' });
  assert.deepEqual(changed.changes.availability, { previous: 'AVAILABLE', current: 'UNAVAILABLE', changed: true });
  assert.equal(unchanged.status, 'UNCHANGED');
  assert.equal(fresh.status, 'NEW');
  assert.equal(fresh.product.variants[0].externalVariantId, 'X3-A');
  // plan only: never auto-activate / overwrite / reprice
  assert.deepEqual(
    { a: preview.plan.autoActivate, o: preview.plan.autoOverwrite, s: preview.plan.sellingPriceChange },
    { a: false, o: false, s: false });
});

test('sync preview: duplicates in batch + existing, invalid, missing price', () => {
  const preview = core.buildSyncPreview({
    supplierId: 's1', supportedCurrencies: ['USD'],
    existingMappings: [...existing, { ...existing[0], _id: 'm1b' }],
    externalProducts: [
      { id: 'X1', sku: 'A', name: 'One', cost: '1.25', currency: 'USD' },
      { id: 'X1', sku: 'A', name: 'One again', cost: '1.25', currency: 'USD' },
      { id: 'X4', name: 'No price', currency: 'USD' },
      { name: 'No id', cost: '1', currency: 'USD' },
      { id: 'X5', name: 'Bad cost', cost: '1.2.3', currency: 'USD' },
      { id: 'X6', name: 'Wrong currency', cost: '1', currency: 'MMK' },
      { id: 'X7', name: 'Currency switch', cost: '1', currency: 'USD' },
    ],
  });
  const byId = Object.fromEntries(preview.items.map((i) => [i.externalProductId, i]));
  assert.ok(byId.X1.flags.includes('DUPLICATE_EXISTING_MAPPING'));
  assert.equal(preview.items[1].status, 'DUPLICATE');
  assert.ok(preview.items[1].flags.includes('DUPLICATE_IN_BATCH'));
  assert.equal(byId.X4.status, 'NEW');
  assert.ok(byId.X4.flags.includes('MISSING_PRICE'));
  assert.equal(byId.X4.product.cost, null);
  assert.equal(preview.items[3].status, 'INVALID');
  assert.equal(byId.X5.status, 'INVALID');
  assert.equal(byId.X6.status, 'INVALID'); // MMK not in supportedCurrencies
  assert.equal(preview.summary.missingPrice, 1);
  // inputs not mutated
  assert.equal(existing[0].supplierCost, '1.25');
});

test('external product normalization: aliases, variants, duplicate variant flag', () => {
  const r = core.normalizeExternalProduct({
    externalProductId: 42, sku: 'S', supplierProductName: 'N', price: 1.5, currency: 'usd', stockStatus: 'in stock',
    variants: [{ id: 'v1', sku: 'a' }, { id: 'v1', sku: 'a' }, { name: 'no ids' }],
  });
  assert.equal(r.valid, false); // third variant has no id/sku
  assert.ok(r.flags.includes('DUPLICATE_VARIANT') && r.flags.includes('MISSING_PRICE'));
  const ok = core.normalizeExternalProduct({ id: 'X', name: 'N', cost: '0.10', currency: 'USD', availability: 'maintenance' });
  assert.equal(ok.product.cost, '0.1');
  assert.equal(ok.product.availability, 'MAINTENANCE');
});

// ── Cost sync (decimal-safe) ────────────────────────────────────────────────
test('cost change: decimal-safe, direction, percent, currency preserved', () => {
  // 0.1 + 0.2 class float error must not appear
  assert.deepEqual(core.buildCostChange({ previousCost: '0.1', currentCost: '0.3', currency: 'USD' }),
    { previous: '0.1', current: '0.3', change: '0.2', direction: 'INCREASE', percentChange: '200', currency: 'USD' });
  assert.equal(core.buildCostChange({ previousCost: '2', currentCost: '1.5', currency: 'MMK' }).change, '-0.5');
  assert.equal(core.buildCostChange({ previousCost: '2', currentCost: '2.00', currency: 'MMK' }).direction, 'UNCHANGED');
  assert.equal(core.buildCostChange({ previousCost: '0', currentCost: '1', currency: 'USD' }).percentChange, null);
  assert.equal(core.normalizeDecimal('0001.500'), '1.5');
  assert.equal(core.normalizeDecimal('-1'), null);
  assert.equal(core.normalizeDecimal('1e3'), null);
  assert.throws(() => core.buildCostChange({ previousCost: 'x', currentCost: '1', currency: 'USD' }), /previousCost/);
  assert.throws(() => core.buildCostChange({ previousCost: '1', currentCost: '1', previousCurrency: 'USD', currentCurrency: 'MMK' }),
    (e) => e.code === 'CURRENCY_CHANGED');
  assert.throws(() => core.buildCostChange({ previousCost: '1', currentCost: '1', currency: 'EUR' }), /currency/);
});

// ── Availability ────────────────────────────────────────────────────────────
test('availability: normalization, unknown/stale never in stock, customer-safe', () => {
  assert.equal(core.normalizeAvailability('in_stock'), 'AVAILABLE');
  assert.equal(core.normalizeAvailability(false), 'UNAVAILABLE');
  assert.equal(core.normalizeAvailability('MAINTENANCE'), 'MAINTENANCE');
  assert.equal(core.normalizeAvailability('whatever'), 'UNKNOWN');
  assert.equal(core.normalizeAvailability(null), 'UNKNOWN');
  const now = new Date('2027-01-02T12:00:00Z');
  const fresh = core.assessAvailability({ availability: 'AVAILABLE', lastSyncedAt: '2027-01-02T11:30:00Z', now });
  assert.deepEqual({ i: fresh.inStock, c: fresh.customerState, s: fresh.stale }, { i: true, c: 'AVAILABLE', s: false });
  const stale = core.assessAvailability({ availability: 'AVAILABLE', lastSyncedAt: '2027-01-01T00:00:00Z', now });
  assert.deepEqual({ i: stale.inStock, c: stale.customerState, s: stale.stale }, { i: false, c: 'UNKNOWN', s: true });
  const unknown = core.assessAvailability({ availability: 'UNKNOWN', lastSyncedAt: now, now });
  assert.equal(unknown.inStock, false);
  assert.equal(unknown.customerState, 'UNKNOWN');
  assert.equal(core.assessAvailability({ availability: 'MAINTENANCE', lastSyncedAt: now, now }).customerState, 'UNAVAILABLE');
  assert.equal(core.isStale(null, 1000, now), true);
});

// ── Balance ─────────────────────────────────────────────────────────────────
test('balance: per-supplier, stale, unsupported, never combined/fabricated', () => {
  const now = new Date('2027-01-02T12:00:00Z');
  const ok = core.buildBalanceRecord({ supplierId: 's1', balance: '100.50', currency: 'USD', fetchedAt: now, now });
  assert.deepEqual({ s: ok.status, b: ok.balance, stale: ok.stale }, { s: 'OK', b: '100.5', stale: false });
  const old = core.buildBalanceRecord({ supplierId: 's1', balance: '5', currency: 'USD', fetchedAt: '2027-01-01T00:00:00Z', now });
  assert.equal(old.status, 'STALE');
  assert.equal(core.markBalanceStale(ok, { now: new Date('2027-01-03T12:00:00Z') }).status, 'STALE');
  const unsupported = core.buildBalanceRecord({ supplierId: 's2', supported: false });
  assert.deepEqual({ s: unsupported.status, b: unsupported.balance }, { s: 'UNSUPPORTED', b: null });
  const unknown = core.buildBalanceRecord({ supplierId: 's3' });
  assert.deepEqual({ s: unknown.status, b: unknown.balance }, { s: 'UNKNOWN', b: null });
  assert.throws(() => core.buildBalanceRecord({ supplierId: 's1', balance: 'abc', currency: 'USD' }), /balance/);
  const summary = core.summarizeBalances([ok, unsupported], { now });
  assert.equal(summary.combined, null);
  assert.equal(summary.balances.length, 2);
});

// ── Mapping validation ──────────────────────────────────────────────────────
test('mapping: duplicate, variant fields, disabled not usable, history sanitized', () => {
  const supplier = { status: 'ACTIVE', supportedCurrencies: ['USD'] };
  const mapping = {
    _id: 'm9', productId: 'p1', supplierId: 's1', externalProductId: 'X1', externalSku: 'A',
    supplierCost: '1.25', supplierCurrency: 'USD', status: 'ACTIVE',
    variantId: 'v1', externalVariantId: 'ev1',
  };
  assert.deepEqual(core.validateMapping(mapping, { supplier }), { valid: true, usable: true, errors: [], flags: [] });
  const dup = core.validateMapping({ ...mapping, _id: 'other' }, { supplier, existingMappings: [mapping] });
  assert.equal(dup.valid, false);
  assert.ok(dup.errors[0].includes('duplicate'));
  assert.equal(core.findDuplicateMappings([mapping, { ...mapping, _id: 'x' }, { ...mapping, externalSku: 'B' }]).length, 1);
  const partial = core.validateMapping({ ...mapping, externalVariantId: null }, { supplier });
  assert.ok(partial.flags.includes('PARTIAL_VARIANT_MAPPING'));
  for (const status of ['INACTIVE', 'DISABLED']) {
    const r = core.validateMapping({ ...mapping, status }, { supplier });
    assert.equal(r.usable, false, status);
    assert.ok(r.flags.includes('MAPPING_DISABLED'));
  }
  assert.equal(core.isMappingUsable(mapping, { status: 'DISABLED' }), false);
  assert.equal(core.validateMapping({ ...mapping, supplierCurrency: 'MMK' }, { supplier }).valid, false);
  assert.ok(core.validateMapping({ ...mapping, supplierCost: null }, { supplier }).flags.includes('MISSING_PRICE'));
  const history = core.buildMappingHistoryEntry({
    mappingId: 'm9', supplierId: 's1', action: 'COST_UPDATED', actor: 'admin',
    changes: { supplierCost: { from: '1.25', to: '1.75' }, apiKey: 'leak' }, reason: 'sync Bearer abc',
  });
  assert.ok(!JSON.stringify(history).includes('leak') && !JSON.stringify(history).includes('Bearer abc'));
});

// ── Order draft ─────────────────────────────────────────────────────────────
test('order draft: prepared/not-submitted, cost snapshot, duplicate guard', () => {
  const draft = core.buildSupplierOrderDraft({
    internalOrderId: 'ord-1', supplierId: 's1', externalProductId: 'X1', externalVariantId: 'ev1',
    variantId: 'v1', quantity: 2, costSnapshot: '1.250', currency: 'USD',
  });
  assert.equal(draft.status, 'PREPARED');
  assert.equal(draft.submissionStatus, 'NOT_SUBMITTED');
  assert.equal(draft.submitted, false);
  assert.equal(draft.supplierOrderId, null);
  assert.equal(draft.costSnapshot, '1.25');
  assert.match(draft.correlationId, /^sup_/);
  // deterministic guard key: same order+supplier+external => duplicate
  const again = core.buildSupplierOrderDraft({
    internalOrderId: 'ord-1', supplierId: 's1', externalProductId: 'X1', externalVariantId: 'ev1',
    costSnapshot: '9.99', currency: 'USD',
  });
  assert.equal(again.duplicateGuardKey, draft.duplicateGuardKey);
  assert.equal(core.checkDuplicateSubmission(again, [draft]).duplicate, true);
  assert.throws(() => core.assertNoDuplicateSubmission(again, [draft]), (e) => e.code === 'DUPLICATE_SUBMISSION');
  const other = core.buildSupplierOrderDraft({
    internalOrderId: 'ord-2', supplierId: 's1', externalProductId: 'X1', costSnapshot: '1.25', currency: 'USD',
  });
  assert.equal(core.assertNoDuplicateSubmission(other, [draft]), true);
  assert.throws(() => core.buildSupplierOrderDraft({ supplierId: 's1' }), /internalOrderId/);
  assert.throws(() => core.buildSupplierOrderDraft({
    internalOrderId: 'o', supplierId: 's1', externalProductId: 'X', costSnapshot: '-1', currency: 'USD',
  }), /costSnapshot/);
});

// ── Mock adapter ────────────────────────────────────────────────────────────
test('mock: auth success/fail, balance, products, availability — all labelled', async () => {
  const mock = core.createMockSupplierAdapter();
  assert.equal(mock.mock, true);
  assert.equal(mock.label, 'MOCK');
  const auth = await mock.testAuth();
  assert.deepEqual({ mock: auth.mock, ok: auth.ok }, { mock: true, ok: true });
  await assert.rejects(mock.testAuth({ scenario: 'auth_fail' }), (e) => e.classification === 'auth');
  await assert.rejects(mock.testAuth({ scenario: 'maintenance' }), (e) => e.classification === 'maintenance');
  const balance = await mock.getBalance();
  assert.deepEqual({ mock: balance.mock, b: balance.balance, s: balance.status }, { mock: true, b: '100', s: 'OK' });
  const list = await mock.listProducts();
  assert.equal(list.mock, true);
  assert.equal(list.products.length, 3);
  assert.equal(list.products[2].cost, null); // missing-price fixture
  const changed = await mock.listProducts({ scenario: 'price_change' });
  assert.equal(changed.products[0].cost, '1.75');
  assert.equal(changed.products[0].availability, 'UNAVAILABLE');
  // price-change scenario feeds the sync preview diff
  const preview = core.buildSyncPreview({
    supplierId: 'mock', supportedCurrencies: ['USD'],
    existingMappings: [{ _id: 'mm1', externalProductId: 'MOCK-1', externalSku: 'MOCK-SKU-1', supplierCost: '1.25', supplierCurrency: 'USD', availability: 'AVAILABLE' }],
    externalProducts: changed.products,
  });
  assert.equal(preview.items[0].status, 'CHANGED');
  assert.equal(preview.items[0].changes.price.change, '0.5');
  const avail = await mock.getAvailability('MOCK-1');
  assert.deepEqual({ mock: avail.mock, i: avail.inStock }, { mock: true, i: true });
  assert.equal((await mock.getAvailability('NOPE')).customerState, 'UNKNOWN');
  assert.equal((await mock.verifyPlayer('123')).mock, true);
});

test('mock: createOrder success/fail/timeout/duplicate/maintenance, no network', async () => {
  const mock = core.createMockSupplierAdapter();
  const draft = core.buildSupplierOrderDraft({
    internalOrderId: 'ord-1', supplierId: 'mock', externalProductId: 'MOCK-1',
    costSnapshot: '1.25', currency: 'USD', mock: true,
  });
  const ok = await mock.createOrder(draft);
  assert.equal(ok.mock, true);
  assert.match(ok.supplierOrderId, /^MOCK-ORDER-/);
  assert.equal(ok.status, 'MOCK_SUBMITTED');
  await assert.rejects(mock.createOrder(draft), (e) => e.code === 'DUPLICATE_SUBMISSION'); // same guard key
  const fresh = (n) => core.buildSupplierOrderDraft({
    internalOrderId: `ord-${n}`, supplierId: 'mock', externalProductId: 'MOCK-1', costSnapshot: '1.25', currency: 'USD',
  });
  await assert.rejects(mock.createOrder(fresh(2), { scenario: 'fail' }), (e) => e.classification === 'server');
  await assert.rejects(mock.createOrder(fresh(3), { scenario: 'timeout' }), (e) => e.classification === 'timeout');
  await assert.rejects(mock.createOrder(fresh(4), { scenario: 'duplicate' }), (e) => e.code === 'DUPLICATE_SUBMISSION');
  await assert.rejects(mock.createOrder(fresh(5), { scenario: 'maintenance' }), (e) => e.classification === 'maintenance');
  await assert.rejects(mock.createOrder({}), /duplicateGuardKey/);
  assert.equal((await mock.getOrderStatus(ok.supplierOrderId)).mock, true);
  assert.ok(mock.calls.every((c) => c.mock === true));
});
