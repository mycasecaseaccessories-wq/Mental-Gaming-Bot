const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');

// ── In-memory fakes honouring the atomic-update contract the services use ────
const state = {
  users: [], txs: [], schedules: [], runs: [], products: [],
  broadcastSends: 0, broadcastFail: false, referralCalls: 0,
};

function eq(a, b) {
  if (a == null || b == null) return a == null && b == null;
  if (a instanceof Date || b instanceof Date) return new Date(a).getTime() === new Date(b).getTime();
  return String(a) === String(b);
}
function matches(doc, filter) {
  return Object.entries(filter || {}).every(([k, v]) => {
    if (k === '$or') return v.some((f) => matches(doc, f));
    if (k === '$and') return v.every((f) => matches(doc, f));
    if (v && typeof v === 'object' && !(v instanceof Date) && !Array.isArray(v)
        && Object.keys(v).some((op) => op.startsWith('$'))) {
      return Object.entries(v).every(([op, operand]) => {
        if (op === '$ne') return Array.isArray(doc[k]) ? !doc[k].includes(operand) : !eq(doc[k], operand);
        if (op === '$exists') return operand ? doc[k] !== undefined : doc[k] === undefined;
        if (op === '$in') return operand.some((o) => eq(doc[k], o));
        const a = doc[k] instanceof Date ? doc[k].getTime() : doc[k];
        const b = operand instanceof Date ? operand.getTime() : operand;
        if (op === '$lte') return a != null && a <= b;
        if (op === '$lt') return a != null && a < b;
        if (op === '$gte') return a != null && a >= b;
        if (op === '$gt') return a != null && a > b;
        return false;
      });
    }
    return eq(doc[k], v);
  });
}
function applyUpdate(doc, update) {
  const plain = {};
  for (const [k, v] of Object.entries(update || {})) {
    if (!k.startsWith('$')) plain[k] = v;
  }
  for (const [k, v] of Object.entries({ ...plain, ...(update.$set || {}) })) doc[k] = v;
  for (const [k, v] of Object.entries(update.$inc || {})) doc[k] = (doc[k] || 0) + v;
  for (const k of Object.keys(update.$unset || {})) doc[k] = null;
  for (const [k, v] of Object.entries(update.$addToSet || {})) {
    doc[k] = doc[k] || [];
    if (!doc[k].includes(v)) doc[k].push(v);
  }
  return doc;
}
function query(resultFn) {
  let sortSpec = null; let limitN = null;
  const q = {
    sort(spec) { sortSpec = spec; return q; },
    limit(n) { limitN = n; return q; },
    lean() { return q; },
    select() { return q; },
    populate() { return q; },
    session() { return q; },
    then(resolve, reject) {
      let result = resultFn();
      if (Array.isArray(result)) {
        if (sortSpec) {
          const [[key, dir]] = Object.entries(sortSpec);
          result = [...result].sort((a, b) => {
            const av = a[key] instanceof Date ? a[key].getTime() : a[key];
            const bv = b[key] instanceof Date ? b[key].getTime() : b[key];
            return (av < bv ? -1 : av > bv ? 1 : 0) * dir;
          });
        }
        if (limitN != null) result = result.slice(0, limitN);
      }
      return Promise.resolve(result).then(resolve, reject);
    },
  };
  return q;
}
function collection(getDocs, extra = {}) {
  return {
    find: (filter = {}) => query(() => getDocs().filter((d) => matches(d, filter))),
    findOne: (filter = {}) => query(() => getDocs().find((d) => matches(d, filter)) || null),
    findById: (id) => query(() => getDocs().find((d) => eq(d._id, id)) || null),
    findOneAndUpdate: (filter, update) => query(() => {
      const doc = getDocs().find((d) => matches(d, filter));
      return doc ? applyUpdate(doc, update) : null;
    }),
    findByIdAndUpdate: (id, update) => query(() => {
      const doc = getDocs().find((d) => eq(d._id, id));
      return doc ? applyUpdate(doc, update) : null;
    }),
    updateOne: async (filter, update) => {
      const doc = getDocs().find((d) => matches(d, filter));
      if (doc) applyUpdate(doc, update);
      return { modifiedCount: doc ? 1 : 0 };
    },
    updateMany: async (filter, update) => {
      let n = 0;
      for (const doc of getDocs()) if (matches(doc, filter)) { applyUpdate(doc, update); n += 1; }
      return { modifiedCount: n };
    },
    create: async (docs) => {
      const arr = Array.isArray(docs) ? docs : [docs];
      const created = arr.map((d) => ({ _id: `DOC-${getDocs().length + 1}-${Math.random()}`, ...d }));
      getDocs().push(...created);
      return Array.isArray(docs) ? created : created[0];
    },
    exists: async (filter) => {
      const doc = getDocs().find((d) => matches(d, filter));
      return doc ? { _id: doc._id } : null;
    },
    countDocuments: async (filter = {}) => getDocs().filter((d) => matches(d, filter)).length,
    distinct: async () => [],
    ...extra,
  };
}
function mockModule(relPath, exports) {
  const abs = require.resolve(relPath);
  require.cache[abs] = { id: abs, filename: abs, loaded: true, exports };
}

mockModule('../src/models/User', collection(() => state.users));
mockModule('../src/models/Transaction', collection(() => state.txs, {
  create: async (docs) => {
    const arr = Array.isArray(docs) ? docs : [docs];
    for (const d of arr) {
      if (d.txId && state.txs.some((t) => t.txId === d.txId)) {
        const e = new Error('duplicate key'); e.code = 11000; throw e;
      }
      state.txs.push({ _id: `TX-${state.txs.length + 1}`, ...d });
    }
    return arr;
  },
  isDuplicate: async (txId) => state.txs.some((t) => t.txId === txId),
  hasPendingTopup: async (userId) => state.txs.some(
    (t) => eq(t.userId, userId) && t.type === 'Topup' && t.status === 'Pending'),
}));
mockModule('../src/models/GameConfig', {
  get: async () => ({ coinBonusRateSilver: 0.01, coinBonusRateGold: 0.015, coinBonusRatePlatinum: 0.02 }),
});
mockModule('../src/services/PromoPerksService', { happyHourBonusMC: async () => ({ bonus: 0, pct: 0 }) });
mockModule('../src/models/SystemStatus', { get: async () => ({ topupCouponEnabled: false }) });
mockModule('../src/models/WebhookEvent', collection(() => []));
mockModule('../src/models/Order', collection(() => []));
mockModule('../src/services/ReferralService', {
  reverseTopupCommission: async (txId) => {
    state.referralCalls += 1;
    return state.referralCalls === 1 ? { reversalTxId: `referral:reversal:${txId}` } : null;
  },
  processTopupCommission: async () => null,
});
mockModule('../src/models/AnnouncementSchedule', collection(() => state.schedules));
mockModule('../src/models/AnnouncementRun', collection(() => state.runs));
mockModule('../src/models/AnnouncementDelivery', collection(() => []));
mockModule('../src/models/Product', collection(() => state.products));
mockModule('../src/models/Catalog', collection(() => []));
mockModule('../src/models/AccountProduct', collection(() => []));
mockModule('../src/services/BroadcastService', {
  announceProductEverywhere: async () => {
    if (state.broadcastFail) return { channelOk: false, sent: 0, failed: 1, blocked: 0, channelError: 'boom' };
    state.broadcastSends += 1;
    return { channelOk: true, sent: 1, failed: 0, blocked: 0 };
  },
  announceProductsEverywhere: async () => ({ channelOk: true, sent: 1, failed: 0, blocked: 0 }),
  announceAccountProductEverywhere: async () => ({ channelOk: true, sent: 1, failed: 0, blocked: 0 }),
});

const Wallet = require('../src/services/WalletService');
const Webhook = require('../src/services/WebhookProcessor');
const Announce = require('../src/services/AnnouncementAutomationService');

function makeUser(over = {}) {
  return {
    _id: 'USER-1', telegramId: 111, balanceKS: 1000, balanceCoin: 10,
    totalDeposited: 0, debtKS: 0, debtCoin: 0, appliedWalletTxIds: [],
    membershipTier: 'Silver',
    recalcTier() {
      this.membershipTier = this.totalDeposited >= 500_000 ? 'Gold' : 'Silver';
    },
    async save() { return this; },
    ...over,
  };
}
function reset() {
  state.users.length = 0; state.txs.length = 0; state.schedules.length = 0;
  state.runs.length = 0; state.products.length = 0;
  state.broadcastSends = 0; state.broadcastFail = false; state.referralCalls = 0;
}
function completedTopup(over = {}) {
  return {
    _id: 'TX-TOP1', txId: 'TOP1', type: 'Topup', wallet: 'KS', status: 'Completed',
    amount: 5000, userId: 'USER-1', balanceBefore: 1000, balanceAfter: 6000, ...over,
  };
}
const telegram = { sendMessage: async () => ({}) };

// ── 1. Chargeback reverses the wallet credit, idempotently ──────────────────
test('chargeback reverses KS + bonus + totalDeposited exactly once', async () => {
  reset();
  const user = makeUser({ balanceKS: 6000, balanceCoin: 60, totalDeposited: 5000 });
  state.users.push(user);
  state.txs.push(completedTopup());
  state.txs.push({
    _id: 'TX-B', txId: 'TOP1_bonus', type: 'Bonus', wallet: 'Coin', status: 'Completed',
    amount: 50, userId: 'USER-1', balanceBefore: 10, balanceAfter: 60,
  });
  const event = { eventType: 'payment.chargeback', payload: { externalRef: 'TOP1' } };

  const r1 = await Webhook.processPaymentRefunded(event, telegram);
  assert.equal(user.balanceKS, 1000);
  assert.equal(user.balanceCoin, 10);
  assert.equal(user.totalDeposited, 0);
  assert.equal(user.debtKS, 0);
  assert.equal(r1.walletReversalTxId, 'TOP1_chargeback');
  const ksEntry = state.txs.find((t) => t.txId === 'TOP1_chargeback');
  assert.equal(ksEntry.amount, -5000);
  assert.equal(state.txs.find((t) => t.txId === 'TOP1_chargeback_bonus').amount, -50);
  assert.equal(state.txs[0].walletReversalTxId, 'TOP1_chargeback');

  // Webhook retry: no double reversal, no new ledger entries.
  const txCount = state.txs.length;
  await Webhook.processPaymentRefunded(event, telegram);
  assert.equal(user.balanceKS, 1000);
  assert.equal(user.balanceCoin, 10);
  assert.equal(state.txs.length, txCount);
});

test('chargeback floors balances at 0 and records the shortfall as debt', async () => {
  reset();
  const user = makeUser({ balanceKS: 2000, balanceCoin: 20, totalDeposited: 5000 });
  state.users.push(user);
  state.txs.push(completedTopup({ bonusCoins: 50 }));

  const r = await Wallet.reverseTopupWallet('TOP1', { reason: 'Payment chargeback' });
  assert.equal(user.balanceKS, 0);
  assert.equal(user.balanceCoin, 0);
  assert.equal(user.totalDeposited, 0);
  assert.equal(user.debtKS, 3000);
  assert.equal(user.debtCoin, 30);
  assert.equal(r.debitKS, 2000);
  assert.equal(r.debtKS, 3000);
  assert.match(state.txs.find((t) => t.txId === 'TOP1_chargeback').note, /3000 KS unrecovered recorded as debt/);

  const again = await Wallet.reverseTopupWallet('TOP1', { reason: 'Payment chargeback' });
  assert.equal(again.applied, false);
  assert.equal(user.debtKS, 3000);
  assert.equal(user.balanceKS, 0);
});

test('computeWalletReversal floors every field', () => {
  assert.deepEqual(
    Wallet.computeWalletReversal({ balanceKS: 10, balanceCoin: 5, totalDeposited: 3 }, 100, 50),
    { debitKS: 10, debtKS: 90, debitCoin: 5, debtCoin: 45, totalDepositedDebit: 3 },
  );
});

// ── 2. Top-up approve crash window recovery ──────────────────────────────────
test('re-approving a claimed-but-not-credited top-up completes it once', async () => {
  reset();
  const user = makeUser();
  state.users.push(user);
  state.txs.push(completedTopup({
    approvalClaimedAt: new Date(Date.now() - 60_000),
    creditAppliedAt: null, completionAppliedAt: null,
  }));

  const r = await Wallet.approveTopup('TOP1', 9001);
  assert.equal(r.recovered, true);
  assert.equal(user.balanceKS, 6000);
  assert.equal(user.balanceCoin, 60);
  assert.equal(user.totalDeposited, 5000);
  assert.ok(state.txs[0].creditAppliedAt);
  assert.ok(state.txs[0].completionAppliedAt);

  await assert.rejects(() => Wallet.approveTopup('TOP1', 9001), /already approved/);
  assert.equal(user.balanceKS, 6000);
});

test('sweeper finishes stuck claimed top-ups; pending/legacy rows untouched', async () => {
  reset();
  const user = makeUser();
  state.users.push(user);
  state.txs.push(completedTopup({
    _id: 'TX-STUCK', txId: 'STUCK', amount: 5000,
    approvalClaimedAt: new Date(Date.now() - 10 * 60_000),
    creditAppliedAt: null, completionAppliedAt: null,
  }));
  // Just claimed (approval in flight): not swept yet.
  state.txs.push(completedTopup({
    _id: 'TX-FRESH', txId: 'FRESH', amount: 7000,
    approvalClaimedAt: new Date(), creditAppliedAt: null, completionAppliedAt: null,
  }));
  // Legacy Completed (no claim stamp): assumed credited, never touched.
  state.txs.push(completedTopup({ _id: 'TX-LEGACY', txId: 'LEGACY', amount: 9000 }));
  // Pending screenshot: manual approval only, never auto-credited.
  state.txs.push({
    _id: 'TX-PEND', txId: 'PEND', type: 'Topup', wallet: 'KS', status: 'Pending',
    amount: 11000, userId: 'USER-1', balanceBefore: 1000, balanceAfter: 1000,
  });

  const results = await Wallet.sweepIncompleteTopups();
  assert.equal(results.length, 1);
  assert.equal(results[0].txId, 'STUCK');
  assert.equal(user.balanceKS, 6000);
  assert.equal(state.txs.find((t) => t.txId === 'PEND').status, 'Pending');
  assert.equal(state.txs.find((t) => t.txId === 'FRESH').completionAppliedAt, null);
  assert.equal(state.txs.find((t) => t.txId === 'LEGACY').completionAppliedAt, undefined);

  // Second sweep is a no-op for the recovered row.
  const again = await Wallet.sweepIncompleteTopups();
  assert.equal(again.length, 0);
  assert.equal(user.balanceKS, 6000);
});

// ── 3. Announcement one-time schedules + Run-Now ─────────────────────────────
function onceSchedule(over = {}) {
  return {
    _id: 'SCHED-1', name: 'Once', isActive: true, targetType: 'product',
    productIds: ['PROD-1'], frequency: 'once', style: 'new', destination: 'both',
    retentionSeconds: 0, runAt: null, nextRunAt: null, lastRunAt: null,
    claimedAt: null, claimToken: null, failedCount: 0, sendCount: 0, ...over,
  };
}

test('computeOnceRunAt resolves Yangon wall time and prefers persisted runAt', () => {
  // 02:00 UTC = 08:30 Yangon → 09:00 Yangon today = 02:30 UTC.
  assert.equal(
    Announce.computeOnceRunAt({ localHour: 9, localMinute: 0 }, new Date('2030-01-02T02:00:00Z')).toISOString(),
    '2030-01-02T02:30:00.000Z',
  );
  // 03:04 UTC = 09:34 Yangon → 09:00 Yangon tomorrow.
  assert.equal(
    Announce.computeOnceRunAt({ localHour: 9, localMinute: 0 }, new Date('2030-01-02T03:04:00Z')).toISOString(),
    '2030-01-03T02:30:00.000Z',
  );
  const runAt = new Date('2030-05-01T00:00:00Z');
  assert.equal(Announce.computeOnceRunAt({ runAt, localHour: 9 }, new Date()).getTime(), runAt.getTime());
  assert.equal(Announce.computeOnceRunAt({}, new Date()), null);
});

test('legacy once schedule without nextRunAt is backfilled, runs once, never repeats', async () => {
  reset();
  state.products.push({ _id: 'PROD-1', name: 'P', isActive: true, finalPrice: 1000 });
  const sched = onceSchedule({ runAt: new Date(Date.now() - 60_000) });
  state.schedules.push(sched);

  const first = await Announce.runDueSchedules(telegram);
  assert.equal(first.completed, 1);
  assert.equal(state.broadcastSends, 1);
  assert.equal(sched.nextRunAt, null);
  assert.ok(sched.lastRunAt);

  const second = await Announce.runDueSchedules(telegram);
  assert.equal(second.considered, 0);
  assert.equal(state.broadcastSends, 1);
});

test('Run-Now on a once schedule does not re-arm it', async () => {
  reset();
  state.products.push({ _id: 'PROD-1', name: 'P', isActive: true, finalPrice: 1000 });
  const past = new Date(Date.now() - 60_000);
  const sched = onceSchedule({ runAt: past, nextRunAt: past });
  state.schedules.push(sched);

  const r = await Announce.runScheduleById('SCHED-1', telegram);
  assert.equal(r.completed, 1);
  assert.equal(sched.nextRunAt, null);

  const due = await Announce.runDueSchedules(telegram);
  assert.equal(due.considered, 0);
  assert.equal(state.broadcastSends, 1);
});

test('Run-Now does not undo auto-pause after exhausted failures', async () => {
  reset();
  state.broadcastFail = true;
  state.products.push({ _id: 'PROD-1', name: 'P', isActive: true, finalPrice: 1000 });
  const past = new Date(Date.now() - 60_000);
  const sched = onceSchedule({ runAt: past, nextRunAt: past, failedCount: 4 });
  state.schedules.push(sched);

  const r = await Announce.runScheduleById('SCHED-1', telegram);
  assert.equal(r.failed, 1);
  assert.equal(sched.isActive, false);
  assert.equal(sched.nextRunAt, null);
});

test('Run-Now preserves phase of a recurring schedule with a future run', async () => {
  reset();
  state.products.push({ _id: 'PROD-1', name: 'P', isActive: true, finalPrice: 1000 });
  const future = new Date(Date.now() + 24 * 60 * 60_000);
  const sched = onceSchedule({
    frequency: 'daily', localHour: 9, localMinute: 0, nextRunAt: future,
  });
  state.schedules.push(sched);

  const r = await Announce.runScheduleById('SCHED-1', telegram);
  assert.equal(r.completed, 1);
  assert.equal(new Date(sched.nextRunAt).getTime(), future.getTime());
  assert.equal(sched.isActive, true);
});

// ── 4. Dead admin buttons + auditlog label (static wiring checks) ────────────
test('sysinfo setting regexes are not double-escaped and match button data', () => {
  const src = fs.readFileSync(path.join(__dirname, '../src/commands/sysinfo.js'), 'utf8');
  assert.ok(!src.includes('(\\\\d+)'), 'double-escaped \\d remains');
  for (const name of ['syssetting_claim_timeout', 'syssetting_broadcast_retention']) {
    const m = src.match(new RegExp(`bot\\.action\\(/\\^${name}:\\((?:\\\\d\\+)\\)\\$/`));
    assert.ok(m, `${name} handler regex not found`);
    const re = new RegExp(`^${name}:(\\d+)$`);
    assert.equal(`${name}:15`.match(re)[1], '15');
  }
});

test('ticket_view and admin_fetch_rates buttons have handlers', () => {
  const src = fs.readFileSync(path.join(__dirname, '../src/commands/admin.js'), 'utf8');
  assert.match(src, /bot\.action\(\/\^ticket_view:\(\.\+\)\$\/, requirePermission\('support'\)/);
  assert.match(src, /bot\.action\('admin_fetch_rates', adminOnly\(\)/);
  assert.match(src, /fetchLiveRates\(\)/);
});

test('auditlog label matches the MANAGER+ gate without changing access', () => {
  const index = fs.readFileSync(path.join(__dirname, '../src/index.js'), 'utf8');
  assert.match(index, /command: 'auditlog',\s+description: '📋 Audit Log \(Manager\+\)'/);
  const sys = fs.readFileSync(path.join(__dirname, '../src/commands/systemManagement.js'), 'utf8');
  assert.match(sys, /bot\.command\('auditlog', adminOnly\(\)/);
});

test('cron wires the top-up recovery sweeper', () => {
  const src = fs.readFileSync(path.join(__dirname, '../src/services/CronService.js'), 'utf8');
  assert.match(src, /sweepIncompleteTopups/);
  assert.match(src, /manualTopupRecoverySweep/);
});
