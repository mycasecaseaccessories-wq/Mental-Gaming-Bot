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
 * Apply a balance delta exactly once: the idempotency guard is added to
 * the user document in the SAME single-document update as the $inc, so a
 * crash after the update (before any ledger/stamp write) is detected on
 * retry and the money never moves twice. Returns { user, applied }.
 */
async function applyGuardedUserDelta(userId, guardId, inc, set = {}) {
  const update = { $inc: inc, $addToSet: { appliedWalletTxIds: guardId } };
  if (Object.keys(set).length) update.$set = set;
  const user = await User.findOneAndUpdate(
    { _id: userId, appliedWalletTxIds: { $ne: guardId } },
    update,
    { new: true },
  );
  if (user) return { user, applied: true };
  const existing = await User.findById(userId);
  if (!existing) throw new Error('User not found');
  return { user: existing, applied: false };
}

/** Append a ledger entry if absent (deterministic txId = idempotency key). */
async function ensureLedgerEntry(entry) {
  const existing = await Transaction.findOne({ txId: entry.txId });
  if (existing) return existing;
  try {
    const docs = await Transaction.create([entry]);
    return Array.isArray(docs) ? docs[0] : docs;
  } catch (err) {
    if (err && err.code === 11000) return Transaction.findOne({ txId: entry.txId });
    throw err;
  }
}

/**
 * Finish crediting a claimed (Completed) top-up exactly once. Safe to call
 * from approveTopup, a manual re-approve after a crash, and the sweeper:
 * every money movement is guarded on the user document, bonus/coupon
 * amounts are persisted on the transaction before they are applied.
 */
async function completeTopupCredit(claimed, adminId) {
  const txId = claimed.txId;
  const userId = claimed.userId;
  const amountKS = claimed.amount;

  const { user: creditedUser, applied } = await applyGuardedUserDelta(
    userId, `topup-credit:${txId}`, { balanceKS: amountKS, totalDeposited: amountKS },
  );
  let user = creditedUser;
  const stamp = { creditAppliedAt: claimed.creditAppliedAt || new Date() };
  if (applied || !claimed.creditAppliedAt) {
    stamp.balanceBefore = user.balanceKS - amountKS;
    stamp.balanceAfter = user.balanceKS;
  }
  await Transaction.updateOne({ _id: claimed._id }, { $set: stamp });
  if (typeof user.recalcTier === 'function') {
    user.recalcTier();
    await user.save().catch(() => {});
  }

  // Coin bonus: persist the amount first so recovery grants the same
  // amount (tier may have changed since), then guarded-credit + ledger.
  let bonusCoins = claimed.bonusCoins;
  if (bonusCoins == null) {
    bonusCoins = await calcCoinBonus(amountKS, user.membershipTier);
    await Transaction.updateOne({ _id: claimed._id }, { $set: { bonusCoins } });
  }
  if (bonusCoins > 0) {
    const rates = await getCoinBonusRates();
    const res = await applyGuardedUserDelta(userId, `topup-bonus:${txId}`, { balanceCoin: bonusCoins });
    user = res.user;
    await ensureLedgerEntry({
      userId, type: 'Bonus', wallet: 'Coin', amount: bonusCoins,
      balanceBefore: user.balanceCoin - bonusCoins,
      balanceAfter: user.balanceCoin,
      txId: `${txId}_bonus`, status: 'Completed',
      note: `Top-up bonus — ${user.membershipTier} tier (${Math.round((rates[user.membershipTier] || 0.01) * 100 * 10) / 10}%)`,
    }).catch((e) => console.error('[WalletService] topup bonus ledger error:', e.message));
  }

  // Happy-hour bonus: amount persisted before applying, as above.
  let happyHourCoins = claimed.happyHourCoins;
  let happyHourPct = 0;
  if (happyHourCoins == null) {
    try {
      const { happyHourBonusMC } = require('./PromoPerksService');
      const hh = await happyHourBonusMC(amountKS);
      happyHourCoins = hh.bonus || 0;
      happyHourPct = hh.pct || 0;
    } catch (e) {
      console.error('[WalletService] happy hour bonus error:', e.message);
      happyHourCoins = 0;
    }
    await Transaction.updateOne({ _id: claimed._id }, { $set: { happyHourCoins } });
  }
  if (happyHourCoins > 0) {
    const res = await applyGuardedUserDelta(userId, `topup-happyhour:${txId}`, { balanceCoin: happyHourCoins });
    user = res.user;
    await ensureLedgerEntry({
      userId, type: 'Bonus', wallet: 'Coin', amount: happyHourCoins,
      balanceBefore: user.balanceCoin - happyHourCoins,
      balanceAfter: user.balanceCoin,
      txId: `${txId}_happyhour`, status: 'Completed',
      note: `Happy Hour bonus${happyHourPct ? ` (+${happyHourPct}%)` : ''}`,
    }).catch((e) => console.error('[WalletService] happy hour ledger error:', e.message));
  }

  // Optional coupon: reuse an already-generated one for this top-up
  // (description carries the txId) instead of minting a second on recovery.
  let topupCoupon = null;
  try {
    if (claimed.topupCouponCode) {
      const Promo = require('../models/Promo');
      topupCoupon = await Promo.findOne({ code: claimed.topupCouponCode });
    } else {
      const SystemStatus = require('../models/SystemStatus');
      const st = await SystemStatus.get();
      if (st.topupCouponEnabled && amountKS >= (st.topupCouponMinKS || 0) && st.topupCouponValue > 0) {
        const Promo = require('../models/Promo');
        const description = `Top-up reward — ${amountKS.toLocaleString()} KS (${txId})`;
        topupCoupon = await Promo.findOne({ description, restrictedToUserId: userId });
        if (!topupCoupon) {
          const { generateCoupon } = require('./PromoService');
          topupCoupon = await generateCoupon(adminId, {
            discountType: st.topupCouponType || 'Percentage',
            value: st.topupCouponValue,
            maxUses: 1,
            perUserLimit: 1,
            expiryDate: new Date(Date.now() + (st.topupCouponExpiryDays || 7) * 24 * 60 * 60 * 1000),
            scopeType: st.topupCouponScopeType || 'all',
            scopeCategories: st.topupCouponScopeCategories || [],
            scopeProducts: st.topupCouponScopeProducts || [],
            restrictedToUserId: userId,
            source: 'topup',
            description,
            prefix: 'TU',
          });
        }
        if (topupCoupon?.code) {
          await Transaction.updateOne({ _id: claimed._id }, { $set: { topupCouponCode: topupCoupon.code } });
        }
      }
    }
  } catch (e) {
    console.error('[WalletService] topup coupon grant error:', e.message);
  }

  await Transaction.updateOne(
    { _id: claimed._id },
    { $set: { completionAppliedAt: new Date() } },
  );
  const finalUser = await User.findById(userId);
  return {
    user: finalUser, amountKS, bonusCoins, happyHourCoins, happyHourPct,
    topupCoupon, txId, creditApplied: applied,
  };
}

/**
 * Approve a pending top-up exactly once: atomic Pending→Completed claim,
 * then KS credit + coin bonus with deterministic idempotency keys.
 * The pending record itself becomes the Completed ledger entry (single
 * entry per top-up; previously a `<txId>_approved` shadow entry plus a
 * second credit entry double-counted history).
 *
 * Crash window: if the process dies after the claim but before/within the
 * credit, the row stays Completed with approvalClaimedAt set and
 * completionAppliedAt missing. Re-approving (or the sweeper) then finishes
 * the credit exactly once instead of "already approved" with no credit.
 * Manual approval is unchanged: a screenshot never auto-credits.
 */
async function approveTopup(txId, adminId) {
  const claimed = await Transaction.findOneAndUpdate(
    { txId, type: 'Topup', status: 'Pending' },
    { $set: { status: 'Completed', processedBy: adminId, note: 'Approved by admin', approvalClaimedAt: new Date() } },
    { new: true },
  );
  if (!claimed) {
    const existing = await Transaction.findOne({
      $or: [{ txId }, { txId: `${txId}_approved` }],
      type: 'Topup',
    });
    if (existing && existing.status === 'Completed') {
      if (existing.approvalClaimedAt && !existing.completionAppliedAt) {
        // Claimed but not fully credited (crash window): recover.
        const recovered = await completeTopupCredit(existing, adminId);
        return { ...recovered, recovered: true };
      }
      throw new Error('This top-up was already approved');
    }
    if (existing && existing.status === 'Rejected') throw new Error('This top-up was already rejected');
    throw new Error('Pending top-up not found');
  }
  return completeTopupCredit(claimed, adminId);
}

/**
 * Sweeper: finish top-ups claimed (Completed) but not fully credited,
 * e.g. the bot crashed between claim and credit. Exactly-once via the
 * same guarded completion as approveTopup. Legacy Completed rows without
 * approvalClaimedAt are assumed credited and never touched.
 */
async function sweepIncompleteTopups({ olderThanMs = 2 * 60_000, limit = 50 } = {}) {
  const cutoff = new Date(Date.now() - olderThanMs);
  const stuck = await Transaction.find({
    type: 'Topup',
    status: 'Completed',
    approvalClaimedAt: { $ne: null, $lte: cutoff },
    $or: [{ creditAppliedAt: null }, { completionAppliedAt: null }],
  }).sort({ approvalClaimedAt: 1 }).limit(limit);
  const results = [];
  for (const tx of stuck) {
    try {
      const r = await completeTopupCredit(tx, tx.processedBy || 0);
      results.push({ txId: tx.txId, user: r.user, amountKS: r.amountKS, bonusCoins: r.bonusCoins, recovered: true });
    } catch (err) {
      console.error('[WalletService] topup sweep item failed:', tx.txId, err.message);
      results.push({ txId: tx.txId, error: err.message });
    }
  }
  return results;
}

/** Pure split for a wallet reversal: floor at 0, shortfall becomes debt. */
function computeWalletReversal({ balanceKS = 0, balanceCoin = 0, totalDeposited = 0 }, amountKS, bonusCoins) {
  const debitKS = Math.min(Math.max(balanceKS, 0), amountKS);
  const debitCoin = Math.min(Math.max(balanceCoin, 0), bonusCoins);
  return {
    debitKS,
    debtKS: amountKS - debitKS,
    debitCoin,
    debtCoin: bonusCoins - debitCoin,
    totalDepositedDebit: Math.min(Math.max(totalDeposited, 0), amountKS),
  };
}

/**
 * Reverse the wallet credit of a refunded/charged-back top-up: KS,
 * top-up coin bonus (+ happy-hour) and totalDeposited. Balances floor at
 * 0; any shortfall is recorded as debtKS/debtCoin on the user (never a
 * negative balance, never an auto-credit). Append-only ledger entries
 * with deterministic txIds; idempotent on webhook retry — the guard and
 * the debit/debt split are written atomically on the user document.
 * `amountKS` defaults to the full top-up; a smaller value reverses a
 * partial refund once (bonus reversed proportionally).
 */
async function reverseTopupWallet(sourceTxId, { amountKS: requestedAmount = null, reason = 'Payment refunded' } = {}) {
  const tx = await Transaction.findOne({
    $or: [{ txId: sourceTxId }, { txId: `${sourceTxId}_approved` }],
    type: 'Topup',
    status: 'Completed',
  });
  if (!tx) return null;
  const fullAmount = tx.amount;
  const amountKS = requestedAmount != null && requestedAmount > 0 && requestedAmount < fullAmount
    ? requestedAmount
    : fullAmount;
  const partial = amountKS !== fullAmount;

  // Bonus actually credited for this top-up (ledger is the record;
  // persisted fields are the fallback for rows credited before ledgers).
  let bonusCoins = 0;
  for (const suffix of ['_bonus', '_happyhour']) {
    const entry = await Transaction.findOne({ txId: `${sourceTxId}${suffix}` });
    if (entry && entry.amount > 0) bonusCoins += entry.amount;
  }
  if (!bonusCoins) bonusCoins = (tx.bonusCoins || 0) + (tx.happyHourCoins || 0);
  if (partial && fullAmount > 0) bonusCoins = Math.floor(bonusCoins * amountKS / fullAmount);

  const guardId = partial ? `topup-reversal:${sourceTxId}:${amountKS}` : `topup-reversal:${sourceTxId}`;
  const reversalTxId = partial ? `${sourceTxId}_chargeback_${amountKS}` : `${sourceTxId}_chargeback`;
  const bonusReversalTxId = `${reversalTxId}_bonus`;

  // Atomic conditional debit: only applies against the exact balances the
  // split was computed from; on a concurrent balance change, recompute.
  let split = null;
  let user = null;
  let applied = false;
  for (let attempt = 0; attempt < 5 && !split; attempt += 1) {
    const before = await User.findById(tx.userId);
    if (!before) throw new Error('User not found');
    if ((before.appliedWalletTxIds || []).includes(guardId)) {
      // Already reversed (retry after crash): recover the recorded split.
      const audit = before.walletReversalAudit;
      split = audit && audit.guardId === guardId
        ? audit
        : { debitKS: 0, debtKS: 0, debitCoin: 0, debtCoin: 0, totalDepositedDebit: 0 };
      user = before;
      break;
    }
    const candidate = computeWalletReversal(before, amountKS, bonusCoins);
    const updated = await User.findOneAndUpdate(
      {
        _id: tx.userId,
        balanceKS: before.balanceKS,
        balanceCoin: before.balanceCoin,
        totalDeposited: before.totalDeposited,
        appliedWalletTxIds: { $ne: guardId },
      },
      {
        $inc: {
          balanceKS: -candidate.debitKS,
          balanceCoin: -candidate.debitCoin,
          totalDeposited: -candidate.totalDepositedDebit,
          debtKS: candidate.debtKS,
          debtCoin: candidate.debtCoin,
        },
        $addToSet: { appliedWalletTxIds: guardId },
        $set: { walletReversalAudit: { guardId, sourceTxId, amountKS, bonusCoins, ...candidate } },
      },
      { new: true },
    );
    if (updated) {
      split = candidate;
      user = updated;
      applied = true;
    }
  }
  if (!split) throw new Error('Wallet reversal conflicted repeatedly; will retry');
  if (applied && typeof user.recalcTier === 'function') {
    user.recalcTier();
    await user.save().catch(() => {});
  }

  // Append-only ledger entries (ensured on every retry, so a crash after
  // the debit still leaves the ledger complete; never edited/deleted).
  const ksEntry = await ensureLedgerEntry({
    userId: tx.userId, type: 'Refund', wallet: 'KS', amount: -split.debitKS,
    balanceBefore: user.balanceKS + split.debitKS,
    balanceAfter: user.balanceKS,
    txId: reversalTxId, status: 'Completed',
    note: `Top-up reversal — ${reason} (${sourceTxId})${split.debtKS ? `; ${split.debtKS} KS unrecovered recorded as debt` : ''}`,
  });
  let coinEntry = null;
  if (bonusCoins > 0 || split.debtCoin > 0) {
    coinEntry = await ensureLedgerEntry({
      userId: tx.userId, type: 'Debit', wallet: 'Coin', amount: -split.debitCoin,
      balanceBefore: user.balanceCoin + split.debitCoin,
      balanceAfter: user.balanceCoin,
      txId: bonusReversalTxId, status: 'Completed',
      note: `Top-up bonus reversal — ${reason} (${sourceTxId})${split.debtCoin ? `; ${split.debtCoin} coins unrecovered recorded as debt` : ''}`,
    });
  }

  await Transaction.updateOne(
    { _id: tx._id },
    {
      $set: {
        walletReversalTxId: reversalTxId,
        walletReversedAt: tx.walletReversedAt || new Date(),
        reversalDebtKS: split.debtKS,
        reversalDebtCoin: split.debtCoin,
      },
    },
  );

  return {
    user, sourceTxId, amountKS, bonusCoins, partial, applied,
    reversalTxId, bonusReversalTxId: coinEntry ? bonusReversalTxId : null,
    ...split,
  };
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
  completeTopupCredit,
  sweepIncompleteTopups,
  reverseTopupWallet,
  computeWalletReversal,
  rejectTopup,
  getBalance,
  getHistory,
  countHistory,
  generateTxId,
  COIN_BONUS_RATE,
};
