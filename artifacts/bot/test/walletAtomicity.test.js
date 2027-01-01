const test = require('node:test');
const assert = require('node:assert/strict');

function mockModule(relPath, exports) {
  const abs = require.resolve(relPath);
  require.cache[abs] = { id: abs, filename: abs, loaded: true, exports };
}

// In-memory fakes that honour the atomic-update contract WalletService uses:
// findOneAndUpdate applies $inc only when the filter (incl. balance guard)
// matches, exactly like a single-document Mongo update.
const state = {
  user: null,
  txs: [],
  failLedger: false,
};

function freshUser() {
  return {
    _id: 'USER-1', telegramId: 111, balanceKS: 1000, balanceCoin: 10,
    membershipTier: 'Silver', totalDeposited: 0,
    recalcTier() {},
    async save() { return this; },
  };
}

function matches(doc, filter) {
  return Object.entries(filter).every(([k, v]) => {
    if (k === '$or') return v.some((f) => matches(doc, f));
    if (k === '$and') return v.every((f) => matches(doc, f));
    if (v && typeof v === 'object' && !(v instanceof Date)) {
      if ('$gte' in v) return doc[k] >= v.$gte;
      if ('$ne' in v) return Array.isArray(doc[k]) ? !doc[k].includes(v.$ne) : doc[k] !== v.$ne;
    }
    return String(doc[k]) === String(v);
  });
}

function applyUpdate(doc, update) {
  for (const [k, v] of Object.entries(update.$inc || {})) doc[k] = (doc[k] || 0) + v;
  for (const [k, v] of Object.entries(update.$set || {})) doc[k] = v;
  for (const [k, v] of Object.entries(update.$addToSet || {})) {
    doc[k] = doc[k] || [];
    if (!doc[k].includes(v)) doc[k].push(v);
  }
  return doc;
}

mockModule('../src/models/User', {
  findById: async () => state.user,
  exists: async () => ({ _id: state.user._id }),
  findOneAndUpdate: async (filter, update) =>
    matches(state.user, filter) ? applyUpdate(state.user, update) : null,
  findByIdAndUpdate: async (id, update) => applyUpdate(state.user, update),
});
mockModule('../src/models/Transaction', {
  findOne: (filter) => {
    const found = state.txs.find((t) => matches(t, filter)) || null;
    const q = Promise.resolve(found);
    q.populate = () => q;
    q.session = () => q;
    return q;
  },
  findOneAndUpdate: (filter, update) => {
    const found = state.txs.find((t) => matches(t, filter));
    const result = found ? applyUpdate(found, update) : null;
    const q = Promise.resolve(result);
    q.populate = () => q;
    return q;
  },
  updateOne: async (filter, update) => {
    const found = state.txs.find((t) => matches(t, filter));
    if (found) applyUpdate(found, update);
    return { modifiedCount: found ? 1 : 0 };
  },
  create: async (docs) => {
    if (state.failLedger) throw new Error('ledger write failed');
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
  hasPendingTopup: async () => state.txs.some((t) => t.type === 'Topup' && t.status === 'Pending'),
});
mockModule('../src/models/GameConfig', {
  get: async () => ({ coinBonusRateSilver: 0.01, coinBonusRateGold: 0.015, coinBonusRatePlatinum: 0.02 }),
});
mockModule('../src/services/PromoPerksService', { happyHourBonusMC: async () => ({ bonus: 0, pct: 0 }) });
mockModule('../src/models/SystemStatus', { get: async () => ({ topupCouponEnabled: false }) });

const W = require('../src/services/WalletService');

function reset() {
  state.user = freshUser();
  state.txs = [];
  state.failLedger = false;
}

test('debitKS guard: insufficient balance never goes negative', async () => {
  reset();
  await assert.rejects(() => W.debitKS('USER-1', 1500), /Insufficient KS/);
  assert.equal(state.user.balanceKS, 1000);
  assert.equal(state.txs.length, 0);
});

test('debitKS with txId is idempotent (replay does not double-charge)', async () => {
  reset();
  const a = await W.debitKS('USER-1', 400, { txId: 'ORD-1' });
  const b = await W.debitKS('USER-1', 400, { txId: 'ORD-1' });
  assert.equal(state.user.balanceKS, 600);
  assert.equal(state.txs.length, 1);
  assert.equal(b.duplicate, true);
  assert.equal(a.transaction.txId, 'ORD-1');
});

test('ledger failure compensates the balance move', async () => {
  reset();
  state.failLedger = true;
  await assert.rejects(() => W.creditKS('USER-1', 500), /ledger write failed/);
  assert.equal(state.user.balanceKS, 1000);
});

test('debitCoin is guarded and idempotent', async () => {
  reset();
  await assert.rejects(() => W.debitCoin('USER-1', 99), /Insufficient coin/);
  await W.debitCoin('USER-1', 4, { txId: 'SPIN-1' });
  await W.debitCoin('USER-1', 4, { txId: 'SPIN-1' });
  assert.equal(state.user.balanceCoin, 6);
});

test('approveTopup credits exactly once; second approve is rejected', async () => {
  reset();
  state.txs.push({
    _id: 'TX-P', txId: 'TOPUP-1', type: 'Topup', status: 'Pending',
    amount: 5000, userId: 'USER-1', paymentMethod: 'KPay',
    balanceBefore: 1000, balanceAfter: 1000,
  });
  const r = await W.approveTopup('TOPUP-1', 9001);
  assert.equal(r.amountKS, 5000);
  assert.equal(r.bonusCoins, 50);
  assert.equal(state.user.balanceKS, 6000);
  assert.equal(state.user.balanceCoin, 60);
  assert.equal(state.user.totalDeposited, 5000);
  // Single Completed Topup ledger entry (no _approved shadow duplicate).
  assert.equal(state.txs.filter((t) => t.type === 'Topup').length, 1);
  assert.equal(state.txs[0].balanceAfter, 6000);
  await assert.rejects(() => W.approveTopup('TOPUP-1', 9001), /already approved/);
  assert.equal(state.user.balanceKS, 6000);
});

test('rejectTopup claims once and returns the rejected amount', async () => {
  reset();
  state.txs.push({
    _id: 'TX-P', txId: 'TOPUP-2', type: 'Topup', status: 'Pending',
    amount: 3000, userId: 'USER-1', paymentMethod: 'Wave',
  });
  const r = await W.rejectTopup('TOPUP-2', 9001, 'blurry screenshot');
  assert.equal(r.amountKS, 3000);
  assert.equal(state.user.balanceKS, 1000);
  await assert.rejects(() => W.rejectTopup('TOPUP-2', 9001, 'again'), /already rejected/);
  await assert.rejects(() => W.approveTopup('TOPUP-2', 9001), /already rejected/);
});

test('invalid amounts are rejected before any movement', async () => {
  reset();
  await assert.rejects(() => W.creditKS('USER-1', -5), /positive/);
  await assert.rejects(() => W.debitKS('USER-1', NaN), /positive/);
  await assert.rejects(() => W.createPendingTopup('USER-1', { amountKS: 0 }), /positive/);
  assert.equal(state.user.balanceKS, 1000);
});
