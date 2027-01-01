/**
 * Phase 4 engagement fixes — spin / check-in / rewards / join-bonus.
 *
 * Stateful in-memory fakes honour the atomic-update contract the services
 * rely on: findOneAndUpdate/updateOne evaluate the filter (incl. $or/$expr/
 * dotted-array conditions) and apply classic or pipeline updates against the
 * stored doc in one synchronous step, mimicking single-document Mongo
 * atomicity. The real service code paths (claim order, rollback, txIds) are
 * exercised, not re-implemented.
 */
const test = require('node:test');
const assert = require('node:assert/strict');
const mongoose = require('mongoose');

function mockModule(relPath, exports) {
  const abs = require.resolve(relPath);
  require.cache[abs] = { id: abs, filename: abs, loaded: true, exports };
}

// ── Tiny Mongo-ish filter/update evaluator ────────────────────────────────────
function eqVal(a, b) {
  if (b === null || b === undefined) return a === null || a === undefined;
  if (a instanceof Date && b instanceof Date) return a.getTime() === b.getTime();
  return String(a) === String(b);
}

function evalExpr(expr, doc, vars = {}) {
  if (typeof expr === 'string') {
    if (expr.startsWith('$$')) {
      const [name, ...rest] = expr.slice(2).split('.');
      let v = vars[name];
      for (const k of rest) v = v == null ? v : v[k];
      return v;
    }
    if (expr.startsWith('$')) return doc[expr.slice(1)];
    return expr;
  }
  if (Array.isArray(expr)) return expr.map((e) => evalExpr(e, doc, vars));
  if (expr instanceof Date) return expr;
  if (expr && typeof expr === 'object') {
    const keys = Object.keys(expr);
    if (keys.length === 1 && keys[0].startsWith('$')) {
      const op = keys[0];
      const arg = expr[op];
      switch (op) {
        case '$add': return arg.reduce((s, e) => s + evalExpr(e, doc, vars), 0);
        case '$subtract': return evalExpr(arg[0], doc, vars) - evalExpr(arg[1], doc, vars);
        case '$max': return Math.max(...arg.map((e) => evalExpr(e, doc, vars)));
        case '$cond': return evalExpr(arg[0], doc, vars)
          ? evalExpr(arg[1], doc, vars) : evalExpr(arg[2], doc, vars);
        case '$eq': return eqVal(evalExpr(arg[0], doc, vars), evalExpr(arg[1], doc, vars));
        case '$ne': return !eqVal(evalExpr(arg[0], doc, vars), evalExpr(arg[1], doc, vars));
        case '$lt': return evalExpr(arg[0], doc, vars) < evalExpr(arg[1], doc, vars);
        case '$gt': return evalExpr(arg[0], doc, vars) > evalExpr(arg[1], doc, vars);
        case '$gte': return evalExpr(arg[0], doc, vars) >= evalExpr(arg[1], doc, vars);
        case '$lte': return evalExpr(arg[0], doc, vars) <= evalExpr(arg[1], doc, vars);
        case '$or': return arg.some((e) => evalExpr(e, doc, vars));
        case '$and': return arg.every((e) => evalExpr(e, doc, vars));
        case '$ifNull': {
          const v = evalExpr(arg[0], doc, vars);
          return v === null || v === undefined ? evalExpr(arg[1], doc, vars) : v;
        }
        case '$size': return (evalExpr(arg, doc, vars) || []).length;
        case '$concatArrays':
          return arg.flatMap((e) => evalExpr(e, doc, vars) || []);
        case '$filter': {
          const input = evalExpr(arg.input, doc, vars) || [];
          return input.filter((entry) =>
            evalExpr(arg.cond, doc, { ...vars, [arg.as]: entry }));
        }
        default: throw new Error(`test evaluator: unsupported ${op}`);
      }
    }
    const out = {};
    for (const [k, v] of Object.entries(expr)) out[k] = evalExpr(v, doc, vars);
    return out;
  }
  return expr;
}

function matches(doc, filter) {
  return Object.entries(filter).every(([k, v]) => {
    if (k === '$or') return v.some((f) => matches(doc, f));
    if (k === '$and') return v.every((f) => matches(doc, f));
    if (k === '$expr') return !!evalExpr(v, doc);
    if (k.includes('.')) {
      const [head, field] = k.split('.');
      return Array.isArray(doc[head]) && doc[head].some((e) => eqVal(e[field], v));
    }
    if (v && typeof v === 'object' && !(v instanceof Date)) {
      return Object.entries(v).every(([op, operand]) => {
        switch (op) {
          case '$gt': return doc[k] > operand;
          case '$gte': return doc[k] >= operand;
          case '$lt': return doc[k] < operand;
          case '$lte': return doc[k] <= operand;
          case '$ne': return !eqVal(doc[k], operand);
          default: throw new Error(`test matcher: unsupported ${op}`);
        }
      });
    }
    return eqVal(doc[k], v);
  });
}

function applyUpdate(doc, update) {
  if (Array.isArray(update)) { // aggregation pipeline
    for (const stage of update) {
      if (stage.$set) {
        const computed = {};
        for (const [k, v] of Object.entries(stage.$set)) computed[k] = evalExpr(v, doc);
        Object.assign(doc, computed);
      }
    }
    return doc;
  }
  for (const [k, v] of Object.entries(update.$inc || {})) doc[k] = (doc[k] || 0) + v;
  for (const [k, v] of Object.entries(update.$set || {})) doc[k] = v;
  for (const [k, v] of Object.entries(update.$push || {})) (doc[k] = doc[k] || []).push(v);
  for (const [k, v] of Object.entries(update.$pull || {})) {
    doc[k] = (doc[k] || []).filter((e) =>
      !Object.entries(v).every(([fk, fv]) => eqVal(e[fk], fv)));
  }
  return doc;
}

function query(result) {
  const q = Promise.resolve(result);
  q.populate = () => q;
  q.sort = () => q;
  q.session = () => q;
  return q;
}

// Generic atomic-update factory over a state doc, recording every call.
function atomicOps(getDoc, calls) {
  return {
    findOneAndUpdate: async (filter, update, opts = {}) => {
      calls.push({ op: 'findOneAndUpdate', filter, update, opts });
      const doc = getDoc();
      if (!doc || !matches(doc, filter)) return null;
      const prev = { ...doc };
      applyUpdate(doc, update);
      return opts.new === false ? prev : doc;
    },
    updateOne: async (filter, update, opts = {}) => {
      calls.push({ op: 'updateOne', filter, update, opts });
      const doc = getDoc();
      if (!doc || !matches(doc, filter)) return { matchedCount: 0, modifiedCount: 0 };
      applyUpdate(doc, update);
      return { matchedCount: 1, modifiedCount: 1 };
    },
    findByIdAndUpdate: async (id, update, opts = {}) => {
      calls.push({ op: 'findByIdAndUpdate', id, update, opts });
      const doc = getDoc();
      if (!doc) return null;
      applyUpdate(doc, update);
      return doc;
    },
  };
}

// ── Shared state ──────────────────────────────────────────────────────────────
const state = {};
function freshUser(overrides = {}) {
  return {
    _id: 'USER-1', telegramId: 111, balanceCoin: 100, balanceKS: 0,
    lastSpinAt: null, freeSpinTickets: 0,
    checkInStreak: 0, longestStreak: 0, totalCheckIns: 0, lastCheckInDate: null,
    isBlocked: false, restrictedRights: [],
    ...overrides,
  };
}
function freshItem(overrides = {}) {
  return {
    _id: 'ITEM-1', name: 'Coupon Reward', coinPrice: 30, rewardType: 'coupon',
    couponDiscountType: 'Flat', couponValue: 1000, couponMinOrder: 0,
    couponExpiryDays: null, productId: null,
    stockCount: 2, perUserLimit: 1, redeemCount: 0, redeemedBy: [],
    status: 'active',
    isRedeemable() { return this.status === 'active' && (this.stockCount === -1 || this.stockCount > 0); },
    userRedeemCount(uid) {
      return this.redeemedBy.filter((r) => String(r.userId) === String(uid)).length;
    },
    ...overrides,
  };
}
function freshCode(overrides = {}) {
  return {
    _id: 'CODE-1', code: 'ABC123', rewardType: 'coupon',
    couponDiscountType: 'Percentage', couponValue: 10, couponMinOrder: 0,
    couponExpiryDays: null, productId: null,
    maxUses: 1, currentUses: 0, perUserLimit: 1, expiryDate: null,
    usedBy: [], isActive: true,
    isValid() {
      if (!this.isActive) return false;
      if (this.expiryDate && new Date() > this.expiryDate) return false;
      if (this.maxUses !== null && this.currentUses >= this.maxUses) return false;
      return true;
    },
    userUseCount(uid) {
      return this.usedBy.filter((u) => String(u.userId) === String(uid)).length;
    },
    ...overrides,
  };
}
function freshProduct(overrides = {}) {
  return {
    _id: 'PROD-1', name: 'Game Item', isActive: true, status: 'active',
    stockCount: 5, productType: 'DigitalCode', catalogId: null,
    isInStock() { return this.stockCount === -1 || this.stockCount > 0; },
    ...overrides,
  };
}

function reset({ user = {}, item = {}, code = {}, product = {} } = {}) {
  state.user = freshUser(user);
  state.item = freshItem(item);
  state.code = freshCode(code);
  state.product = freshProduct(product);
  state.checkIns = [];
  state.promos = [];
  state.walletCalls = [];
  state.userCalls = [];
  state.itemCalls = [];
  state.codeCalls = [];
  state.productCalls = [];
  state.joinCalls = [];
  state.spinCost = 150; // paid spin cost (user decision 2027-01-02)
  state.prizeField = 'spinWeightThanks'; // deterministic prize
  state.failNextCredit = false;
  state.failDebit = false;
  state.promoErrors = [];
  state.orderError = null;
  state.checkInCreateError = null;
  state.onCheckInCreate = null;
  state.joinReward = { _id: 'JR-1', title: 'News', channelId: '@news', mcReward: 25, isActive: true, claimCount: 0 };
  state.joinClaimExists = false;
  state.joinCounterMatched = 1;
  state.sessionEvents = [];
}
reset();

// ── Module mocks (before loading services) ────────────────────────────────────
// Rebind atomic ops to the live state doc/calls array (reset() swaps them).
function rebind(callsKey) {
  return {
    findOneAndUpdate: async (filter, update, opts = {}) => {
      const ops = atomicOps(() => state[callsKey.doc], state[callsKey.calls]);
      return ops.findOneAndUpdate(filter, update, opts);
    },
    updateOne: async (filter, update, opts = {}) => {
      const ops = atomicOps(() => state[callsKey.doc], state[callsKey.calls]);
      return ops.updateOne(filter, update, opts);
    },
    findByIdAndUpdate: async (id, update, opts = {}) => {
      const ops = atomicOps(() => state[callsKey.doc], state[callsKey.calls]);
      return ops.findByIdAndUpdate(id, update, opts);
    },
  };
}
mockModule('../src/models/User', {
  findByTelegramId: async () => state.user,
  findById: async () => state.user,
  ...rebind({ doc: 'user', calls: 'userCalls' }),
});
mockModule('../src/models/GameConfig', {
  get: async () => {
    const cfg = {
      spinCostCoins: state.spinCost,
      spinWeightThanks: 0, spinWeightCoins50: 0, spinWeightCoins200: 0,
      spinWeightCoins500: 0, spinWeightKS1000: 0, spinWeightKS5000: 0,
      spinWeightFreeSpin: 0, customSpinPrizes: [],
    };
    cfg[state.prizeField] = 1;
    return cfg;
  },
});
mockModule('../src/models/CheckIn', {
  findOne: async ({ userId, date }) =>
    state.checkIns.find((c) => String(c.userId) === String(userId) && c.date === date) || null,
  create: async (doc) => {
    if (state.checkInCreateError) throw state.checkInCreateError;
    if (state.checkIns.some((c) => String(c.userId) === String(doc.userId) && c.date === doc.date)) {
      const e = new Error('duplicate key'); e.code = 11000; throw e;
    }
    const record = { _id: `CI-${state.checkIns.length + 1}`, ...doc };
    state.checkIns.push(record);
    if (state.onCheckInCreate) state.onCheckInCreate();
    return record;
  },
  deleteOne: async ({ _id }) => {
    state.checkIns = state.checkIns.filter((c) => c._id !== _id);
    return { deletedCount: 1 };
  },
});
mockModule('../src/models/RewardItem', {
  findById: () => query(state.item),
  find: () => query([state.item]),
  ...rebind({ doc: 'item', calls: 'itemCalls' }),
});
mockModule('../src/models/RedeemCode', {
  findOne: ({ code }) => query(state.code && state.code.code === code ? state.code : null),
  findById: () => query(state.code),
  ...rebind({ doc: 'code', calls: 'codeCalls' }),
});
mockModule('../src/models/Promo', {
  create: async (doc) => {
    if (state.promoErrors.length) throw state.promoErrors.shift();
    const promo = { _id: `PROMO-${state.promos.length + 1}`, ...doc };
    state.promos.push(promo);
    return promo;
  },
  exists: async () => null,
});
mockModule('../src/models/Product', {
  ...rebind({ doc: 'product', calls: 'productCalls' }),
});
mockModule('../src/models/Order', {
  create: async (doc) => {
    if (state.orderError) throw state.orderError;
    return { _id: 'ORDER-1', ...doc };
  },
});
mockModule('../src/services/WalletService', {
  creditCoin: async (userId, amount, opts = {}) => {
    state.walletCalls.push({ fn: 'creditCoin', userId, amount, opts });
    if (state.failNextCredit) { state.failNextCredit = false; throw new Error('credit failed'); }
    state.user.balanceCoin += amount;
    return state.user;
  },
  debitCoin: async (userId, amount, opts = {}) => {
    state.walletCalls.push({ fn: 'debitCoin', userId, amount, opts });
    if (state.failDebit) throw new Error('debit failed');
    if (state.user.balanceCoin < amount) throw new Error('Insufficient coin balance');
    state.user.balanceCoin -= amount;
    return state.user;
  },
  creditKS: async (userId, amount, opts = {}) => {
    state.walletCalls.push({ fn: 'creditKS', userId, amount, opts });
    state.user.balanceKS += amount;
    return state.user;
  },
});
mockModule('../src/services/logger', { auditLog: async () => {} });
mockModule('../src/utils/checkoutFields', { resolveCheckoutFields: async () => [] });
mockModule('../src/middlewares/adminCheck', { adminOnly: () => async (ctx, next) => next() });
mockModule('../src/middlewares/checkRestrictions', {
  checkRestrictions: (right) => {
    const mw = async (ctx, next) => next();
    mw.right = right;
    return mw;
  },
});
mockModule('../src/models/JoinReward', {
  findById: async () => state.joinReward,
  find: () => query([state.joinReward]),
  updateOne: async (filter, update, opts = {}) => {
    state.joinCalls.push({ filter, update, opts });
    return { matchedCount: state.joinCounterMatched, modifiedCount: state.joinCounterMatched };
  },
});
mockModule('../src/models/JoinRewardClaim', {
  findOne: async () => (state.joinClaimExists ? { _id: 'JC-1' } : null),
  find: async () => [],
  create: async (docs) => docs,
});
mockModule('../src/models/SystemStatus', { get: async () => ({}) });
mockModule('../src/services/NavigationService', { backHomeRow: () => [] });
mockModule('../src/utils/ui', { price: (n) => String(n) });

const Game = require('../src/services/GameService');
const CheckInSvc = require('../src/services/CheckInService');
const Reward = require('../src/services/RewardService');
const registerJoinReward = require('../src/commands/joinReward');
const registerRewards = require('../src/commands/rewards');

const realRandom = Math.random;
function deterministicPrize() { Math.random = () => 0.5; }
function restoreRandom() { Math.random = realRandom; }

// ══ Yangon day boundary / TZ independence ════════════════════════════════════
test('getMSTDate: Yangon midnight is 17:30 UTC', () => {
  assert.equal(CheckInSvc.getMSTDate(new Date('2027-01-01T17:29:59Z')), '2027-01-01');
  assert.equal(CheckInSvc.getMSTDate(new Date('2027-01-01T17:30:00Z')), '2027-01-02');
  assert.equal(CheckInSvc.getMSTDate(new Date('2027-01-01T00:00:00Z')), '2027-01-01');
});

test('yangonDayStartUTC returns 17:30 UTC of the previous UTC day', () => {
  assert.equal(
    Game.yangonDayStartUTC(new Date('2027-01-02T00:00:00Z')).toISOString(),
    '2027-01-01T17:30:00.000Z');
  assert.equal(
    Game.yangonDayStartUTC(new Date('2027-01-01T17:29:59Z')).toISOString(),
    '2026-12-31T17:30:00.000Z');
});

test('canFreeSpinToday is host-timezone independent', () => {
  const user = { lastSpinAt: new Date('2027-01-01T17:00:00Z'), freeSpinTickets: 0 }; // Yangon Jan 1 23:30
  const sameYangonDay = new Date('2027-01-01T17:29:59Z');  // Yangon Jan 1 23:59:59
  const nextYangonDay = new Date('2027-01-01T17:30:00Z');  // Yangon Jan 2 00:00
  const prevTZ = process.env.TZ;
  try {
    for (const tz of ['UTC', 'America/New_York', 'Pacific/Kiritimati', 'Asia/Yangon']) {
      process.env.TZ = tz;
      assert.equal(Game.canFreeSpinToday(user, sameYangonDay), false, tz);
      assert.equal(Game.canFreeSpinToday(user, nextYangonDay), true, tz);
    }
  } finally {
    if (prevTZ === undefined) delete process.env.TZ; else process.env.TZ = prevTZ;
  }
  assert.equal(Game.canFreeSpinToday({ lastSpinAt: null, freeSpinTickets: 0 }), true);
  assert.equal(
    Game.canFreeSpinToday({ lastSpinAt: new Date(), freeSpinTickets: 2 }), true,
    'banked ticket counts as a free spin');
});

// ══ Spin ═════════════════════════════════════════════════════════════════════
test('spin: daily free claim is an atomic conditional update', async () => {
  reset(); deterministicPrize();
  try {
    const { prize, usedFreeSpin, usedTicket } = await Game.spin(111);
    assert.equal(prize.id, 'thanks');
    assert.equal(usedFreeSpin, true);
    assert.equal(usedTicket, false);
    assert.ok(state.user.lastSpinAt instanceof Date);
    const claim = state.userCalls.find((c) =>
      c.op === 'findOneAndUpdate' && c.filter.$or);
    assert.ok(claim, 'daily claim call recorded');
    assert.deepEqual(claim.filter.$or[0], { lastSpinAt: null });
    const lt = claim.filter.$or[1].lastSpinAt.$lt;
    assert.ok(lt instanceof Date);
    assert.equal(lt.getUTCHours(), 17);
    assert.equal(lt.getUTCMinutes(), 30);
    assert.ok(claim.update.$set.lastSpinAt instanceof Date);
  } finally { restoreRandom(); }
});

test('spin: concurrent daily spins — exactly one claims the free spin', async () => {
  reset(); deterministicPrize();
  try {
    const results = await Promise.allSettled([Game.spin(111), Game.spin(111)]);
    const ok = results.filter((r) => r.status === 'fulfilled');
    const denied = results.filter((r) => r.status === 'rejected');
    assert.equal(ok.length, 1);
    assert.equal(denied.length, 1);
    assert.match(denied[0].reason.message, /^daily_limit:\d+$/);
  } finally { restoreRandom(); }
});

test('spin: ticket is claimed before the daily free spin and does not burn it', async () => {
  reset({ user: { freeSpinTickets: 1, lastSpinAt: null } }); deterministicPrize();
  try {
    const first = await Game.spin(111);
    assert.equal(first.usedTicket, true);
    assert.equal(state.user.freeSpinTickets, 0);
    assert.equal(state.user.lastSpinAt, null, 'daily free spin untouched');
    const ticketClaim = state.userCalls[0];
    assert.deepEqual(ticketClaim.filter.freeSpinTickets, { $gt: 0 });
    assert.deepEqual(ticketClaim.update, { $inc: { freeSpinTickets: -1 } });

    const second = await Game.spin(111);
    assert.equal(second.usedTicket, false);
    assert.equal(second.usedFreeSpin, true);
    assert.ok(state.user.lastSpinAt instanceof Date);
  } finally { restoreRandom(); }
});

test('spin: free-spin prize banks a ticket instead of nulling lastSpinAt', async () => {
  reset(); deterministicPrize();
  state.prizeField = 'spinWeightFreeSpin';
  try {
    const { prize } = await Game.spin(111);
    assert.equal(prize.id, 'free_spin');
    assert.equal(state.user.freeSpinTickets, 1);
    assert.ok(state.user.lastSpinAt instanceof Date, 'lastSpinAt not nulled');
  } finally { restoreRandom(); }
});

test('spin: paid spin debits and credits with attempt-tied txIds', async () => {
  reset({ user: { lastSpinAt: new Date(), balanceCoin: 200 } }); deterministicPrize();
  state.prizeField = 'spinWeightCoins50';
  try {
    const { usedFreeSpin, attemptId } = await Game.spin(111, { usePaidSpin: true });
    assert.equal(usedFreeSpin, false);
    assert.equal(state.user.balanceCoin, 100); // -150 cost +50 prize
    const debit = state.walletCalls.find((c) => c.fn === 'debitCoin');
    const credit = state.walletCalls.find((c) => c.fn === 'creditCoin');
    assert.equal(debit.opts.txId, `spin:${attemptId}:debit`);
    assert.equal(credit.opts.txId, `spin:${attemptId}:prize`);
  } finally { restoreRandom(); }
});

test('spin: paid spin with cost 0 skips the debit', async () => {
  reset({ user: { lastSpinAt: new Date(), balanceCoin: 0 } }); deterministicPrize();
  state.spinCost = 0;
  try {
    await Game.spin(111, { usePaidSpin: true });
    assert.equal(state.walletCalls.filter((c) => c.fn === 'debitCoin').length, 0);
  } finally { restoreRandom(); }
});

test('spin: prize-credit failure refunds the paid debit', async () => {
  reset({ user: { lastSpinAt: new Date(), balanceCoin: 200 } }); deterministicPrize();
  state.prizeField = 'spinWeightCoins200';
  state.failNextCredit = true; // prize credit fails, refund succeeds
  try {
    await assert.rejects(() => Game.spin(111, { usePaidSpin: true }), /credit failed/);
    assert.equal(state.user.balanceCoin, 200, 'debit refunded');
    const refund = state.walletCalls.filter((c) => c.fn === 'creditCoin').at(-1);
    assert.match(refund.opts.txId, /^spin:.+:refund$/);
    assert.equal(refund.amount, 150);
  } finally { restoreRandom(); }
});

test('spin: prize-credit failure restores ticket / daily entitlement', async () => {
  reset({ user: { freeSpinTickets: 1 } }); deterministicPrize();
  state.prizeField = 'spinWeightCoins200';
  state.failNextCredit = true;
  try {
    await assert.rejects(() => Game.spin(111), /credit failed/);
    assert.equal(state.user.freeSpinTickets, 1, 'ticket restored');
  } finally { restoreRandom(); }

  const prevSpin = new Date(Date.now() - 48 * 3600 * 1000);
  reset({ user: { lastSpinAt: prevSpin } }); deterministicPrize();
  state.prizeField = 'spinWeightCoins200';
  state.failNextCredit = true;
  try {
    await assert.rejects(() => Game.spin(111), /credit failed/);
    assert.equal(state.user.lastSpinAt.getTime(), prevSpin.getTime(), 'lastSpinAt restored');
  } finally { restoreRandom(); }
});

test('spin: insufficient coins maps to not_enough_coins:<balance>', async () => {
  reset({ user: { lastSpinAt: new Date(), balanceCoin: 10 } }); deterministicPrize();
  try {
    await assert.rejects(
      () => Game.spin(111, { usePaidSpin: true }), /^Error: not_enough_coins:10$/);
    assert.equal(state.user.balanceCoin, 10);
  } finally { restoreRandom(); }
});

test('spin: blocked / restricted users are refused inside spin()', async () => {
  for (const user of [
    { isBlocked: true },
    { restrictedRights: ['spin'] },
    { restrictedRights: ['all'] },
  ]) {
    reset({ user });
    await assert.rejects(() => Game.spin(111), (err) => err.code === 'restricted:spin');
    assert.equal(state.userCalls.length, 0, 'no claim attempted');
  }
  // An unrelated restriction does not block spinning.
  reset({ user: { restrictedRights: ['checkin'] } }); deterministicPrize();
  try { await Game.spin(111); } finally { restoreRandom(); }
});

// ══ Check-in ═════════════════════════════════════════════════════════════════
test('checkin: isStreakBrokenFor — first-ever is not broken', () => {
  const { isStreakBrokenFor } = CheckInSvc;
  assert.equal(isStreakBrokenFor(null, '2027-01-02', '2027-01-01'), false);
  assert.equal(isStreakBrokenFor('2027-01-01', '2027-01-02', '2027-01-01'), false);
  assert.equal(isStreakBrokenFor('2027-01-02', '2027-01-02', '2027-01-01'), false);
  assert.equal(isStreakBrokenFor('2026-12-30', '2027-01-02', '2027-01-01'), true);
});

test('checkin: nextRewardFor — broken streak restarts at Day 1', () => {
  const { nextRewardFor, getDayReward } = CheckInSvc;
  const today = '2027-01-02'; const yesterday = '2027-01-01';
  // Broken streak (streak 5, last check-in long ago) → Day 1 reward.
  assert.equal(
    nextRewardFor({ checkInStreak: 5, lastCheckInDate: '2026-12-20' }, today, yesterday, false).coins,
    getDayReward(1).coins);
  // First-ever → Day 1.
  assert.equal(
    nextRewardFor({ checkInStreak: 0, lastCheckInDate: null }, today, yesterday, false).coins,
    getDayReward(1).coins);
  // Continuing streak → streak + 1.
  assert.equal(
    nextRewardFor({ checkInStreak: 5, lastCheckInDate: yesterday }, today, yesterday, false).coins,
    getDayReward(6).coins);
  // Already checked in today → tomorrow is streak + 1.
  assert.equal(
    nextRewardFor({ checkInStreak: 5, lastCheckInDate: today }, today, yesterday, true).coins,
    getDayReward(6).coins);
});

test('checkin: getCheckInStatus reports Day 1 next reward on a broken streak', async () => {
  reset({ user: { checkInStreak: 5, lastCheckInDate: '2020-01-01' } });
  const status = await CheckInSvc.getCheckInStatus(111);
  assert.equal(status.canCheckIn, true);
  assert.equal(status.isStreakBroken, true);
  assert.equal(status.nextReward.coins, CheckInSvc.getDayReward(1).coins);
});

test('checkin: success credits with checkin:<userId>:<date> txId', async () => {
  reset({ user: { checkInStreak: 2, longestStreak: 2, totalCheckIns: 2, lastCheckInDate: CheckInSvc.getMSTYesterday() } });
  const result = await CheckInSvc.doCheckIn(111);
  assert.equal(result.streak, 3);
  assert.equal(result.isStreakBroken, false);
  assert.equal(state.user.checkInStreak, 3);
  assert.equal(state.user.totalCheckIns, 3);
  const credit = state.walletCalls.find((c) => c.fn === 'creditCoin');
  assert.equal(credit.opts.txId, `checkin:USER-1:${CheckInSvc.getMSTToday()}`);
  // Conditional user update guard.
  const upd = state.userCalls.find((c) => c.op === 'findOneAndUpdate');
  assert.deepEqual(upd.filter.lastCheckInDate, { $ne: CheckInSvc.getMSTToday() });
});

test('checkin: first-ever and broken-streak flags', async () => {
  reset();
  let result = await CheckInSvc.doCheckIn(111);
  assert.equal(result.streak, 1);
  assert.equal(result.isStreakBroken, false, 'first-ever is not a broken streak');

  reset({ user: { checkInStreak: 9, longestStreak: 9, totalCheckIns: 9, lastCheckInDate: '2020-01-01' } });
  result = await CheckInSvc.doCheckIn(111);
  assert.equal(result.streak, 1);
  assert.equal(result.isStreakBroken, true);
  assert.equal(state.user.longestStreak, 9, 'longest streak preserved');
});

test('checkin: duplicate-key on record create maps to already_checked_in', async () => {
  reset();
  const dup = new Error('E11000 duplicate key'); dup.code = 11000;
  state.checkInCreateError = dup;
  await assert.rejects(() => CheckInSvc.doCheckIn(111), /already_checked_in/);
  assert.equal(state.walletCalls.length, 0);
});

test('checkin: credit failure rolls back record and streak fields', async () => {
  const yesterday = CheckInSvc.getMSTYesterday();
  reset({ user: { checkInStreak: 2, longestStreak: 2, totalCheckIns: 2, lastCheckInDate: yesterday } });
  state.failNextCredit = true;
  await assert.rejects(() => CheckInSvc.doCheckIn(111), /credit failed/);
  assert.equal(state.checkIns.length, 0, 'record removed — day not burned');
  assert.equal(state.user.checkInStreak, 2);
  assert.equal(state.user.lastCheckInDate, yesterday);
  assert.equal(state.user.totalCheckIns, 2);
});

test('checkin: conditional user-update miss rolls back the record', async () => {
  reset();
  // Simulate a concurrent winner stamping lastCheckInDate=today after our
  // record was created: the $ne-today update must miss and roll back.
  state.onCheckInCreate = () => { state.user.lastCheckInDate = CheckInSvc.getMSTToday(); };
  await assert.rejects(() => CheckInSvc.doCheckIn(111), /already_checked_in/);
  assert.equal(state.checkIns.length, 0);
  assert.equal(state.walletCalls.length, 0, 'no credit on the losing path');
});

test('checkin: blocked / restricted users are refused inside doCheckIn', async () => {
  for (const user of [
    { isBlocked: true },
    { restrictedRights: ['checkin'] },
    { restrictedRights: ['all'] },
  ]) {
    reset({ user });
    await assert.rejects(
      () => CheckInSvc.doCheckIn(111), (err) => err.code === 'restricted:checkin');
    assert.equal(state.checkIns.length, 0);
  }
});

// ══ Reward items ═════════════════════════════════════════════════════════════
test('reward item: reserve-first coupon redemption', async () => {
  reset();
  const { promo } = await Reward.redeemCouponItem(state.user, state.item);
  assert.match(promo.code, /^RW[ABCDEFGHJKLMNPQRSTUVWXYZ23456789]{8}$/);
  assert.equal(state.user.balanceCoin, 70);
  assert.equal(state.item.stockCount, 1);
  assert.equal(state.item.redeemCount, 1);
  assert.equal(state.item.redeemedBy.length, 1);
  const entryId = state.item.redeemedBy[0].entryId;
  assert.ok(entryId, 'reservation entry carries entryId');
  const debit = state.walletCalls.find((c) => c.fn === 'debitCoin');
  assert.equal(debit.opts.txId, `reward-item:${entryId}:debit`);

  // Reservation filter shape: status + stock branches + per-user $expr.
  const reserve = state.itemCalls.find((c) => c.op === 'findOneAndUpdate');
  assert.equal(reserve.filter.status, 'active');
  assert.deepEqual(reserve.filter.$or, [{ stockCount: -1 }, { stockCount: { $gt: 0 } }]);
  assert.ok(reserve.filter.$expr, 'per-user limit enforced in the atomic filter');
  assert.ok(Array.isArray(reserve.update), 'pipeline update keeps -1 stock at -1');
});

test('reward item: unlimited stock stays -1; coinPrice 0 skips debit', async () => {
  reset({ item: { stockCount: -1, coinPrice: 0 } });
  await Reward.redeemCouponItem(state.user, state.item);
  assert.equal(state.item.stockCount, -1);
  assert.equal(state.item.redeemCount, 1);
  assert.equal(state.walletCalls.filter((c) => c.fn === 'debitCoin').length, 0);
  assert.equal(state.user.balanceCoin, 100);
});

test('reward item: reservation refuses stock-out / hidden / per-user limit atomically', async () => {
  reset({ item: { stockCount: 0 } });
  assert.equal(await Reward.reserveRewardItem(state.item, state.user), null);
  assert.equal(state.item.redeemCount, 0);

  reset({ item: { status: 'hidden' } });
  assert.equal(await Reward.reserveRewardItem(state.item, state.user), null);

  reset({ item: { redeemedBy: [{ userId: 'USER-1', at: new Date(), entryId: 'old' }] } });
  assert.equal(await Reward.reserveRewardItem(state.item, state.user), null);
  assert.equal(state.item.redeemCount, 0);
  assert.equal(state.item.stockCount, 2, 'no stock consumed on refusal');
});

test('reward item: grant failure refunds debit and rolls back reservation', async () => {
  reset();
  state.promoErrors = [new Error('promo create failed')];
  await assert.rejects(() => Reward.redeemCouponItem(state.user, state.item), /promo create failed/);
  assert.equal(state.user.balanceCoin, 100, 'debit refunded');
  assert.equal(state.item.stockCount, 2, 'stock restored');
  assert.equal(state.item.redeemCount, 0);
  assert.equal(state.item.redeemedBy.length, 0);
  const refund = state.walletCalls.filter((c) => c.fn === 'creditCoin').at(-1);
  assert.match(refund.opts.txId, /^reward-item:.+:refund$/);
});

test('reward item: debit failure rolls back reservation, no coupon issued', async () => {
  reset();
  state.failDebit = true;
  await assert.rejects(() => Reward.redeemCouponItem(state.user, state.item), /debit failed/);
  assert.equal(state.promos.length, 0);
  assert.equal(state.item.stockCount, 2);
  assert.equal(state.item.redeemCount, 0);
  assert.equal(state.item.redeemedBy.length, 0);
});

test('reward item: product redemption reserve + grant; order failure rolls back', async () => {
  reset({ item: { rewardType: 'product' } });
  state.item.productId = state.product;
  const { order } = await Reward.redeemProductItem(state.user, state.item, []);
  assert.equal(order._id, 'ORDER-1');
  assert.equal(state.item.stockCount, 1);
  assert.equal(state.product.stockCount, 4);
  assert.equal(state.user.balanceCoin, 70);

  reset({ item: { rewardType: 'product' } });
  state.item.productId = state.product;
  state.orderError = new Error('order create failed');
  await assert.rejects(
    () => Reward.redeemProductItem(state.user, state.item, []), /order create failed/);
  assert.equal(state.item.stockCount, 2, 'reservation rolled back');
  assert.equal(state.item.redeemCount, 0);
  assert.equal(state.item.redeemedBy.length, 0);
  assert.equal(state.product.stockCount, 5, 'product stock restored');
  assert.equal(state.user.balanceCoin, 100, 'coin debit refunded');
});

test('reward item: restricted users are refused before reserving', async () => {
  for (const user of [
    { isBlocked: true },
    { restrictedRights: ['rewards'] },
    { restrictedRights: ['all'] },
  ]) {
    reset({ user });
    await assert.rejects(
      () => Reward.redeemCouponItem(state.user, state.item),
      (err) => err.code === 'restricted:rewards');
    assert.equal(state.itemCalls.length, 0);
  }
});

test('coupon codes: crypto format + retry on duplicate key', async () => {
  reset();
  const dup = () => { const e = new Error('dup'); e.code = 11000; return e; };
  state.promoErrors = [dup(), dup()];
  const promo = await Reward.issuePersonalCoupon(
    state.user, { discountType: 'Flat', value: 500 }, { source: 'test' });
  assert.match(promo.code, /^RW[ABCDEFGHJKLMNPQRSTUVWXYZ23456789]{8}$/);
  const codes = new Set(Array.from({ length: 200 }, () => Reward.genCouponCode()));
  assert.ok(codes.size > 190, 'codes are effectively unique');
});

// ══ Redeem codes ═════════════════════════════════════════════════════════════
test('redeem code: consume-first coupon redemption', async () => {
  reset();
  const { promo } = await Reward.redeemCouponCode(state.user, state.code);
  assert.ok(promo.code);
  assert.equal(state.code.currentUses, 1);
  assert.equal(state.code.usedBy.length, 1);
  assert.ok(state.code.usedBy[0].entryId);
  const consume = state.codeCalls.find((c) => c.op === 'findOneAndUpdate');
  assert.equal(consume.filter.isActive, true);
  assert.ok(Array.isArray(consume.filter.$and), 'expiry/maxUses/per-user conditions present');
});

test('redeem code: grant failure rolls back only this entry', async () => {
  reset({ code: { maxUses: 5, currentUses: 1, usedBy: [{ userId: 'OTHER', at: new Date(), entryId: 'other-entry' }] } });
  state.promoErrors = [new Error('promo create failed')];
  await assert.rejects(() => Reward.redeemCouponCode(state.user, state.code), /promo create failed/);
  assert.equal(state.code.currentUses, 1);
  assert.deepEqual(state.code.usedBy.map((u) => u.entryId), ['other-entry']);
});

test('redeem code: consume enforces maxUses / expiry / active / per-user limits', async () => {
  reset({ code: { maxUses: 1, currentUses: 1 } });
  assert.equal(await Reward.consumeRedeemCode(state.code, state.user), null);

  reset({ code: { expiryDate: new Date(Date.now() - 1000) } });
  assert.equal(await Reward.consumeRedeemCode(state.code, state.user), null);

  reset({ code: { isActive: false } });
  assert.equal(await Reward.consumeRedeemCode(state.code, state.user), null);

  // perUserLimit 2: one prior use still allows, two does not.
  reset({ code: { maxUses: null, perUserLimit: 2, usedBy: [{ userId: 'USER-1', entryId: 'a' }] } });
  assert.ok(await Reward.consumeRedeemCode(state.code, state.user));
  assert.equal(state.code.usedBy.length, 2);
  assert.equal(await Reward.consumeRedeemCode(state.code, state.user), null);

  // perUserLimit 0 = unlimited.
  reset({ code: { maxUses: null, perUserLimit: 0, usedBy: [{ userId: 'USER-1', entryId: 'a' }, { userId: 'USER-1', entryId: 'b' }] } });
  assert.ok(await Reward.consumeRedeemCode(state.code, state.user));
});

test('redeem code: product redemption by doc _id (rewardScene sess.id path)', async () => {
  const id = '507f1f77bcf86cd799439011';
  reset({ code: { _id: id, rewardType: 'product' } });
  state.code.productId = state.product;
  const { order } = await Reward.redeemProductCode(state.user, id, []);
  assert.equal(order._id, 'ORDER-1');
  assert.equal(state.code.currentUses, 1);
  assert.equal(state.product.stockCount, 4);
});

test('redeem code: restricted users are refused before consuming', async () => {
  reset({ user: { restrictedRights: ['rewards'] } });
  await assert.rejects(
    () => Reward.redeemCouponCode(state.user, state.code),
    (err) => err.code === 'restricted:rewards');
  assert.equal(state.codeCalls.length, 0);
  assert.equal(state.code.currentUses, 0);
});

// ══ Join bonus ═══════════════════════════════════════════════════════════════
function captureBot() {
  const handlers = [];
  const bot = {
    command: (...args) => handlers.push({ kind: 'command', args }),
    hears: (...args) => handlers.push({ kind: 'hears', args }),
    action: (...args) => handlers.push({ kind: 'action', args }),
    on: (...args) => handlers.push({ kind: 'on', args }),
  };
  return { bot, handlers };
}

function fakeSession() {
  return {
    startTransaction() { state.sessionEvents.push('start'); },
    async commitTransaction() { state.sessionEvents.push('commit'); },
    async abortTransaction() { state.sessionEvents.push('abort'); },
    async endSession() { state.sessionEvents.push('end'); },
  };
}

test('join bonus: restricted member with is_member counts as joined', async () => {
  assert.equal(registerJoinReward.isChannelMember({ status: 'restricted', is_member: true }), true);
  assert.equal(registerJoinReward.isChannelMember({ status: 'restricted', is_member: false }), false);
  assert.equal(registerJoinReward.isChannelMember({ status: 'member' }), true);
  assert.equal(registerJoinReward.isChannelMember({ status: 'left' }), false);
  assert.equal(registerJoinReward.isChannelMember({ status: 'kicked' }), false);

  reset();
  const { bot, handlers } = captureBot();
  registerJoinReward(bot);
  const claim = handlers.find((h) =>
    h.kind === 'action' && String(h.args[0]).includes('jb_claim'));
  assert.ok(claim.args.some((a) => a && a.right === 'rewards'),
    'claim handler gated by checkRestrictions(rewards)');
  const handler = claim.args.at(-1);

  const realStartSession = mongoose.startSession;
  mongoose.startSession = async () => fakeSession();
  try {
    const answers = [];
    const ctx = {
      from: { id: 111 }, match: [null, 'JR-1'],
      telegram: { getChatMember: async () => ({ status: 'restricted', is_member: true }) },
      answerCbQuery: async (msg) => answers.push(msg),
      reply: async () => {},
    };
    await handler(ctx);
    assert.ok(answers.some((a) => a.includes('25 MC')), 'bonus granted');
    assert.equal(state.user.balanceCoin, 125);
    const counter = state.joinCalls[0];
    assert.deepEqual(counter.filter, { _id: 'JR-1', isActive: true },
      'counter claim filters isActive');
    assert.ok(state.sessionEvents.includes('commit'));
    const credit = state.walletCalls.find((c) => c.fn === 'creditCoin');
    assert.equal(credit.opts.txId, 'join-reward:JR-1:USER-1');
  } finally { mongoose.startSession = realStartSession; }
});

test('join bonus: disabled during verify aborts with no payout', async () => {
  reset();
  state.joinCounterMatched = 0; // reward disabled between verify and claim
  const { bot, handlers } = captureBot();
  registerJoinReward(bot);
  const handler = handlers.find((h) =>
    h.kind === 'action' && String(h.args[0]).includes('jb_claim')).args.at(-1);

  const realStartSession = mongoose.startSession;
  mongoose.startSession = async () => fakeSession();
  try {
    const answers = [];
    const ctx = {
      from: { id: 111 }, match: [null, 'JR-1'],
      telegram: { getChatMember: async () => ({ status: 'member' }) },
      answerCbQuery: async (msg) => answers.push(msg),
      reply: async () => {},
    };
    await handler(ctx);
    assert.equal(state.user.balanceCoin, 100, 'no credit');
    assert.equal(state.walletCalls.length, 0);
    assert.ok(state.sessionEvents.includes('abort'));
    assert.ok(answers.some((a) => a.includes('မရှိတော့ပါ')));
  } finally { mongoose.startSession = realStartSession; }
});

test('join bonus: rewards-restricted user is refused in the handler', async () => {
  reset({ user: { restrictedRights: ['rewards'] } });
  const { bot, handlers } = captureBot();
  registerJoinReward(bot);
  const handler = handlers.find((h) =>
    h.kind === 'action' && String(h.args[0]).includes('jb_claim')).args.at(-1);
  const answers = [];
  const ctx = {
    from: { id: 111 }, match: [null, 'JR-1'],
    telegram: { getChatMember: async () => ({ status: 'member' }) },
    answerCbQuery: async (msg) => answers.push(msg),
    reply: async () => {},
  };
  await handler(ctx);
  assert.ok(answers.some((a) => a.includes('suspended')));
  assert.equal(state.walletCalls.length, 0);
});

// ══ rewards.js handler gating ════════════════════════════════════════════════
test('rewards handlers are gated by checkRestrictions(rewards), text capture is not', () => {
  const { bot, handlers } = captureBot();
  registerRewards(bot);
  const gated = handlers.filter((h) => h.kind !== 'on');
  assert.ok(gated.length >= 7);
  for (const h of gated) {
    assert.ok(
      h.args.some((a) => a && a.right === 'rewards'),
      `${h.kind} ${String(h.args[0])} must carry the rewards restriction middleware`);
  }
  const textHandler = handlers.find((h) => h.kind === 'on');
  assert.ok(textHandler);
  assert.ok(!textHandler.args.some((a) => a && a.right === 'rewards'),
    'global text capture must not block unrelated text');
});
