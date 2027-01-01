/**
 * Phase 4 referral fixes — stub-style logic tests (no DB, no network).
 *
 * Covers:
 *   1. registerReferral newness gate (totalDeposited === 0), blocked
 *      referrer/referee, self-referral, E11000 duplicate, fraud-check
 *      failure freezing the referral (fail-closed), case-insensitive code.
 *   2. processTopupCommission claim-first ordering (claim BEFORE any
 *      credit), race-loser pays nothing and releases budget, welcome-credit
 *      failure rolls the claim + budget back. Bonuses preserved:
 *      welcome 250 MC (50+200 folded), commission tiers unchanged.
 *   3. reverseTopupCommission reverses the 250 MC welcome on the first
 *      entry and records debt (instead of throwing) when a balance was
 *      already spent.
 *   4. onboardingScene 100 MC atomic claim filter + WalletService credit
 *      with txId ONBOARD_<telegramId>, credited only when the claim matched.
 *   5. getOrCreateCode atomic claim, winner's code returned, E11000 retry,
 *      longer suffix.
 *
 * Leaf dependencies are mocked in require.cache (same style as
 * refCampaignReward.test.js); the Referral/User mocks apply the conditional
 * filters + $inc/$set/$push/$pull against in-memory docs so the real
 * ordering/rollback logic is exercised.
 */

const test = require('node:test');
const assert = require('node:assert/strict');

let ctx;

function freshCtx(overrides = {}) {
  const referrer = {
    _id: 'REFERRER', telegramId: 111, username: 'alice',
    referralCode: '111ABCD2345', totalDeposited: 50000, isBlocked: false,
    ...(overrides.referrer || {}),
  };
  const referee = {
    _id: 'REFEREE', telegramId: 222, username: 'bob',
    referralCode: null, totalDeposited: 0, isBlocked: false,
    ...(overrides.referee || {}),
  };
  const referral = {
    _id: 'REF1',
    referrerId: referrer._id,
    refereeId: referee._id,
    referralCode: referrer.referralCode,
    status: 'Pending',
    commissionMode: 'first',
    commissionRate: 2,
    bonusPaid: false,
    totalCommissionKS: 0,
    totalCommissionCoins: 0,
    completedAt: null,
    topupAmount: null,
    commissionHistory: [],
    refereeBonus: { ks: 0, coins: 0 },
    isFraudSuspected: false,
    fraudReason: null,
    save: async function () { ctx.events.push('referralSave'); return this; },
    ...(overrides.referral || {}),
  };
  return {
    referrer,
    referee,
    referral,
    existingReferral: overrides.existingReferral || null,
    createdReferral: null,
    createShouldThrow: overrides.createShouldThrow || null,
    claimShouldFail: overrides.claimShouldFail || false,
    status: {
      referralEnabled: true,
      referralMinTopup: 1000,
      referralCommissionMode: 'first',
      referralCommissionRate: 2,
      referralTiers: [],
      referralWelcomeBonusCoins: 50,
      referralWelcomeBonusKS: 200,
      referralBudgetEnabled: false,
      ...(overrides.status || {}),
    },
    fraudShouldThrow: overrides.fraudShouldThrow || false,
    fraudShouldBlock: overrides.fraudShouldBlock || false,
    creditFailTxIds: new Set(overrides.creditFailTxIds || []),
    debitFailTxIds: new Set(overrides.debitFailTxIds || []),
    events: [],       // ordered event log for claim-first assertions
    credits: [],      // { fn, id, amount, txId }
    debits: [],       // { id, amount, txId }
    auditEvents: [],
    budgetReserved: 0,
    budgetReleased: 0,
    // onboarding
    onboardUser: {
      _id: 'NEWUSER', telegramId: 333, balanceCoin: 0,
      onboardingDone: false, onboardingBonusClaimed: false,
      ...(overrides.onboardUser || {}),
    },
    onboardClaimFilters: [],
    // code generation
    codeUser: {
      _id: 'CODEUSER', telegramId: 444123, referralCode: null,
      ...(overrides.codeUser || {}),
    },
    codeClaimFilters: [],
    codeClaimQueue: overrides.codeClaimQueue || null, // array of 'ok'|'null'|'e11000'
    codeWinner: overrides.codeWinner || null,
  };
}

function mockModule(relPath, exports) {
  const abs = require.resolve(relPath);
  require.cache[abs] = { id: abs, filename: abs, loaded: true, exports };
}

// Apply $inc/$set (incl. dotted + positional commissionHistory.$.)/$push/$pull
// to the in-memory referral doc.
function applyReferralUpdate(doc, filter, update) {
  if (update.$inc) {
    for (const [k, v] of Object.entries(update.$inc)) doc[k] = (doc[k] || 0) + v;
  }
  if (update.$set) {
    for (const [k, v] of Object.entries(update.$set)) {
      if (k.startsWith('commissionHistory.$.')) {
        const field = k.slice('commissionHistory.$.'.length);
        const txId = filter.commissionHistory?.$elemMatch?.txId;
        const entry = doc.commissionHistory.find((e) => e.txId === txId);
        if (entry) entry[field] = v;
      } else if (k.includes('.')) {
        const [head, tail] = k.split('.');
        doc[head] = { ...(doc[head] || {}), [tail]: v };
      } else {
        doc[k] = v;
      }
    }
  }
  if (update.$push?.commissionHistory) doc.commissionHistory.push(update.$push.commissionHistory);
  if (update.$pull?.commissionHistory) {
    const txId = update.$pull.commissionHistory.txId;
    doc.commissionHistory = doc.commissionHistory.filter((e) => e.txId !== txId);
  }
  return doc;
}

function referralFilterMatches(doc, filter) {
  if (filter.status?.$in && !filter.status.$in.includes(doc.status)) return false;
  if ('isFraudSuspected' in filter && doc.isFraudSuspected !== filter.isFraudSuspected) return false;
  if ('bonusPaid' in filter && doc.bonusPaid !== filter.bonusPaid) return false;
  const histTx = filter['commissionHistory.txId'];
  if (histTx && typeof histTx === 'object' && '$ne' in histTx) {
    if (doc.commissionHistory.some((e) => e.txId === histTx.$ne)) return false;
  } else if (typeof histTx === 'string') {
    if (!doc.commissionHistory.some((e) => e.txId === histTx)) return false;
  }
  const elem = filter.commissionHistory?.$elemMatch;
  if (elem) {
    const entry = doc.commissionHistory.find((e) => e.txId === elem.txId);
    if (!entry) return false;
    if (elem.reversed && typeof elem.reversed === 'object' && '$ne' in elem.reversed) {
      if (entry.reversed === elem.reversed.$ne) return false;
    } else if ('reversed' in elem && entry.reversed !== elem.reversed) return false;
  }
  return true;
}

mockModule('../src/models/Referral', {
  findOne: async (filter) => {
    // registerReferral's already-referred check is exactly { refereeId };
    // processTopupCommission also filters by status/isFraudSuspected.
    if (filter.refereeId && !filter.status) return ctx.existingReferral;
    if (filter['commissionHistory.txId']) {
      return ctx.referral.commissionHistory.some((e) => e.txId === filter['commissionHistory.txId'])
        ? ctx.referral : null;
    }
    return ctx.referral;
  },
  create: async (doc) => {
    ctx.events.push('referralCreate');
    if (ctx.createShouldThrow) throw ctx.createShouldThrow;
    ctx.createdReferral = { ...ctx.referral, ...doc, commissionHistory: [] };
    // registerReferral mutates/saves the created doc; keep ctx.referral in sync
    Object.assign(ctx.referral, doc);
    return ctx.referral;
  },
  countDocuments: async () => 0,
  findOneAndUpdate: async (filter, update) => {
    const kind = update.$push ? 'claim' : update.$pull ? 'rollbackPull'
      : update.$set?.['commissionHistory.$.reversed'] === true ? 'reversalClaim'
      : update.$set?.['commissionHistory.$.reversed'] === false ? 'reversalUnclaim'
      : 'referralUpdate';
    ctx.events.push(kind);
    if (kind === 'claim' && ctx.claimShouldFail) return null;
    if (!referralFilterMatches(ctx.referral, filter)) return null;
    return applyReferralUpdate(ctx.referral, filter, update);
  },
  updateOne: async (filter, update) => {
    ctx.events.push('referralUpdateOne');
    applyReferralUpdate(ctx.referral, filter, update);
    return { modifiedCount: 1 };
  },
});

mockModule('../src/models/User', {
  findById: async (id) => {
    if (id === ctx.referee._id) return ctx.referee;
    if (id === ctx.referrer._id) return ctx.referrer;
    if (id === ctx.codeUser._id) return ctx.codeWinner || ctx.codeUser;
    if (id === ctx.onboardUser._id) return ctx.onboardUser;
    return null;
  },
  findByTelegramId: async (telegramId) => {
    if (telegramId === ctx.codeUser.telegramId) return ctx.codeUser;
    if (telegramId === ctx.referee.telegramId) return ctx.referee;
    return null;
  },
  findOne: async (filter) => {
    if (filter.referralCode) {
      return filter.referralCode === ctx.referrer.referralCode ? ctx.referrer : null;
    }
    if (filter.telegramId === ctx.onboardUser.telegramId) return ctx.onboardUser;
    return null;
  },
  findOneAndUpdate: async (filter, update) => {
    // Onboarding claim
    if ('onboardingBonusClaimed' in filter) {
      ctx.onboardClaimFilters.push(filter);
      ctx.events.push('onboardClaim');
      if (ctx.onboardUser.onboardingBonusClaimed === true) return null;
      Object.assign(ctx.onboardUser, update.$set);
      return ctx.onboardUser;
    }
    // Referral-code claim
    ctx.codeClaimFilters.push(filter);
    const behaviour = ctx.codeClaimQueue ? ctx.codeClaimQueue.shift() : 'ok';
    if (behaviour === 'e11000') {
      const err = new Error('E11000 duplicate key');
      err.code = 11000;
      throw err;
    }
    if (behaviour === 'null') return null;
    if (ctx.codeUser.referralCode) return null;
    ctx.codeUser.referralCode = update.$set.referralCode;
    return ctx.codeUser;
  },
  updateOne: async (filter, update) => {
    if (filter._id === ctx.onboardUser._id) Object.assign(ctx.onboardUser, update.$set);
    return { modifiedCount: 1 };
  },
});

mockModule('../src/models/SystemStatus', {
  get: async () => ctx.status,
  reserveReferralBudget: async (amount) => {
    ctx.budgetReserved += amount;
    ctx.events.push('budgetReserve');
    return { allowed: true, reserved: true };
  },
  releaseReferralBudget: async (amount) => {
    ctx.budgetReleased += amount;
    ctx.events.push('budgetRelease');
    return true;
  },
});

mockModule('../src/services/WalletService', {
  creditCoin: async (id, amount, opts = {}) => {
    ctx.events.push(`creditCoin:${opts.txId}`);
    if (ctx.creditFailTxIds.has(opts.txId)) throw new Error('wallet down');
    ctx.credits.push({ fn: 'creditCoin', id, amount, txId: opts.txId });
    return { _id: id };
  },
  creditKS: async (id, amount, opts = {}) => {
    ctx.events.push(`creditKS:${opts.txId}`);
    if (ctx.creditFailTxIds.has(opts.txId)) throw new Error('wallet down');
    ctx.credits.push({ fn: 'creditKS', id, amount, txId: opts.txId });
    return { _id: id };
  },
  debitCoin: async (id, amount, opts = {}) => {
    ctx.events.push(`debitCoin:${opts.txId}`);
    if (ctx.debitFailTxIds.has(opts.txId)) throw new Error('Insufficient coin balance');
    ctx.debits.push({ id, amount, txId: opts.txId });
    return { _id: id };
  },
});

mockModule('../src/services/logger', {
  auditLog: async (_uid, action) => { ctx.auditEvents.push(action); },
});

mockModule('../src/services/FraudDetector', {
  checkReferralFraud: async () => {
    if (ctx.fraudShouldThrow) throw new Error('fraud service down');
    return ctx.fraudShouldBlock
      ? { shouldBlock: true, flags: [{ type: 'SELF_REFERRAL' }] }
      : { shouldBlock: false, flags: [] };
  },
  checkTopupFraud: async () => {},
});

// RefCampaignService is required lazily by ReferralService — stub its leaves.
mockModule('../src/models/RefCampaign', {
  getActive: async () => null,
  getActiveMany: async () => [],
  findOneAndUpdate: async () => null,
  updateOne: async () => {},
});
mockModule('../src/models/RefCampaignEntry', {
  updateOne: async () => ({}),
  findOneAndUpdate: async () => null,
  findById: async () => null,
});
mockModule('../src/services/PromoService', {
  generateCoupon: async () => ({ code: 'REF-TEST' }),
});
mockModule('../src/utils/accountAge', { estimateAccountAgeDays: () => 9999 });
mockModule('../config/settings', { config: { bot: { adminId: 1 } } });

const ReferralService = require('../src/services/ReferralService');
const onboardingScene = require('../src/scenes/onboardingScene');

const telegram = { sendMessage: async () => {} };

// ── 1. registerReferral gates ─────────────────────────────────────────────────

test('newness gate: referee who already deposited cannot be referred', async () => {
  ctx = freshCtx({ referee: { totalDeposited: 5000 } });
  const result = await ReferralService.registerReferral(ctx.referee._id, ctx.referrer.referralCode, telegram);
  assert.equal(result, null);
  assert.ok(!ctx.events.includes('referralCreate'), 'no referral created for existing customer');
});

test('blocked referee and blocked referrer are rejected', async () => {
  ctx = freshCtx({ referee: { isBlocked: true } });
  assert.equal(await ReferralService.registerReferral(ctx.referee._id, ctx.referrer.referralCode, telegram), null);
  assert.ok(!ctx.events.includes('referralCreate'));

  ctx = freshCtx({ referrer: { isBlocked: true } });
  assert.equal(await ReferralService.registerReferral(ctx.referee._id, ctx.referrer.referralCode, telegram), null);
  assert.ok(!ctx.events.includes('referralCreate'));
});

test('self-referral is rejected', async () => {
  ctx = freshCtx();
  // Referee is the code owner themselves.
  const result = await ReferralService.registerReferral(ctx.referrer._id, ctx.referrer.referralCode, telegram);
  assert.equal(result, null);
  assert.ok(!ctx.events.includes('referralCreate'));
});

test('referral code lookup is case-insensitive and stored normalized', async () => {
  ctx = freshCtx();
  const result = await ReferralService.registerReferral(
    ctx.referee._id, `  ${ctx.referrer.referralCode.toLowerCase()} `, telegram
  );
  assert.ok(result, 'lowercase code resolves');
  assert.equal(ctx.createdReferral.referralCode, ctx.referrer.referralCode);
});

test('E11000 on create (concurrent registration) returns null, not a throw', async () => {
  const dup = new Error('E11000 duplicate key');
  dup.code = 11000;
  ctx = freshCtx({ createShouldThrow: dup });
  const result = await ReferralService.registerReferral(ctx.referee._id, ctx.referrer.referralCode, telegram);
  assert.equal(result, null);
});

test('fraud check throwing freezes the referral (fail-closed, never payable Pending)', async () => {
  ctx = freshCtx({ fraudShouldThrow: true });
  const result = await ReferralService.registerReferral(ctx.referee._id, ctx.referrer.referralCode, telegram);
  assert.equal(result, null);
  assert.equal(ctx.referral.status, 'Frozen');
  assert.equal(ctx.referral.isFraudSuspected, true);
  assert.equal(ctx.referral.fraudReason, 'fraud_check_error');
});

// ── 2. processTopupCommission claim-first ─────────────────────────────────────

test('claim happens BEFORE commission + welcome credits; amounts preserved (200 + 250 MC)', async () => {
  ctx = freshCtx({ status: { referralBudgetEnabled: true } });
  const result = await ReferralService.processTopupCommission(ctx.referee._id, 10000, telegram, 'TOPUP-1');

  assert.ok(result);
  assert.equal(result.commissionKS, 200); // Bronze 2% of 10,000 — tier logic unchanged
  assert.equal(result.isFirstTopup, true);

  const claimIdx = ctx.events.indexOf('claim');
  const commissionIdx = ctx.events.indexOf('creditCoin:referral:commission:TOPUP-1');
  const welcomeIdx = ctx.events.indexOf('creditCoin:referral:welcome:REF1');
  assert.ok(claimIdx !== -1 && commissionIdx !== -1 && welcomeIdx !== -1, ctx.events.join(','));
  assert.ok(claimIdx < commissionIdx && claimIdx < welcomeIdx, 'claim-first ordering');

  const welcome = ctx.credits.find((c) => c.txId === 'referral:welcome:REF1');
  assert.equal(welcome.amount, 250, 'welcome is 50+200 folded = 250 MC');
  assert.equal(welcome.id, ctx.referee._id);
  assert.equal(ctx.referral.status, 'Completed');
  assert.equal(ctx.referral.bonusPaid, true);
  assert.equal(ctx.referral.commissionHistory.length, 1);
  assert.equal(ctx.referral.commissionHistory[0].txId, 'TOPUP-1');
  assert.equal(ctx.referral.refereeBonus.coins, 250, 'welcome amount recorded for reversal');
  assert.equal(ctx.budgetReleased, 0, 'budget stays reserved on success');
});

test('race loser (claim returns null) credits nothing and releases budget', async () => {
  ctx = freshCtx({ status: { referralBudgetEnabled: true }, claimShouldFail: true });
  const result = await ReferralService.processTopupCommission(ctx.referee._id, 10000, telegram, 'TOPUP-1');
  assert.equal(result, null);
  assert.equal(ctx.credits.length, 0, 'loser must not pay');
  assert.equal(ctx.budgetReserved, 200);
  assert.equal(ctx.budgetReleased, 200, 'budget reservation released, not leaked');
});

test('welcome credit failure rolls back claim + budget and rethrows', async () => {
  ctx = freshCtx({
    status: { referralBudgetEnabled: true },
    creditFailTxIds: ['referral:welcome:REF1'],
  });
  await assert.rejects(
    ReferralService.processTopupCommission(ctx.referee._id, 10000, telegram, 'TOPUP-1'),
    /wallet down/
  );
  // Claim fully undone so a retry can re-claim (commission credit that
  // landed is txId-idempotent on retry).
  assert.equal(ctx.referral.commissionHistory.length, 0, 'history entry pulled');
  assert.equal(ctx.referral.bonusPaid, false);
  assert.equal(ctx.referral.status, 'Pending');
  assert.equal(ctx.referral.totalCommissionCoins, 0);
  assert.equal(ctx.referral.refereeBonus.coins, 0);
  assert.equal(ctx.budgetReleased, 200, 'budget released on welcome failure');
});

test('missing topupTxId mints a claim/history id and deterministic commission txId', async () => {
  ctx = freshCtx();
  const result = await ReferralService.processTopupCommission(ctx.referee._id, 10000, telegram);
  assert.ok(result);
  const entry = ctx.referral.commissionHistory[0];
  assert.ok(entry.txId && entry.txId.startsWith('legacy-'), `history txId minted: ${entry.txId}`);
  const commission = ctx.credits.find((c) => c.id === ctx.referrer._id);
  assert.equal(commission.txId, `referral:commission:${entry.txId}`);
});

// ── 3. reverseTopupCommission ─────────────────────────────────────────────────

function reversalCtx(overrides = {}) {
  return freshCtx({
    status: { referralBudgetEnabled: true },
    referral: {
      status: 'Completed',
      bonusPaid: true,
      totalCommissionCoins: 200,
      refereeBonus: { ks: 0, coins: 250 },
      commissionHistory: [{
        topupAmount: 10000, commissionRate: 2, commissionKS: 200,
        commissionCoins: 200, paidAt: new Date(), txId: 'TOPUP-1', reversed: false,
      }],
    },
    ...overrides,
  });
}

test('reversal debits commission AND 250 MC welcome, releases budget', async () => {
  ctx = reversalCtx();
  const result = await ReferralService.reverseTopupCommission('TOPUP-1', 'System', 'refunded');
  assert.ok(result);
  assert.equal(result.debtCoins, 0);
  assert.deepEqual(
    ctx.debits.map((d) => [d.id, d.amount, d.txId]),
    [
      ['REFERRER', 200, 'referral:reversal:TOPUP-1'],
      ['REFEREE', 250, 'referral:welcome-reversal:REF1'],
    ]
  );
  assert.equal(ctx.referral.commissionHistory[0].reversed, true);
  assert.equal(ctx.referral.totalCommissionCoins, 0);
  assert.equal(ctx.budgetReleased, 200);
});

test('reversal with spent welcome balance records debt instead of throwing forever', async () => {
  ctx = reversalCtx({ debitFailTxIds: ['referral:welcome-reversal:REF1'] });
  const result = await ReferralService.reverseTopupCommission('TOPUP-1', 'System', 'refunded');
  assert.ok(result, 'does not throw on insufficient balance');
  assert.equal(result.welcomeDebtCoins, 250);
  assert.equal(result.debtCoins, 250);
  assert.equal(ctx.referral.commissionHistory[0].reversed, true, 'entry stays reversed');
  assert.ok(ctx.auditEvents.includes('REFERRAL_REVERSAL_DEBT'), 'debt audited');
  // Commission was recovered, so its budget is released and totals drop.
  assert.equal(ctx.budgetReleased, 200);
  assert.equal(ctx.referral.totalCommissionCoins, 0);

  // A retry is a clean no-op (already reversed), not another throw/debit.
  const again = await ReferralService.reverseTopupCommission('TOPUP-1', 'System', 'refunded');
  assert.equal(again, null);
});

// ── 4. Onboarding 100 MC ──────────────────────────────────────────────────────

test('onboarding award: atomic claim filter, 100 MC via WalletService ONBOARD_<telegramId>', async () => {
  ctx = freshCtx();
  await onboardingScene.awardBonus(333);

  assert.equal(ctx.onboardClaimFilters.length, 1);
  assert.deepEqual(ctx.onboardClaimFilters[0].onboardingBonusClaimed, { $ne: true });
  assert.equal(ctx.onboardClaimFilters[0].telegramId, 333);
  assert.equal(ctx.credits.length, 1);
  assert.equal(ctx.credits[0].amount, 100);
  assert.equal(ctx.credits[0].txId, 'ONBOARD_333');
  assert.equal(ctx.credits[0].id, 'NEWUSER');
  // Claim precedes credit.
  assert.ok(ctx.events.indexOf('onboardClaim') < ctx.events.indexOf('creditCoin:ONBOARD_333'));

  // Second call: claim no longer matches, nothing credited again.
  await onboardingScene.awardBonus(333);
  assert.equal(ctx.credits.length, 1, 'no double onboarding bonus');
});

// ── 5. Referral code generation ───────────────────────────────────────────────

test('getOrCreateCode claims atomically (null/missing filter) with longer suffix', async () => {
  ctx = freshCtx();
  const code = await ReferralService.getOrCreateCode(444123);
  assert.equal(ctx.codeClaimFilters.length, 1);
  assert.deepEqual(ctx.codeClaimFilters[0].$or, [
    { referralCode: null },
    { referralCode: { $exists: false } },
  ]);
  assert.match(code, /^123[ABCDEFGHJKLMNPQRSTUVWXYZ23456789]{8}$/);
});

test('getOrCreateCode returns the race winner code when its claim loses', async () => {
  ctx = freshCtx({
    codeClaimQueue: ['null'],
    codeWinner: { _id: 'CODEUSER', telegramId: 444123, referralCode: '123WINNER99' },
  });
  const code = await ReferralService.getOrCreateCode(444123);
  assert.equal(code, '123WINNER99');
});

test('getOrCreateCode retries with a fresh code on E11000 collision', async () => {
  ctx = freshCtx({ codeClaimQueue: ['e11000', 'ok'] });
  const code = await ReferralService.getOrCreateCode(444123);
  assert.match(code, /^123[ABCDEFGHJKLMNPQRSTUVWXYZ23456789]{8}$/);
  assert.equal(ctx.codeClaimFilters.length, 2);
});
