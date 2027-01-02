/**
 * Regression tests for the Outline VPN final-audit fixes:
 *  1. Region change carries over REMAINING data, not the full allowance.
 *  2. Expiry is enforced even when the usage fetch fails; a failed
 *     server-key delete stays deletePending and cron retries it.
 *  3. Revoked/expired/exhausted keys can never be resurrected
 *     (admin extend/reset + renew guard via isServerKeyGone).
 * Outline API and Mongoose models are stubbed — no DB, no network.
 */
const test = require('node:test');
const assert = require('node:assert/strict');

const Vpn = require('../src/services/VpnService');
const OutlineService = require('../src/services/OutlineService');
const OutlineKey = require('../src/models/OutlineKey');
const OutlineServer = require('../src/models/OutlineServer');
const OutlineFreeConfig = require('../src/models/OutlineFreeConfig');

const GB = Vpn.GB;

function doc(fields) {
  return { ...fields, async save() { return this; } };
}
function queryOf(val) {
  const q = { populate: () => q, then: (res, rej) => Promise.resolve(val).then(res, rej) };
  return q;
}
const serverDoc = (id) => doc({
  _id: id, name: id, region: id, apiUrl: `https://${id}.example/secret`,
  certSha256: 'AA', isActive: true, capacityKeys: 200,
});

// Swap stubbed methods in, restore afterwards even on assertion failure.
async function withStubs(stubs, fn) {
  const saved = stubs.map(([obj, name]) => [obj, name, obj[name]]);
  for (const [obj, name, impl] of stubs) obj[name] = impl;
  try { return await fn(); } finally {
    for (const [obj, name, orig] of saved) obj[name] = orig;
  }
}

test('remainingDataGb subtracts used data and keeps unlimited null', () => {
  assert.equal(Vpn.remainingDataGb(100, 40 * GB), 60);
  assert.equal(Vpn.remainingDataGb(5, 5 * GB), 0);
  assert.equal(Vpn.remainingDataGb(5, 9 * GB), 0);
  assert.equal(Vpn.remainingDataGb(null, 999 * GB), null);
  assert.equal(Vpn.remainingDataGb(100, 0), 100);
});

test('isServerKeyGone blocks every dead-key state, allows live keys', () => {
  assert.equal(Vpn.isServerKeyGone({ status: 'active', isDisabled: false }), false);
  // Expired by date but cron has not deleted the server key yet: still live.
  assert.equal(Vpn.isServerKeyGone({ status: 'active', expiresAt: new Date(0) }), false);
  for (const status of ['expired', 'revoked', 'data_exhausted']) {
    assert.equal(Vpn.isServerKeyGone({ status }), true, status);
  }
  assert.equal(Vpn.isServerKeyGone({ status: 'active', isDisabled: true }), true);
  assert.equal(Vpn.isServerKeyGone({ status: 'active', deletePending: true }), true);
  assert.equal(Vpn.isServerKeyGone(null), true);
});

test('applyDeleteResult keeps failed deletes retryable, clears on success', () => {
  const key = doc({ status: 'active' });
  Vpn.applyDeleteResult(key, { ok: false, error: 'boom' }, 'expired');
  assert.equal(key.status, 'expired');
  assert.equal(key.isDisabled, true);
  assert.equal(key.deletePending, true);
  assert.equal(key.deleteAttempts, 1);
  assert.equal(key.deleteLastError, 'boom');
  Vpn.applyDeleteResult(key, { ok: false, error: 'again' }, 'expired');
  assert.equal(key.deleteAttempts, 2);
  Vpn.applyDeleteResult(key, { ok: true, error: '' }, 'expired');
  assert.equal(key.deletePending, false);
  assert.equal(key.status, 'expired'); // success never resurrects
});

test('changeRegion issues only remaining data, expiry unchanged, old key pending on delete failure', async () => {
  const source = serverDoc('sg');
  const target = serverDoc('jp');
  const expiresAt = new Date(Date.now() + 10 * 86400000);
  const key = doc({
    _id: 'k1', keyId: '7', telegramId: 42, serverId: source, planId: null,
    isFree: false, status: 'active', isDisabled: false,
    dataLimitGb: 100, usedBytes: 30 * GB, expiresAt, months: 1,
  });
  let createdWith = null;
  await withStubs([
    [OutlineKey, 'findOne', () => queryOf(key)],
    [OutlineServer, 'findOne', async () => target],
    // Fresh usage (40GB) beats the stale DB figure (30GB).
    [OutlineService, 'getUsage', async () => ({ ok: true, usage: { 7: 40 * GB } })],
    [OutlineService, 'createKey', async (apiUrl, name, dataLimitGb) => {
      createdWith = { apiUrl, dataLimitGb };
      return { ok: true, key: { id: '99', accessUrl: 'ss://new' } };
    }],
    [OutlineKey, 'create', async (fields) => doc({ _id: 'k2', ...fields })],
    [OutlineService, 'deleteKey', async () => ({ ok: false, error: 'server unreachable' })],
  ], async () => {
    const res = await Vpn.changeRegion({ telegramId: 42, _id: 'u1' }, 'k1', 'jp');
    assert.equal(res.ok, true);
    assert.equal(createdWith.dataLimitGb, 60); // 100 - 40 used, NOT reset to 100
    assert.equal(res.key.dataLimitGb, 60);
    assert.equal(res.key.usedBytes, 0);
    assert.equal(res.key.expiresAt, expiresAt);
    assert.equal(key.status, 'revoked');
    assert.equal(key.deletePending, true); // old key still live -> cron retries
    assert.equal(key.deleteLastError, 'server unreachable');
  });
});

test('changeRegion refuses exhausted keys and keeps unlimited unlimited', async () => {
  const source = serverDoc('sg');
  const target = serverDoc('jp');
  let createCalls = 0;
  const base = {
    _id: 'k1', keyId: '7', telegramId: 42, serverId: source, planId: null,
    status: 'active', isDisabled: false, months: 1,
    expiresAt: new Date(Date.now() + 86400000),
  };
  const stubs = (key) => [
    [OutlineKey, 'findOne', () => queryOf(key)],
    [OutlineServer, 'findOne', async () => target],
    [OutlineService, 'getUsage', async () => ({ ok: false, usage: {} })],
    [OutlineService, 'createKey', async (u, n, dataLimitGb) => {
      createCalls += 1;
      return { ok: true, key: { id: '99', accessUrl: 'ss://new' }, dataLimitGb };
    }],
    [OutlineKey, 'create', async (fields) => doc({ _id: 'k2', ...fields })],
    [OutlineService, 'deleteKey', async () => ({ ok: true, error: '' })],
  ];
  const exhausted = doc({ ...base, dataLimitGb: 100, usedBytes: 100 * GB });
  await withStubs(stubs(exhausted), async () => {
    const res = await Vpn.changeRegion({ telegramId: 42, _id: 'u1' }, 'k1', 'jp');
    assert.deepEqual(res, { ok: false, reason: 'data_exhausted' });
    assert.equal(createCalls, 0);
    assert.equal(exhausted.status, 'active'); // untouched
  });
  const unlimited = doc({ ...base, dataLimitGb: null, usedBytes: 500 * GB });
  await withStubs(stubs(unlimited), async () => {
    const res = await Vpn.changeRegion({ telegramId: 42, _id: 'u1' }, 'k1', 'jp');
    assert.equal(res.ok, true);
    assert.equal(res.key.dataLimitGb, null);
    assert.equal(unlimited.deletePending, false);
  });
});

test('sync enforces expiry when usage fetch fails and retries failed deletes', async () => {
  const server = serverDoc('sg');
  const key = doc({
    _id: 'k1', keyId: '7', telegramId: 42, serverId: 'sg', status: 'active',
    isDisabled: false, dataLimitGb: 100, usedBytes: 0,
    expiresAt: new Date(Date.now() - 86400000), // expired yesterday
  });
  let deleteResult = { ok: false, error: 'metrics+delete down' };
  let deleteCalls = 0;
  await withStubs([
    [OutlineServer, 'find', async () => [server]],
    [OutlineServer, 'findById', async () => server],
    [OutlineKey, 'countDocuments', async () => 1],
    [OutlineKey, 'find', async (q) => (q.deletePending
      ? (key.deletePending ? [key] : [])
      : (key.status === 'active' ? [key] : []))],
    [OutlineService, 'getUsage', async () => ({ ok: false, usage: {}, error: 'down' })],
    [OutlineService, 'deleteKey', async () => { deleteCalls += 1; return deleteResult; }],
  ], async () => {
    // Run 1: usage down, but expiry still enforced; delete fails -> pending.
    const n1 = await Vpn.syncAllServers();
    assert.equal(key.status, 'expired');
    assert.equal(key.isDisabled, true);
    assert.equal(key.deletePending, true);
    assert.equal(deleteCalls, 1); // not retried twice in the same run
    assert.deepEqual(n1.map((n) => n.kind), ['expired']);

    // Run 2: still failing -> stays pending, no duplicate notification.
    const n2 = await Vpn.syncAllServers();
    assert.equal(key.deletePending, true);
    assert.equal(key.deleteAttempts, 2);
    assert.equal(n2.length, 0);

    // Run 3: server back -> delete succeeds, pending clears, stays expired.
    deleteResult = { ok: true, error: '' };
    const n3 = await Vpn.syncAllServers();
    assert.equal(key.deletePending, false);
    assert.equal(key.status, 'expired');
    assert.equal(n3.length, 0);
  });
});

test('sync marks data-exhausted keys pending when delete fails', async () => {
  const server = serverDoc('sg');
  const key = doc({
    _id: 'k1', keyId: '7', telegramId: 42, serverId: 'sg', status: 'active',
    isDisabled: false, dataLimitGb: 5, usedBytes: 0,
    expiresAt: new Date(Date.now() + 86400000),
  });
  await withStubs([
    [OutlineServer, 'find', async () => [server]],
    [OutlineKey, 'countDocuments', async () => 1],
    [OutlineKey, 'find', async (q) => (q.deletePending ? [] : [key])],
    [OutlineService, 'getUsage', async () => ({ ok: true, usage: { 7: 5 * GB } })],
    [OutlineService, 'deleteKey', async () => ({ ok: false, error: 'nope' })],
  ], async () => {
    const notes = await Vpn.syncAllServers();
    assert.equal(key.status, 'data_exhausted');
    assert.equal(key.deletePending, true);
    assert.deepEqual(notes.map((n) => n.kind), ['data_exhausted']);
    assert.equal(Vpn.isServerKeyGone(key), true); // admin reset cannot revive it
  });
});

test('revokeKey keeps deletePending when the server delete fails', async () => {
  const key = doc({ _id: 'k1', keyId: '7', serverId: serverDoc('sg'), status: 'active' });
  await withStubs([
    [OutlineService, 'deleteKey', async () => ({ ok: false, error: 'down' })],
  ], async () => {
    await Vpn.revokeKey(key);
    assert.equal(key.status, 'revoked');
    assert.equal(key.deletePending, true);
  });
});

test('renew refuses expired/delete-pending keys before touching the wallet', async () => {
  for (const dead of [
    { status: 'expired', isDisabled: true },
    { status: 'revoked', isDisabled: true },
    { status: 'active', isDisabled: true, deletePending: true },
  ]) {
    const key = doc({ _id: 'k1', telegramId: 42, planId: { priceKs: 4000 }, ...dead });
    await withStubs([
      [OutlineFreeConfig, 'get', async () => ({})],
      [OutlineKey, 'findOne', () => queryOf(key)],
    ], async () => {
      const res = await Vpn.renew({ telegramId: 42, _id: 'u1', balanceKS: 999999 }, 'k1', 1);
      assert.deepEqual(res, { ok: false, reason: 'not_renewable' });
    });
  }
});
