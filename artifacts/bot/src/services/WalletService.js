/**
 * WalletService — Phase 3 financial engine.
 *
 * All financial operations go through here — never mutate User.balanceKS
 * or User.balanceCoin directly. Every operation writes a Transaction record
 * (append-only ledger; corrections are new entries, never edits/deletes).
 *
 * Atomicity model (works on standalone MongoDB AND replica sets):
 *  - Balance changes are single-document conditional updates
 *    (findOneAndUpdate with $inc and, for debits, a balance >= amount guard),
 *    so concurrent debits cannot double-spend or drive a balance negative.
 *  - A caller-supplied txId is an idempotency key: replaying the same txId
 *    for the same user returns the original transaction without moving money
 *    again. txId has a unique sparse index as the final backstop.
 *  - If the ledger write fails after the balance moved, the balance change
 *    is compensated (reversed) before the error propagates.
 *  - When a caller passes a Mongoose session (multi-document transaction on
 *    a replica set), all writes join that session instead.
 *
 * Coin Bonus on Top-up (applied automatically):
 *   Silver  → 1.0% of KS amount → Coins
 *   Gold    → 1.5%
 *   Platinum → 2.0%
 */

const User = require('../models/User');
const Transaction = require('../models/Transaction');

const COIN_BONUS_RATE = { Silver: 0.01, Gold: 0.015, Platinum: 0.02 };

let _ratesCache = null;
let _ratesCacheExpiry = 0;

async function getCoinBonusRates() {
  if (Date.now() < _ratesCacheExpiry && _ratesCache) return _ratesCache;
  try {
    const GameConfig = require('../models/GameConfig');
    const cfg = await GameConfig.get();
    _ratesCache = {
      Silver: cfg.coinBonusRateSilver,
      Gold: cfg.coinBonusRateGold,
      Platinum: cfg.coinBonusRatePlatinum,
    };
    _ratesCacheExpiry = Date.now() + 60_000;
    return _ratesCache;
  } catch {
    return COIN_BONUS_RATE;
  }
}

function _invalidateRateCache() {
  _ratesCache = null;
  _ratesCacheExpiry = 0;
}

function generateTxId() {
  const date = new Date().toISOString().slice(0, 10).replace(/-/g, '');
  const rand = Math.random().toString(36).slice(2, 6).toUpperCase();
  return `MGS-${date}-${rand}`;
}

async function ensureUniqueTxId() {
  let txId;
  let attempts = 0;
  do {
    txId = generateTxId();
    attempts++;
    if (attempts > 10) throw new Error('Could not generate unique txId');
  } while (await Transaction.isDuplicate(txId));
  return txId;
}

function assertPositiveAmount(amount, label) {
  if (!Number.isFinite(amount) || amount <= 0) {
    throw new Error(`${label} amount must be a positive number`);
  }
}

function withSession(query, session) {
  return session ? query.session(session) : query;
}

/**
 * Idempotency lookup. Returns the existing transaction when txId was already
 * processed for this user; throws when the txId belongs to someone else
 * (reference collision / tampering must never silently alias accounts).
 */
async function findIdempotent(txId, userId, session) {
  if (!txId) return null;
  const existing = await withSession(Transaction.findOne({ txId }), session);
  if (!existing) return null;
  if (String(existing.userId) !== String(userId)) {
    throw new Error('Transaction reference already used by another account');
  }
  return existing;
}

/**
 * Core balance movement: conditional atomic $inc + append-only ledger entry.
 * delta > 0 credit, delta < 0 debit (guarded so balance never goes negative).
 */
async function moveBalance(userId, field, delta, ledger, { session = null, extraInc = {} } = {}) {
  const filter = { _id: userId };
  if (delta < 0) filter[field] = { $gte: -delta };

  const update = { $inc: { [field]: delta, ...extraInc } };
  const user = await withSession(
    User.findOneAndUpdate(filter, update, { new: true }),
    session,
  );
  if (!user) {
    const exists = await withSession(User.exists({ _id: userId }), session);
    if (!exists) throw new Error('User not found');
    throw new Error(
      field === 'balanceKS'
        ? `Insufficient KS balance. Need: ${-delta}`
        : 'Insufficient coin balance',
    );
  }

  const balanceAfter = user[field];
  try {
    const docs = await Transaction.create(
      [{ ...ledger, userId: user._id, balanceBefore: balanceAfter - delta, balanceAfter }],
      session ? { session } : {},
    );
    return { transaction: Array.isArray(docs) ? docs[0] : docs, user };
  } catch (err) {
    if (!session) {
      // Compensate: reverse the balance move so money never moves without a
      // ledger entry. Best-effort; a failure here is logged loudly for admin
      // reconciliation (the original error still propagates).
      const reversal = { [field]: -delta };
      for (const [k, v] of Object.entries(extraInc)) reversal[k] = -v;
      await User.findByIdAndUpdate(userId, { $inc: reversal }).catch((e) =>
        console.error('[WalletService] COMPENSATION FAILED', userId, field, delta, e.message),
      );
    }
    throw err;
  }
}

async function creditKS(
  userId,
  amount,
  { type = 'AdminCredit', note = '', paymentMethod = null, screenshotUrl = null, txId = null, session = null } = {},
) {
  assertPositiveAmount(amount, 'Credit');
  const existing = await findIdempotent(txId, userId, session);
  if (existing) {
    const user = await withSession(User.findById(userId), session);
    return { transaction: existing, user, duplicate: true };
  }
  const finalTxId = txId || (await ensureUniqueTxId());
  const extraInc = type === 'Topup' ? { totalDeposited: amount } : {};
  const result = await moveBalance(
    userId,
    'balanceKS',
    amount,
    { type, wallet: 'KS', amount, txId: finalTxId, status: 'Completed', paymentMethod, screenshotUrl, note },
    { session, extraInc },
  );
  if (type === 'Topup' && typeof result.user.recalcTier === 'function') {
    result.user.recalcTier();
    await result.user.save(session ? { session } : undefined).catch(() => {});
  }
  return result;
}

async function debitKS(userId, amount, { type = 'Purchase', note = '', txId = null, session = null } = {}) {
  assertPositiveAmount(amount, 'Debit');
  const existing = await findIdempotent(txId, userId, session);
  if (existing) {
    const user = await withSession(User.findById(userId), session);
    return { transaction: existing, user, duplicate: true };
  }
  const finalTxId = txId || (await ensureUniqueTxId());
  return moveBalance(
    userId,
    'balanceKS',
    -amount,
    { type, wallet: 'KS', amount: -amount, txId: finalTxId, status: 'Completed', note },
    { session },
  );
}

async function creditCoin(userId, amount, { type = 'Bonus', note = '', txId = null, session = null } = {}) {
  assertPositiveAmount(amount, 'Coin credit');
  const existing = await findIdempotent(txId, userId, session);
  if (existing) return withSession(User.findById(userId), session);
  const { user } = await moveBalance(
    userId,
    'balanceCoin',
    amount,
    { type, wallet: 'Coin', amount, txId: txId || undefined, status: 'Completed', note },
    { session },
  );
  return user;
}

async function debitCoin(userId, amount, { type = 'Debit', note = '', txId = null, session = null } = {}) {
  assertPositiveAmount(amount, 'Coin debit');
  const existing = await findIdempotent(txId, userId, session);
  if (existing) return withSession(User.findById(userId), session);
  const { user } = await moveBalance(
    userId,
    'balanceCoin',
    -amount,
    { type, wallet: 'Coin', amount: -amount, txId: txId || undefined, status: 'Completed', note },
    { session },
  );
  return user;
}

async function calcCoinBonus(amountKS, tier = 'Silver') {
  const rates = await getCoinBonusRates();
  const rate = rates[tier] || rates.Silver;
  return Math.floor(amountKS * rate);
}

/**
 * Create a PENDING top-up transaction (before admin approval).
 * A screenshot never credits a wallet — only approveTopup does, after a
 * human admin decision. One pending request per user is enforced by the
 * partial unique index uniq_pending_topup_per_user.
 */
async function createPendingTopup(userId, { amountKS, paymentMethod, screenshotUrl, screenshotHash = null }) {
  assertPositiveAmount(amountKS, 'Top-up');
  const user = await User.findById(userId);
  if (!user) throw new Error('User not found');

  if (await Transaction.hasPendingTopup(userId)) {
    throw new Error('You already have a pending top-up request. Please wait for it to be processed.');
  }

  const txId = await ensureUniqueTxId();
  try {
    const tx = await Transaction.create({
      userId: user._id,
      type: 'Topup',
      wallet: 'KS',
      amount: amountKS,
      balanceBefore: user.balanceKS,
      balanceAfter: user.balanceKS,
      txId,
      status: 'Pending',
      paymentMethod,
      screenshotUrl,
      screenshotHash,
      note: 'Awaiting admin approval',
    });
    return { transaction: tx, txId, user };
  } catch (err) {
    if (err && err.code === 11000) {
      throw new Error('You already have a pending top-up request. Please wait for it to be processed.');
    }
    throw err;
  }
}

/**
 * Approve a pending top-up exactly once: atomic Pending→Completed claim,
 * then KS credit + coin bonus with deterministic idempotency keys.
 * The pending record itself becomes the Completed ledger entry (single
 * entry per top-up; previously a `<txId>_approved` shadow entry plus a
 * second credit entry double-counted history).
 */
async function approveTopup(txId, adminId) {
  const claimed = await Transaction.findOneAndUpdate(
    { txId, type: 'Topup', status: 'Pending' },
    { $set: { status: 'Completed', processedBy: adminId, note: 'Approved by admin' } },
    { new: true },
  );
  if (!claimed) {
    const existing = await Transaction.findOne({
      $or: [{ txId }, { txId: `${txId}_approved` }],
      type: 'Topup',
    });
    if (existing && existing.status === 'Completed') throw new Error('This top-up was already approved');
    if (existing && existing.status === 'Rejected') throw new Error('This top-up was already rejected');
    throw new Error('Pending top-up not found');
  }

  const userId = claimed.userId;
  const amountKS = claimed.amount;
  let user;
  let creditApplied = false;
  try {
    user = await User.findOneAndUpdate(
      { _id: userId },
      { $inc: { balanceKS: amountKS, totalDeposited: amountKS } },
      { new: true },
    );
    if (!user) throw new Error('User not found');
    creditApplied = true;
    // Stamp the ledger entry with the real balances around the credit.
    await Transaction.updateOne(
      { _id: claimed._id },
      { $set: { balanceBefore: user.balanceKS - amountKS, balanceAfter: user.balanceKS } },
    );
    if (typeof user.recalcTier === 'function') {
      user.recalcTier();
      await user.save().catch(() => {});
    }
  } catch (err) {
    if (creditApplied) {
      // Money already moved: never roll back to Pending (re-approve would
      // double-credit). Keep Completed; balances stamp is best-effort.
      console.error('[WalletService] approve post-credit error (kept Completed)', txId, err.message);
      user = user || await User.findById(userId);
    } else {
    // Roll the claim back so the request can be approved again.
    await Transaction.updateOne(
      { _id: claimed._id, status: 'Completed' },
      { $set: { status: 'Pending', processedBy: null, note: 'Awaiting admin approval' } },
    ).catch((e) => console.error('[WalletService] approve rollback failed', txId, e.message));
    throw err;
    }
  }

  const bonusCoins = await calcCoinBonus(amountKS, user.membershipTier);
  if (bonusCoins > 0) {
    const rates = await getCoinBonusRates();
    await creditCoin(userId, bonusCoins, {
      type: 'Bonus',
      note: `Top-up bonus — ${user.membershipTier} tier (${Math.round((rates[user.membershipTier] || 0.01) * 100 * 10) / 10}%)`,
      txId: `${txId}_bonus`,
    }).catch((e) => console.error('[WalletService] topup bonus error:', e.message));
  }

  // Optional promotions: failure must not roll back a successful credit.
  let happyHourCoins = 0;
  let happyHourPct = 0;
  try {
    const { happyHourBonusMC } = require('./PromoPerksService');
    const hh = await happyHourBonusMC(amountKS);
    if (hh.bonus > 0) {
      happyHourCoins = hh.bonus;
      happyHourPct = hh.pct;
      await creditCoin(userId, happyHourCoins, {
        type: 'Bonus',
        note: `Happy Hour bonus (+${hh.pct}%)`,
        txId: `${txId}_happyhour`,
      });
    }
  } catch (e) {
    console.error('[WalletService] happy hour bonus error:', e.message);
  }

  let topupCoupon = null;
  try {
    const SystemStatus = require('../models/SystemStatus');
    const st = await SystemStatus.get();
    if (st.topupCouponEnabled && amountKS >= (st.topupCouponMinKS || 0) && st.topupCouponValue > 0) {
      const { generateCoupon } = require('./PromoService');
      const expiryDate = new Date(Date.now() + (st.topupCouponExpiryDays || 7) * 24 * 60 * 60 * 1000);
      topupCoupon = await generateCoupon(adminId, {
        discountType: st.topupCouponType || 'Percentage',
        value: st.topupCouponValue,
        maxUses: 1,
        perUserLimit: 1,
        expiryDate,
        scopeType: st.topupCouponScopeType || 'all',
        scopeCategories: st.topupCouponScopeCategories || [],
        scopeProducts: st.topupCouponScopeProducts || [],
        restrictedToUserId: userId,
        source: 'topup',
        description: `Top-up reward — ${amountKS.toLocaleString()} KS (${txId})`,
        prefix: 'TU',
      });
    }
  } catch (e) {
    console.error('[WalletService] topup coupon grant error:', e.message);
  }

  const finalUser = await User.findById(userId);
  return { user: finalUser, amountKS, bonusCoins, happyHourCoins, happyHourPct, topupCoupon, txId };
}

/** Reject a pending top-up exactly once (atomic claim). */
async function rejectTopup(txId, adminId, reason) {
  const tx = await Transaction.findOneAndUpdate(
    { txId, type: 'Topup', status: 'Pending' },
    { $set: { status: 'Rejected', processedBy: adminId, rejectionReason: reason, note: `Rejected: ${reason}` } },
    { new: true },
  ).populate('userId');
  if (!tx) {
    const existing = await Transaction.findOne({ txId, type: 'Topup' });
    if (existing && existing.status === 'Completed') throw new Error('This top-up was already approved');
    if (existing && existing.status === 'Rejected') throw new Error('This top-up was already rejected');
    throw new Error('Pending top-up not found');
  }
  return { transaction: tx, user: tx.userId, amountKS: tx.amount };
}

async function getBalance(telegramId) {
  const user = await User.findByTelegramId(telegramId);
  if (!user) return null;
  return { balanceKS: user.balanceKS, balanceCoin: user.balanceCoin, tier: user.membershipTier };
}

async function getHistory(userId, { limit = 10, skip = 0, wallet = null, type = null } = {}) {
  const query = { userId };
  if (wallet) query.wallet = wallet;
  if (type) query.type = type;
  return Transaction.find(query).sort({ timestamp: -1 }).skip(skip).limit(limit);
}

async function countHistory(userId, { wallet = null, type = null } = {}) {
  const query = { userId };
  if (wallet) query.wallet = wallet;
  if (type) query.type = type;
  return Transaction.countDocuments(query);
}

module.exports = {
  creditKS,
  debitKS,
  creditCoin,
  debitCoin,
  calcCoinBonus,
  getCoinBonusRates,
  _invalidateRateCache,
  createPendingTopup,
  approveTopup,
  rejectTopup,
  getBalance,
  getHistory,
  countHistory,
  generateTxId,
  COIN_BONUS_RATE,
};
