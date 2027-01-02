const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');

// Hardening group D regression tests: debt collection, top-up coupon
// reversal, cumulative partial-reversal cap, split recovery, promo
// consume/release atomicity, RefCampaign hook sweep, API parity wiring,
// spin-cost default, auditlog gate. In-memory fakes honour the atomic
// update contract (conditional findOneAndUpdate) the services rely on.

const state = { users: [], txs: [], promos: [], referrals: [], campaignCalls: [] };

function eq(a, b) {
  if (a == null || b == null) return a == null && b == null;
  if (a instanceof Date || b instanceof Date) return new Date(a).getTime() === new Date(b).getTime();
  if (typeof a === 'object' || typeof b === 'object') return JSON.stringify(a) === JSON.stringify(b);
  return String(a) === String(b);
}
function valuesAt(doc, key) {
  let vals = [doc];
  for (const part of key.split('.')) {
    const next = [];
    for (const v of vals) {
      if (Array.isArray(v)) for (const el of v) next.push(el?.[part]);
      else next.push(v?.[part]);
    }
    vals = next;
  }
  return vals;
}
function matches(doc, filter) {
  return Object.entries(filter || {}).every(([k, v]) => {
    if (k === '$or') return v.some((f) => matches(doc, f));
    if (k === '$and') return v.every((f) => matches(doc, f));
    if (k === '$expr') return true; // structural assertions cover $expr filters
    const vals = valuesAt(doc, k);
    if (v && typeof v === 'object' && !(v instanceof Date) && !Array.isArray(v)
        && Object.keys(v).some((op) => op.startsWith('$'))) {
      return Object.entries(v).every(([op, operand]) => {
        if (op === '$ne') return vals.every((val) => (Array.isArray(val) ? !val.includes(operand) : !eq(val, operand)));
        if (op === '$exists') return operand ? vals.some((val) => val !== undefined) : vals.every((val) => val === undefined);
        if (op === '$in') return vals.some((val) => operand.some((o) => eq(val, o)));
        if (op === '$nin') return vals.every((val) => !operand.some((o) => eq(val, o)));
        if (op === '$elemMatch') return vals.some((val) => Array.isArray(val) && val.some((el) => matches(el, operand)));
        const a = vals[0] instanceof Date ? vals[0].getTime() : vals[0];
        const b = operand instanceof Date ? operand.getTime() : operand;
        if (op === '$lte') return a != null && a <= b;
        if (op === '$lt') return a != null && a < b;
        if (op === '$gte') return a != null && a >= b;
        if (op === '$gt') return a != null && a > b;
        return false;
      });
    }
    return vals.some((val) => eq(val, v));
  });
}
function setPath(doc, key, value) {
  const parts = key.split('.');
  let cur = doc;
  for (let i = 0; i < parts.length - 1; i += 1) {
    const part = parts[i];
    if (part === '$') { cur = cur[0]; continue; }
    if (cur[part] == null) cur[part] = {};
    cur = cur[part];
  }
  cur[parts[parts.length - 1]] = value;
}
function applyUpdate(doc, update) {
  const plain = {};
  for (const [k, v] of Object.entries(update || {})) if (!k.startsWith('$')) plain[k] = v;
  for (const [k, v] of Object.entries({ ...plain, ...(update.$set || {}) })) setPath(doc, k, v);
  for (const [k, v] of Object.entries(update.$inc || {})) doc[k] = (doc[k] || 0) + v;
  for (const k of Object.keys(update.$unset || {})) doc[k] = null;
  for (const [k, v] of Object.entries(update.$addToSet || {})) {
    doc[k] = doc[k] || [];
    if (!doc[k].includes(v)) doc[k].push(v);
  }
  for (const [k, v] of Object.entries(update.$pull || {})) {
    if (Array.isArray(doc[k])) doc[k] = doc[k].filter((el) => !eq(el, v) && !(v && typeof v === 'object' && matches(el, v)));
  }
  for (const [k, v] of Object.entries(update.$push || {})) {
    doc[k] = doc[k] || [];
    doc[k].push(v);
  }
  return doc;
}
function query(resultFn) {
  let sortSpec = null; let limitN = null;
  const q = {
    sort(spec) { sortSpec = spec; return q; },
    limit(n) { limitN = n; return q; },
    lean() { return q; }, select() { return q; }, populate() { return q; }, session() { return q; },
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
    updateOne: async (filter, update, opts = {}) => {
      let doc = getDocs().find((d) => matches(d, filter));
      if (!doc && opts.upsert) { doc = { _id: `DOC-${getDocs().length + 1}` }; getDocs().push(doc); }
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
    ...extra,
  };
}
function mockModule(relPath, exports) {
  const abs = require.resolve(relPath);
  require.cache[abs] = { id: abs, filename: abs, loaded: true, exports };
}

mockModule('../src/models/User', collection(() => state.users, {
  findByTelegramId: async (tid) => state.users.find((u) => u.telegramId === tid) || null,
}));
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
  hasPendingTopup: async () => false,
}));
mockModule('../src/models/Promo', collection(() => state.promos));
mockModule('../src/models/Product', collection(() => []));
mockModule('../src/models/Referral', collection(() => state.referrals));
mockModule('../src/models/GameConfig', {
  get: async () => ({ coinBonusRateSilver: 0.01, coinBonusRateGold: 0.015, coinBonusRatePlatinum: 0.02 }),
});
mockModule('../src/models/SystemStatus', {
  get: async () => ({
    topupCouponEnabled: false, referralEnabled: true, referralMinTopup: 1000,
    referralWelcomeBonusCoins: 50, referralWelcomeBonusKS: 200,
  }),
});
mockModule('../src/services/PromoPerksService', { happyHourBonusMC: async () => ({ bonus: 0, pct: 0 }) });
mockModule('../src/services/logger', { auditLog: async () => {} });
mockModule('../src/services/FraudDetector', {
  checkReferralFraud: async () => null, checkTopupFraud: async () => null,
});
mockModule('../src/models/Order', collection(() => []));
mockModule('../src/models/OrderArchive', collection(() => []));
mockModule('../src/services/CacheService', {});
mockModule('../src/services/ChannelAutoPostService', {});
mockModule('../config/settings', { config: { bot: { adminId: 9001 } } });
mockModule('../src/services/RefCampaignService', {
  onReferralCompleted: async (referrer, telegram, referee, amount) => {
    state.campaignCalls.push({ referrer: referrer.telegramId, referee: referee.telegramId, amount });
    return { granted: [] };
  },
  rewardText: () => '',
  registerPendingReferralForCampaigns: async () => {},
});

const Wallet = require('../src/services/WalletService');
const ReferralService = require('../src/services/ReferralService');
const PromoService = require('../src/services/PromoService');
const CronService = require('../src/services/CronService');

function makeUser(over = {}) {
  return {
    _id: 'USER-1', telegramId: 111, balanceKS: 0, balanceCoin: 0,
    totalDeposited: 0, debtKS: 0, debtCoin: 0, appliedWalletTxIds: [],
    membershipTier: 'Silver',
    recalcTier() { this.membershipTier = this.totalDeposited >= 500_000 ? 'Gold' : 'Silver'; },
    async save() { return this; },
    ...over,
  };
}
function reset() {
  state.users.length = 0; state.txs.length = 0; state.promos.length = 0;
  state.referrals.length = 0; state.campaignCalls.length = 0;
}
function completedTopup(over = {}) {
  return {
    _id: 'TX-TOP1', txId: 'TOP1', type: 'Topup', wallet: 'KS', status: 'Completed',
    amount: 5000, userId: 'USER-1', balanceBefore: 0, balanceAfter: 5000, ...over,
  };
}

// ── Debt collection: partial debit + persisted shortfall ────────────────────
test('debitCoinOrDebt collects available balance and persists shortfall as debtCoin', async () => {
  reset();
  const user = makeUser({ balanceCoin: 30 });
  state.users.push(user);
  const r = await Wallet.debitCoinOrDebt('USER-1', 100, { txId: 'referral:reversal:TOP1', note: 'reversal' });
  assert.equal(r.debitCoins, 30);
  assert.equal(r.debtCoins, 70);
  assert.equal(user.balanceCoin, 0);
  assert.equal(user.debtCoin, 70);
  assert.equal(state.txs.find((t) => t.txId === 'referral:reversal:TOP1').amount, -30);

  // Retry: same split recovered, no double debit/debt.
  const again = await Wallet.debitCoinOrDebt('USER-1', 100, { txId: 'referral:reversal:TOP1', note: 'reversal' });
  assert.equal(again.applied, false);
  assert.equal(again.debtCoins, 70);
  assert.equal(user.debtCoin, 70);
  assert.equal(user.balanceCoin, 0);
});

test('referral reversal collects partial commission/welcome and records debt', async () => {
  reset();
  const referrer = makeUser({ _id: 'REF-1', telegramId: 222, balanceCoin: 40 });
  const referee = makeUser({ _id: 'USER-1', telegramId: 111, balanceCoin: 100 });
  state.users.push(referrer, referee);
  state.referrals.push({
    _id: 'REFERRAL-1', referrerId: 'REF-1', refereeId: 'USER-1', status: 'Active',
    totalCommissionCoins: 100, refereeBonus: { coins: 250 },
    commissionHistory: [{
      topupAmount: 5000, commissionRate: 2, commissionKS: 100, commissionCoins: 100,
      txId: 'TOP1', reversed: false,
    }],
  });
  const r = await ReferralService.reverseTopupCommission('TOP1', 'System', 'chargeback');
  // Commission 100: collect 40, debt 60. Welcome 250: collect 100, debt 150.
  assert.equal(referrer.balanceCoin, 0);
  assert.equal(referrer.debtCoin, 60);
  assert.equal(referee.balanceCoin, 0);
  assert.equal(referee.debtCoin, 150);
  assert.equal(r.debtCoins, 210);
  assert.equal(state.referrals[0].commissionHistory[0].reversalDebtCoins, 210);

  // Retry returns null (already reversed), balances unchanged.
  assert.equal(await ReferralService.reverseTopupCommission('TOP1', 'System', 'chargeback'), null);
  assert.equal(referrer.debtCoin, 60);
});

// ── Top-up coupon reversal after chargeback ─────────────────────────────────
test('full chargeback deactivates the unused top-up coupon', async () => {
  reset();
  const user = makeUser({ balanceKS: 5000, totalDeposited: 5000 });
  state.users.push(user);
  state.txs.push(completedTopup({ topupCouponCode: 'TU-ABC123' }));
  state.promos.push({
    _id: 'PROMO-1', code: 'TU-ABC123', source: 'topup', restrictedToUserId: 'USER-1',
    currentUses: 0, isActive: true,
  });
  const r = await Wallet.reverseTopupWallet('TOP1', { reason: 'Payment chargeback' });
  assert.deepEqual(r.topupCouponReversal, { code: 'TU-ABC123', status: 'deactivated' });
  assert.equal(state.promos[0].isActive, false);
});

test('used top-up coupon is reported, not yanked; partial refund leaves coupon', async () => {
  reset();
  const user = makeUser({ balanceKS: 5000, totalDeposited: 5000 });
  state.users.push(user);
  state.txs.push(completedTopup({ topupCouponCode: 'TU-USED1' }));
  state.promos.push({
    _id: 'PROMO-1', code: 'TU-USED1', source: 'topup', restrictedToUserId: 'USER-1',
    currentUses: 1, isActive: true, usedBy: [{ userId: 'USER-1' }],
  });
  const partial = await Wallet.reverseTopupWallet('TOP1', { amountKS: 1000, reason: 'partial' });
  assert.equal(partial.topupCouponReversal.status, 'partial_not_revoked');
  assert.equal(state.promos[0].isActive, true);

  const full = await Wallet.reverseTopupWallet('TOP1', { reason: 'Payment chargeback' });
  assert.equal(full.topupCouponReversal.status, 'used_not_reversed');
  assert.equal(state.promos[0].isActive, true);
  // Cumulative: 1000 partial + capped 4000 remainder = 5000 total, not 6000.
  assert.equal(user.balanceKS, 0);
  assert.equal(state.txs[0].reversedAmountKS, 5000);
});

// ── Cumulative partial cap + split recovery ─────────────────────────────────
test('distinct partial refunds cannot reverse more than credited', async () => {
  reset();
  const user = makeUser({ balanceKS: 5000, totalDeposited: 5000 });
  state.users.push(user);
  state.txs.push(completedTopup());
  await Wallet.reverseTopupWallet('TOP1', { amountKS: 3000, reason: 'p1' });
  const second = await Wallet.reverseTopupWallet('TOP1', { amountKS: 2500, reason: 'p2' });
  assert.equal(second.amountKS, 2000); // capped to remaining
  assert.equal(user.balanceKS, 0);
  assert.equal(user.debtKS, 0);
  const third = await Wallet.reverseTopupWallet('TOP1', { amountKS: 1000, reason: 'p3' });
  assert.equal(third.applied, false);
  assert.equal(user.balanceKS, 0);
  assert.equal(user.debtKS, 0);
});

test('older reversal retry recovers split after audit slot overwritten', async () => {
  reset();
  const user = makeUser({ balanceKS: 2000, balanceCoin: 20, totalDeposited: 5000 });
  state.users.push(user);
  state.txs.push(completedTopup({ bonusCoins: 50 }));
  const first = await Wallet.reverseTopupWallet('TOP1', { reason: 'chargeback' });
  assert.equal(first.debtKS, 3000);
  // Simulate a newer reversal overwriting the single-slot audit.
  user.walletReversalAudit = { guardId: 'topup-reversal:OTHER', debitKS: 1, debtKS: 1, debitCoin: 0, debtCoin: 0 };
  const retry = await Wallet.reverseTopupWallet('TOP1', { reason: 'chargeback' });
  assert.equal(retry.applied, false);
  assert.equal(retry.debitKS, 2000);
  assert.equal(retry.debtKS, 3000); // recovered, not zeroed
  assert.equal(state.txs[0].reversalDebtKS, 3000); // stamp not overwritten
  assert.equal(user.debtKS, 3000);
});

// ── Promo consume/release atomicity ─────────────────────────────────────────
test('applyPromo enforces expiry/maxUses/scope/min-order from the document', async () => {
  reset();
  state.users.push(makeUser());
  let captured = null;
  const Promo = require('../src/models/Promo');
  const origFindOneAndUpdate = Promo.findOneAndUpdate;
  state.promos.push({
    _id: 'PROMO-1', code: 'SAVE10', isActive: true, expiryDate: null, maxUses: null,
    currentUses: 0, perUserLimit: 1, usedBy: [], restrictedToUserId: null,
    scopeType: 'all', minOrderAmount: 0, discountType: 'Percentage', value: 10,
    isValid: () => true, hasUserUsed: () => false, appliesToProduct: () => true,
  });
  Promo.findOneAndUpdate = (filter, update) => {
    captured = filter;
    return query(() => applyUpdate(state.promos[0], update));
  };
  try {
    await PromoService.applyPromo('SAVE10', 111, { amount: 5000, productId: 'PROD-1', category: 'MLBB' });
  } finally {
    Promo.findOneAndUpdate = origFindOneAndUpdate;
  }
  const flat = JSON.stringify(captured);
  assert.match(flat, /expiryDate/); // expiry re-checked at consume, null-or-future
  assert.match(flat, /\$maxUses/); // maxUses from document ($expr), 0 blocks
  assert.match(flat, /\$perUserLimit/);
  assert.match(flat, /\$minOrderAmount/);
  assert.match(flat, /scopeProducts/);
  assert.equal(state.promos[0].currentUses, 1);
});

test('releasePromo CAS: concurrent consume is not overwritten', async () => {
  reset();
  state.users.push(makeUser());
  const promo = {
    _id: 'PROMO-1', code: 'SAVE10', currentUses: 1,
    usedBy: [{ userId: 'USER-1' }],
  };
  state.promos.push(promo);
  assert.equal(await PromoService.releasePromo('SAVE10', 111), true);
  assert.equal(promo.currentUses, 0);
  assert.equal(promo.usedBy.length, 0);
  // Second release: nothing to release, no negative decrement.
  assert.equal(await PromoService.releasePromo('SAVE10', 111), false);
  assert.equal(promo.currentUses, 0);
});

// ── RefCampaign hook sweep (API parity marker) ──────────────────────────────
test('cron sweep runs RefCampaign hook once for marked top-ups', async () => {
  reset();
  state.users.push(
    makeUser({ _id: 'REF-1', telegramId: 222 }),
    makeUser({ _id: 'USER-1', telegramId: 111 }),
  );
  state.txs.push(completedTopup({ refCampaignHookPendingAt: new Date(), refCampaignHookDoneAt: null }));
  state.referrals.push({
    _id: 'REFERRAL-1', referrerId: 'REF-1', refereeId: 'USER-1',
    commissionHistory: [{ txId: 'TOP1', commissionCoins: 100 }],
  });
  const telegram = { sendMessage: async () => ({}) };
  const first = await CronService.manualRefCampaignHookSweep(telegram);
  assert.equal(first.length, 1);
  assert.deepEqual(state.campaignCalls, [{ referrer: 222, referee: 111, amount: 5000 }]);
  assert.ok(state.txs[0].refCampaignHookDoneAt);
  const second = await CronService.manualRefCampaignHookSweep(telegram);
  assert.equal(second.length, 0);
  assert.equal(state.campaignCalls.length, 1);
});

// ── Static wiring: API parity, spin default, auditlog, guard retention ─────
const root = path.join(__dirname, '..', '..', '..');
const read = (rel) => fs.readFileSync(path.join(root, rel), 'utf8');

test('API top-up approve mirrors bot guards, stamps, marker and notifications', () => {
  const admin = read('artifacts/api-server/src/routes/admin.ts');
  assert.match(admin, /approvalClaimedAt: new Date\(\)/);
  assert.match(admin, /topup-credit:\$\{sourceTxId\}/);
  assert.match(admin, /creditAppliedAt: new Date\(\)/);
  assert.match(admin, /completionAppliedAt: new Date\(\)/);
  assert.match(admin, /topupCouponCode: topupCoupon/);
  assert.match(admin, /refCampaignHookPendingAt: new Date\(\)/);
  assert.match(admin, /sendMessage\(/);
  assert.match(admin, /Top-up Approved/);
  assert.match(admin, /Your top-up request was rejected/);
  const rewards = read('artifacts/api-server/src/lib/topupRewards.ts');
  assert.match(rewards, /coin-credit:\$\{txId\}/);
  assert.match(rewards, /already = await promos\.findOne/); // coupon grant idempotent
  assert.doesNotMatch(rewards, /Deliberately NOT mirrored/);
});

test('spin cost default is 150 everywhere; existing DB value wins (deploy note)', () => {
  assert.match(read('artifacts/bot/src/models/GameConfig.js'), /spinCostCoins: \{ type: Number, default: 150 \}/);
  assert.match(read('artifacts/bot/src/services/GameService.js'), /SPIN_COST_COINS = 150/);
  assert.match(read('artifacts/api-server/src/routes/gamification.ts'), /SPIN_COST_COINS_DEFAULT = 150/);
  assert.match(read('artifacts/api-server/src/routes/admin.ts'), /game\?\.spinCostCoins === "number" \? game\.spinCostCoins : 150/);
});

test('auditlog stays MANAGER+ with aligned label (access unchanged)', () => {
  const sys = read('artifacts/bot/src/commands/systemManagement.js');
  assert.match(sys, /bot\.command\('auditlog', adminOnly\(\)/);
  assert.match(sys, /MANAGER\+:.*\/auditlog/);
  assert.match(read('artifacts/bot/src/index.js'), /command: 'auditlog',\s+description: '📋 Audit Log \(Manager\+\)'/);
});

test('appliedWalletTxIds are never pruned in bot code; debt decision documented', () => {
  const wallet = read('artifacts/bot/src/services/WalletService.js');
  assert.doesNotMatch(wallet, /\$pull: \{ appliedWalletTxIds/);
  const user = read('artifacts/bot/src/models/User.js');
  assert.match(user, /RETENTION: do NOT prune/);
  assert.match(user, /REQUIRES OWNER DECISION/);
});

test('bot order stock reservation re-checks product status', () => {
  const order = read('artifacts/bot/src/services/OrderService.js');
  assert.match(order, /status: \{ \$nin: \['hidden', 'coming_soon', 'out_of_stock'\] \}/);
});

test('bot order placement is idempotency-key safe like the Mini App', () => {
  const order = read('artifacts/bot/src/services/OrderService.js');
  assert.match(order, /idempotencyKey/);
  assert.match(order, /duplicate: true/);
  assert.match(read('artifacts/bot/src/models/Order.js'), /uniq_order_idempotency_per_user/);
  assert.match(read('artifacts/bot/src/scenes/orderScene.js'), /sess\._idempotencyKey/);
});
