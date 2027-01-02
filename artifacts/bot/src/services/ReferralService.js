/**
 * ReferralService — Commission-based 1-level referral system.
 *
 * Commission lifecycle:
 *   1. User A shares their referral link (deep link with ref code)
 *   2. User B clicks link → /start ref_CODE → registerReferral() called
 *      → FraudDetector runs; HIGH/MEDIUM flags freeze the referral
 *   3. Admin approves User B's top-up → processTopupCommission() called
 *      → If mode='first': pays once then status→Completed
 *      → If mode='every': pays on every approved top-up
 *   4. Commission = Math.floor(topupAmount × commissionRate / 100)
 *      awarded to referrer (KS / Coin / Both, per config)
 *   5. Referee gets welcome bonus on their FIRST top-up only
 *
 * All rates are read live from SystemStatus (hot-changeable by admin).
 */

const Referral          = require('../models/Referral');
const User              = require('../models/User');
const SystemStatus      = require('../models/SystemStatus');
const { creditKS, debitKS, creditCoin, debitCoin, debitCoinOrDebt } = require('./WalletService');
const { auditLog }      = require('./logger');
const { checkReferralFraud, checkTopupFraud } = require('./FraudDetector');

// ── Code generation ───────────────────────────────────────────────────────────

const CHARS = 'ABCDEFGHJKLMNPQRSTUVWXYZ23456789';

// Codes are stored uppercase; lookups normalize to uppercase so a deep link
// typed/shared in any case still resolves (see registerReferral).
function normalizeRefCode(refCode) {
  return String(refCode || '').trim().toUpperCase();
}

function buildCode(telegramId) {
  // 8-char random suffix (was 4): same <last-3-digits><suffix> format, far
  // fewer collisions/guesses. Existing shorter codes keep working — lookup
  // is by exact stored value, not by length.
  const suffix = Array.from({ length: 8 }, () => CHARS[Math.floor(Math.random() * CHARS.length)]).join('');
  const prefix = String(telegramId).slice(-3);
  return `${prefix}${suffix}`;
}

async function getOrCreateCode(telegramId) {
  const user = await User.findByTelegramId(telegramId);
  if (!user) throw new Error('User not found');
  if (user.referralCode) return user.referralCode;

  // Atomic claim: only set the code while it is still null/missing, so two
  // concurrent calls can never mint two different codes for one user — the
  // loser re-reads and returns the winner's code.
  for (let attempt = 0; attempt < 20; attempt++) {
    const code = buildCode(telegramId);
    try {
      if (typeof User.findOneAndUpdate !== 'function') {
        // Lightweight test doubles only; production uses the atomic branch.
        if (await User.findOne({ referralCode: code })) continue;
        user.referralCode = code;
        await user.save();
        return code;
      }
      const claimed = await User.findOneAndUpdate(
        { _id: user._id, $or: [{ referralCode: null }, { referralCode: { $exists: false } }] },
        { $set: { referralCode: code } },
        { new: true }
      );
      if (claimed) return claimed.referralCode || code;
      // No match: a concurrent call already set a code (or the user is gone).
      const fresh = await User.findById(user._id);
      if (fresh?.referralCode) return fresh.referralCode;
      if (!fresh) throw new Error('User not found');
      // Still codeless (e.g. legacy empty value raced us) — retry the claim.
    } catch (err) {
      if (err?.code !== 11000) throw err;
      // Code collided with another user's code, or a concurrent claim won.
      const fresh = await User.findById(user._id).catch(() => null);
      if (fresh?.referralCode) return fresh.referralCode;
      // Otherwise mint a fresh code and retry.
    }
  }
  throw new Error('Could not generate unique referral code');
}

function getReferralLink(code, tag = null) {
  const safeTag = tag == null ? '' : String(tag).trim().toLowerCase().replace(/[^a-z0-9-]/g, '').slice(0, 32);
  return `https://t.me/mentalgamingstorebot?start=ref_${code}${safeTag ? `_${safeTag}` : ''}`;
}

// ── Referral tier helpers ─────────────────────────────────────────────────────

const DEFAULT_TIERS = [
  { minRefs: 1,  rate: 2, label: 'Bronze', emoji: '🥉' },
  { minRefs: 6,  rate: 3, label: 'Silver', emoji: '🥈' },
  { minRefs: 16, rate: 5, label: 'Gold',   emoji: '🥇' },
];

/**
 * Resolves the current and next commission tier for a referrer.
 * @param {number} completedCount  — number of Active+Completed referrals
 * @param {Array}  tiers           — from SystemStatus.referralTiers (may be empty)
 */
function resolveTierInfo(completedCount, tiers) {
  const pool   = (tiers && tiers.length) ? tiers : DEFAULT_TIERS;
  const sorted = [...pool].sort((a, b) => b.minRefs - a.minRefs); // desc → find highest match first

  let currentTier = null;
  for (const t of sorted) {
    if (completedCount >= t.minRefs) { currentTier = t; break; }
  }

  // Next tier = first tier above currentTier (ascending)
  const ascending   = [...pool].sort((a, b) => a.minRefs - b.minRefs);
  const currentIdx  = currentTier ? ascending.findIndex((t) => t.minRefs === currentTier.minRefs) : -1;
  const nextTier    = currentIdx >= 0
    ? ascending[currentIdx + 1] || null
    : ascending[0] || null;            // no current tier yet → show first as "next"

  return { currentTier, nextTier };
}

// ── Masked username helper ────────────────────────────────────────────────────

function maskName(username, firstName) {
  const name = username || firstName || 'User';
  if (name.length <= 2) return name + '***';
  return name.slice(0, 2) + '*'.repeat(Math.min(3, name.length - 2));
}

// ── Register referral (called from /start deep link) ─────────────────────────

async function registerReferral(newUserId, refCode, telegram = null) {
  const code = normalizeRefCode(refCode);
  if (!code) return null;

  const referee = await User.findById(newUserId);
  if (!referee) return null;

  // Newness gate: only a user who has never deposited can be referred.
  // Without this, an existing customer could retroactively attach a
  // "referrer" (e.g. their own alt) and farm commission + welcome bonus
  // on top-ups they were going to make anyway.
  if ((referee.totalDeposited || 0) !== 0) return null;
  if (referee.isBlocked) return null;

  // Already referred?
  const existing = await Referral.findOne({ refereeId: newUserId });
  if (existing) return null;

  // Find referrer by code (case-insensitive: codes are stored uppercase)
  const referrer = await User.findOne({ referralCode: code });
  if (!referrer) return null;

  // No self-referral, and a blocked account cannot earn referral rewards.
  if (referrer._id.toString() === newUserId.toString()) return null;
  if (referrer.isBlocked) return null;

  // Read live commission config
  const status = await SystemStatus.get();
  if (!status.referralEnabled) return null;

  let referral;
  try {
    referral = await Referral.create({
      referrerId:     referrer._id,
      refereeId:      newUserId,
      referralCode:   code,
      status:         'Pending',
      commissionMode: status.referralCommissionMode || 'first',
      commissionRate: status.referralCommissionRate || 2,
    });
  } catch (err) {
    // refereeId is unique: a concurrent /start won the race. Not an error.
    if (err?.code === 11000) return null;
    throw err;
  }

  // ── Run fraud detection (fail-closed) ─────────────────────────────────────
  // If the fraud check itself throws we must NOT leave a payable Pending
  // referral behind: freeze it for admin review and deny silently.
  let fraud;
  try {
    fraud = await checkReferralFraud({
      newUserId,
      referrerId: referrer._id,
      refCode: code,
      telegram,
      referral,
    });
  } catch (err) {
    console.error('[Referral] Fraud check failed — freezing referral:', err.message);
    referral.status           = 'Frozen';
    referral.isFraudSuspected = true;
    referral.fraudReason      = 'fraud_check_error';
    try {
      await referral.save();
    } catch (_) {
      // Last resort: conditional update so it still cannot be paid out
      // (processTopupCommission requires Pending/Active + not fraud).
      if (typeof Referral.updateOne === 'function') {
        await Referral.updateOne(
          { _id: referral._id },
          { $set: { status: 'Frozen', isFraudSuspected: true, fraudReason: 'fraud_check_error' } }
        ).catch((e) => console.error('[Referral] Freeze after fraud-check error failed:', e.message));
      }
    }
    await auditLog(referee.telegramId, 'REFERRAL_FRAUD_FROZEN', referral._id.toString(), 'System', {
      referrerId: referrer.telegramId,
      flags: ['fraud_check_error'],
    }).catch(() => {});
    return null;
  }

  const { shouldBlock, flags } = fraud || {};
  if (shouldBlock) {
    referral.status           = 'Frozen';
    referral.isFraudSuspected = true;
    referral.fraudReason      = (flags || []).map((f) => f.type).join(', ');
    await referral.save();

    await auditLog(referee.telegramId, 'REFERRAL_FRAUD_FROZEN', referral._id.toString(), 'System', {
      referrerId: referrer.telegramId,
      flags: (flags || []).map((f) => f.type),
    });

    return null; // silently deny — no bonus notice to suspicious user
  }

  // Keep campaign-specific pending participant state separate from ordinary referrals.
  try {
    const { registerPendingReferralForCampaigns } = require('./RefCampaignService');
    await registerPendingReferralForCampaigns(referrer, referee);
  } catch (err) {
    console.error('[Referral] Campaign participant registration failed:', err.message);
  }

  await auditLog(referee.telegramId, 'REFERRAL_REGISTERED', referral._id.toString(), 'System', {
    referrerId: referrer.telegramId,
    code,
  });

  return { referral, referrer };
}

// ── Process top-up commission (replaces processFirstTopup) ────────────────────
//
// Called by topup.js after admin approves a top-up.
// Works for both 'first' and 'every' modes.

async function processTopupCommission(userId, topupAmount, telegram, topupTxId = null) {
  // Find active or pending referral where this user is the referee
  const referral = await Referral.findOne({
    refereeId: userId,
    status:    { $in: ['Pending', 'Active'] },
    isFraudSuspected: false,
  });
  if (!referral) return null;

  // A top-up event can be retried by an admin action or webhook. Referrals must
  // receive at most one commission entry for the same approved source tx.
  if (topupTxId && (referral.commissionHistory || []).some((entry) => entry.txId === topupTxId)) {
    return null;
  }

  const referee  = await User.findById(userId);
  const referrer = await User.findById(referral.referrerId);
  if (!referee || !referrer) return null;

  const status = await SystemStatus.get();
  if (!status.referralEnabled) return null;

  // Minimum top-up threshold
  if (topupAmount < (status.referralMinTopup || 1000)) return null;

  // In 'first' mode: check if we've already paid a commission
  if (referral.commissionMode === 'first' && referral.bonusPaid) return null;

  // Rapid topup fraud check (LOW severity — logged but doesn't block)
  await checkTopupFraud(referral, telegram);

  // ── Tier-based dynamic commission rate ───────────────────────────────────
  const completedBefore = await Referral.countDocuments({
    referrerId: referrer._id,
    status:    { $in: ['Completed', 'Active'] },
    _id:       { $ne: referral._id },
  });
  const thisIsRefN          = completedBefore + 1;
  const { currentTier }     = resolveTierInfo(thisIsRefN, status.referralTiers);
  const { currentTier: prevTier } = resolveTierInfo(completedBefore, status.referralTiers);
  const tierLevelUp         = currentTier && (!prevTier || currentTier.minRefs !== prevTier.minRefs);

  const rate           = currentTier ? currentTier.rate : (referral.commissionRate || status.referralCommissionRate || 2);
  const commissionKS   = Math.floor(topupAmount * rate / 100);
  // Policy: all rewards are paid in Mental Coins only.
  const commissionType = 'Coin';

  let budgetReserved = false;
  if (status.referralBudgetEnabled && commissionKS > 0) {
    if (typeof SystemStatus.reserveReferralBudget !== 'function') {
      throw new Error('Referral reward budget reservation is unavailable');
    }
    const reservation = await SystemStatus.reserveReferralBudget(commissionKS);
    if (!reservation.allowed) {
      await auditLog('System', 'REFERRAL_BUDGET_BLOCKED', String(referral._id), 'Referral', { commissionKS });
      return null;
    }
    budgetReserved = reservation.reserved;
  }

  // ── Claim-first ───────────────────────────────────────────────────────────
  // Atomically claim this commission event on the referral BEFORE any money
  // moves. Only the claim winner credits commission/welcome; a concurrent
  // duplicate approval loses the claim, releases its budget reservation and
  // returns null without paying. Wallet txIds stay deterministic, so a
  // retry after a partial credit failure cannot double-pay.
  //
  // Callers should always pass the source top-up txId. When they don't
  // (legacy callers), mint one for the claim/history so the event is still
  // uniquely recorded — note this cannot deduplicate a retry of the SAME
  // legacy call in 'every' mode, since each retry mints a fresh id
  // ('first' mode is still protected by the bonusPaid claim predicate).
  const effectiveTxId = topupTxId || `legacy-${Date.now()}-${require('crypto').randomUUID()}`;
  const commissionTxId = `referral:commission:${effectiveTxId}`;

  const isFirstTopup = !referral.bonusPaid;
  // Policy: all rewards paid in Mental Coins only — fold any KS welcome
  // bonus into MC (50 + 200 = 250 MC by default).
  const welcomeCoins = isFirstTopup
    ? (status.referralWelcomeBonusCoins || 50) + (status.referralWelcomeBonusKS || 200)
    : 0;

  const historyEntry = {
    topupAmount,
    commissionRate: rate,
    commissionKS,
    commissionCoins: commissionType === 'Coin' ? commissionKS : 0,
    paidAt: new Date(),
    txId: effectiveTxId,
  };
  const incKS    = commissionType === 'Coin' ? 0 : commissionKS;
  const incCoins = commissionType === 'Coin' ? commissionKS : 0;
  const prevState = {
    bonusPaid: !!referral.bonusPaid,
    status: referral.status,
    completedAt: referral.completedAt || null,
    topupAmount: referral.topupAmount || null,
    refereeBonusCoins: referral.refereeBonus?.coins || 0,
  };

  const releaseBudget = async () => {
    if (budgetReserved && typeof SystemStatus.releaseReferralBudget === 'function') {
      budgetReserved = false;
      await SystemStatus.releaseReferralBudget(commissionKS).catch(() => {});
    }
  };

  const claimFilter = {
    _id: referral._id,
    status: { $in: ['Pending', 'Active'] },
    isFraudSuspected: false,
    'commissionHistory.txId': { $ne: effectiveTxId },
    ...(referral.commissionMode === 'first' ? { bonusPaid: false } : {}),
  };
  const claimOps = {
    $inc: { totalCommissionKS: incKS, totalCommissionCoins: incCoins },
    $set: {
      bonusPaid: true,
      completedAt: referral.completedAt || new Date(),
      topupAmount: referral.topupAmount || topupAmount,
      status: referral.commissionMode === 'first' ? 'Completed' : 'Active',
      // Record the welcome amount actually owed so a later reversal can
      // debit exactly that, even if admin config changes meanwhile.
      ...(isFirstTopup ? { 'refereeBonus.coins': welcomeCoins } : {}),
    },
    $push: { commissionHistory: historyEntry },
  };

  let updatedReferral;
  try {
    if (typeof Referral.findOneAndUpdate === 'function') {
      updatedReferral = await Referral.findOneAndUpdate(claimFilter, claimOps, { new: true });
    } else {
      // Lightweight test doubles may expose only document.save(); production
      // uses the atomic findOneAndUpdate branch above.
      referral.totalCommissionKS = (referral.totalCommissionKS || 0) + incKS;
      referral.totalCommissionCoins = (referral.totalCommissionCoins || 0) + incCoins;
      Object.assign(referral, claimOps.$set);
      if (isFirstTopup) referral.refereeBonus = { ...(referral.refereeBonus || {}), coins: welcomeCoins };
      referral.commissionHistory = [...(referral.commissionHistory || []), historyEntry];
      await referral.save();
      updatedReferral = referral;
    }
  } catch (err) {
    await releaseBudget();
    throw err;
  }
  if (!updatedReferral) {
    // Race loser / already claimed: no credits, and don't leak the budget.
    await releaseBudget();
    return null;
  }

  // Undo the claim if a credit fails, so the event can be retried cleanly.
  // Any credit that already landed keeps its deterministic txId, so the
  // retry's re-credit is an idempotent no-op in WalletService.
  const rollbackClaim = async () => {
    try {
      if (typeof Referral.findOneAndUpdate !== 'function') {
        referral.commissionHistory = (referral.commissionHistory || []).filter((e) => e.txId !== effectiveTxId);
        referral.totalCommissionKS = (referral.totalCommissionKS || 0) - incKS;
        referral.totalCommissionCoins = (referral.totalCommissionCoins || 0) - incCoins;
        referral.bonusPaid = prevState.bonusPaid;
        referral.status = prevState.status;
        referral.completedAt = prevState.completedAt;
        referral.topupAmount = prevState.topupAmount;
        referral.refereeBonus = { ...(referral.refereeBonus || {}), coins: prevState.refereeBonusCoins };
        await referral.save();
        return;
      }
      const afterPull = await Referral.findOneAndUpdate(
        { _id: referral._id, 'commissionHistory.txId': effectiveTxId },
        {
          $pull: { commissionHistory: { txId: effectiveTxId } },
          $inc: { totalCommissionKS: -incKS, totalCommissionCoins: -incCoins },
        },
        { new: true }
      );
      if (!afterPull) return;
      // Restore pre-claim flags only if no other commission event remains;
      // a concurrent 'every'-mode claim must not be clobbered back to
      // Pending/unpaid.
      const remaining = (afterPull.commissionHistory || []).length;
      const restore = remaining === 0
        ? {
            bonusPaid: prevState.bonusPaid,
            status: prevState.status,
            completedAt: prevState.completedAt,
            topupAmount: prevState.topupAmount,
            'refereeBonus.coins': prevState.refereeBonusCoins,
          }
        : {
            bonusPaid: true,
            status: referral.commissionMode === 'first' ? 'Completed' : 'Active',
          };
      if (typeof Referral.updateOne === 'function') {
        await Referral.updateOne({ _id: referral._id }, { $set: restore });
      } else {
        await Referral.findOneAndUpdate({ _id: referral._id }, { $set: restore }, { new: true });
      }
    } catch (e) {
      console.error('[ReferralService] Claim rollback failed:', e.message);
    }
  };

  // ── Award referrer commission + referee welcome (claim winner only) ──────
  try {
    if (commissionKS > 0) {
      if (commissionType === 'KS' || commissionType === 'Both') {
        await creditKS(referrer._id, commissionKS, {
          type: 'Bonus',
          txId: commissionTxId ? `${commissionTxId}:ks` : null,
          note: `Referral commission ${rate}% of ${topupAmount.toLocaleString()} KS — @${referee.username || referee.telegramId}`,
        });
      }
      if (commissionType === 'Coin' || commissionType === 'Both') {
        await creditCoin(referrer._id, commissionKS, {
          type: 'Bonus',
          txId: commissionTxId,
          note: `Referral coin commission — source ${effectiveTxId}`,
        });
      }
    }

    // Welcome bonus for referee (first top-up only; 250 MC folded, above)
    if (isFirstTopup && welcomeCoins > 0) {
      await creditCoin(referee._id, welcomeCoins, {
        type: 'Bonus',
        txId: `referral:welcome:${referral._id}`,
        note: 'Welcome bonus — joined via referral',
      });
    }
  } catch (err) {
    // Commission and/or welcome credit failed: undo the claim and release
    // the budget reservation so a retry re-claims cleanly. A credit that
    // already landed keeps its deterministic txId, so re-crediting on
    // retry is an idempotent no-op — never a double payment, and the
    // budget is not leaked by a welcome failure.
    await rollbackClaim();
    await releaseBudget();
    throw err;
  }

  // ── Referral campaign hook (first completion only) ────────────────────────
  // Durable marker first: if the process dies before/during the hook, the
  // CronService sweeper re-runs it (onReferralCompleted is idempotent via
  // the pending->qualified participant transition). The Mini App API sets
  // the same marker instead of running the hook itself (parity).
  if (updatedReferral.commissionHistory.length === 1) {
    const Transaction = require('../models/Transaction');
    // Skip the marker when Mongo is not connected (test doubles / DB down):
    // a buffered write would stall the hook for the full buffer timeout.
    const canStamp = !Transaction.db || Transaction.db.readyState === 1;
    if (canStamp) {
      await Transaction.updateOne(
        { txId: effectiveTxId, type: 'Topup' },
        { $set: { refCampaignHookPendingAt: new Date() } },
      ).catch((err) => console.warn('[ReferralService] campaign marker failed:', err.message));
    }
    try {
      const { onReferralCompleted } = require('./RefCampaignService');
      await onReferralCompleted(referrer, telegram, referee, topupAmount);
      if (canStamp) {
        await Transaction.updateOne(
          { txId: effectiveTxId, type: 'Topup' },
          { $set: { refCampaignHookDoneAt: new Date() } },
        ).catch(() => {});
      }
    } catch (err) {
      console.error('[ReferralService] ⚠️ Campaign hook failed:', err.message);
    }
  }

  // Money and claim are already settled — an audit failure must not make
  // the caller retry (the retry would correctly no-op, but look failed).
  await auditLog(referee.telegramId, 'REFERRAL_COMMISSION_PAID', referral._id.toString(), 'System', {
    referrerId: referrer.telegramId,
    topupAmount,
    commissionKS,
    rate,
  }).catch((err) => console.warn('[ReferralService] audit failed:', err.message));

  // ── Notify referrer (with tier badge) ────────────────────────────────────
  if (telegram) {
    const refereeTag   = referee.username ? `@${referee.username}` : `your friend`;
    const tierBadge    = currentTier
      ? `${currentTier.emoji} *${currentTier.label} Referrer* (${rate}%)`
      : `${rate}% commission`;
    const levelUpLine  = tierLevelUp
      ? `\n🆙 *You've reached ${currentTier.emoji} ${currentTier.label} tier!*\n`
      : '';
    const milestoneLine = [1, 5, 10, 25, 50, 100].includes(thisIsRefN)
      ? `\n🎯 *Milestone reached:* ${thisIsRefN} completed referrals!\n`
      : '';
    const { nextTier } = resolveTierInfo(thisIsRefN, status.referralTiers);
    const nextLine     = nextTier && !tierLevelUp
      ? `\n_${nextTier.minRefs - thisIsRefN} more referral${nextTier.minRefs - thisIsRefN !== 1 ? 's' : ''} to reach ${nextTier.emoji} ${nextTier.label} (${nextTier.rate}%)_`
      : '';
    try {
      await telegram.sendMessage(
        referrer.telegramId,
        `🎉 *Referral Commission Earned!*\n\n` +
        `${refereeTag} just topped up!\n` +
        `🏅 ${tierBadge}${levelUpLine}${milestoneLine}\n` +
        `💰 Commission (${rate}%): *+${commissionKS.toLocaleString()} ${commissionType === 'Coin' ? 'MC' : 'KS'}*\n` +
        nextLine + `\n` +
        (referral.commissionMode === 'every'
          ? `_You keep earning every time they top up. /referral_`
          : `_Share your link to earn more! /referral_`),
        { parse_mode: 'Markdown' }
      );
    } catch (err) { console.warn('[ReferralService] ignored error:', err.message); }

    // Welcome message for referee on first top-up
    if (isFirstTopup && welcomeCoins > 0) {
      const referrerTag = referrer.username ? `@${referrer.username}` : 'a friend';
      try {
        await telegram.sendMessage(
          referee.telegramId,
          `🎁 *Welcome Bonus Unlocked!*\n\n` +
          `You were referred by ${referrerTag}.\n\n` +
          `🪙 *+${welcomeCoins} Mental Coins* added!\n\n` +
          `_Enjoy shopping at Mental Gaming Store! 🎮_`,
          { parse_mode: 'Markdown' }
        );
      } catch (err) { console.warn('[ReferralService] ignored error:', err.message); }
    }
  }

  return { referral: updatedReferral, commissionKS, rate, isFirstTopup };
}

// ── Reverse a commission when the source top-up is refunded/charged back ────────
async function reverseTopupCommission(topupTxId, actorId = 'System', reason = 'Source top-up refunded') {
  if (!topupTxId) throw new Error('Top-up transaction ID is required');

  const referral = await Referral.findOne({ 'commissionHistory.txId': topupTxId });
  if (!referral) return null;
  const history = referral.commissionHistory || [];
  const entryIndex = history.findIndex((item) => item.txId === topupTxId);
  const entry = history[entryIndex];
  if (!entry || entry.reversed) return null;

  const commissionCoins = Math.abs(entry.commissionCoins || 0);
  // The referee welcome bonus (250 MC folded) was paid alongside the FIRST
  // commission event, so reversing that entry must reverse it too. Prefer
  // the amount recorded at claim time (refereeBonus.coins); legacy referrals
  // predate that recording, so fall back to the configured 50+200.
  const isFirstEntry = entryIndex === 0;
  let welcomeCoins = 0;
  if (isFirstEntry) {
    welcomeCoins = referral.refereeBonus?.coins > 0 ? referral.refereeBonus.coins : 0;
    if (!welcomeCoins) {
      try {
        const status = await SystemStatus.get();
        welcomeCoins = (status.referralWelcomeBonusCoins || 50) + (status.referralWelcomeBonusKS || 200);
      } catch (_) {
        welcomeCoins = 250;
      }
    }
  }

  const reversalTxId = `referral:reversal:${topupTxId}`;
  const welcomeReversalTxId = `referral:welcome-reversal:${referral._id}`;

  // Claim the reversal first (reversed flag) so concurrent refund webhooks
  // cannot both debit / both release budget. Debits below use deterministic
  // txIds, so they are idempotent even if this claim is rolled back.
  const claimed = await Referral.findOneAndUpdate(
    {
      _id: referral._id,
      commissionHistory: { $elemMatch: { txId: topupTxId, reversed: { $ne: true } } },
    },
    {
      $set: {
        'commissionHistory.$.reversed': true,
        'commissionHistory.$.reversedAt': new Date(),
        'commissionHistory.$.reversalTxId': reversalTxId,
      },
    },
    { new: true }
  );
  if (!claimed) return null;

  const unclaim = async () => {
    await Referral.findOneAndUpdate(
      {
        _id: referral._id,
        commissionHistory: { $elemMatch: { txId: topupTxId, reversed: true } },
      },
      {
        $set: {
          'commissionHistory.$.reversed': false,
          'commissionHistory.$.reversedAt': null,
          'commissionHistory.$.reversalTxId': null,
        },
      },
      { new: true }
    ).catch((e) => console.error('[ReferralService] Reversal unclaim failed:', e.message));
  };

  // Debit commission (referrer) and welcome (referee) independently. If a
  // balance was already spent, the available part is collected and the
  // shortfall recorded as debtCoin on the user + reversalDebtCoins on the
  // history entry; the entry stays reversed so retries never re-debit.
  let commissionDebtCoins = 0;
  let welcomeDebtCoins = 0;
  // Collect whatever balance is available; only the shortfall becomes
  // debtCoin on the user (previously: insufficient balance = full amount
  // as audit-log-only debt, spendable balance left untouched).
  const debitOrDebt = async (userId, amount, txId, note) => {
    if (!(amount > 0)) return 0;
    if (typeof debitCoinOrDebt !== 'function') {
      // Lightweight test doubles only; production WalletService exports it.
      try {
        await debitCoin(userId, amount, { type: 'Debit', txId, note });
        return 0;
      } catch (err) {
        if (/insufficient/i.test(err.message || '')) return amount;
        throw err;
      }
    }
    const r = await debitCoinOrDebt(userId, amount, { type: 'Debit', txId, note });
    return r.debtCoins;
  };

  try {
    commissionDebtCoins = await debitOrDebt(
      referral.referrerId, commissionCoins, reversalTxId,
      `Referral commission reversal — ${reason}`
    );
    welcomeDebtCoins = await debitOrDebt(
      referral.refereeId, welcomeCoins, welcomeReversalTxId,
      `Referral welcome bonus reversal — ${reason}`
    );
  } catch (err) {
    // Non-balance failure (e.g. DB down): unclaim so the refund can be
    // retried; any debit that landed is txId-idempotent on retry.
    await unclaim();
    throw err;
  }

  const debtCoins = commissionDebtCoins + welcomeDebtCoins;
  const recoveredCommissionCoins = commissionCoins - commissionDebtCoins;
  if (debtCoins > 0 && typeof Referral.updateOne === 'function') {
    await Referral.updateOne(
      { _id: referral._id, 'commissionHistory.txId': topupTxId },
      { $set: { 'commissionHistory.$.reversalDebtCoins': debtCoins } },
    ).catch((e) => console.error('[ReferralService] reversal debt stamp failed:', e.message));
  }

  // Totals reflect money actually recovered; an unrecovered (debt) portion
  // is still in the referrer's hands, so it stays counted.
  const updated = claimed;
  if (recoveredCommissionCoins > 0 && typeof Referral.updateOne === 'function') {
    await Referral.updateOne(
      { _id: referral._id },
      { $inc: { totalCommissionCoins: -recoveredCommissionCoins } }
    ).catch((e) => console.error('[ReferralService] Reversal totals update failed:', e.message));
  }

  // Release the reward-budget reservation only for commission actually
  // recovered (the welcome bonus was never budget-reserved).
  // releaseReferralBudget itself no-ops outside the current day/month
  // window, so reversing an old top-up cannot inflate today's budget.
  if (recoveredCommissionCoins > 0 && typeof SystemStatus.releaseReferralBudget === 'function') {
    await SystemStatus.releaseReferralBudget(recoveredCommissionCoins).catch(() => {});
  }

  await auditLog(actorId, 'REFERRAL_COMMISSION_REVERSED', referral._id.toString(), 'Referral', {
    topupTxId,
    reversalTxId,
    amountCoins: commissionCoins,
    welcomeCoins,
    welcomeReversalTxId: isFirstEntry ? welcomeReversalTxId : null,
    debtCoins,
    reason,
  }).catch(() => {});
  if (debtCoins > 0) {
    await auditLog(actorId, 'REFERRAL_REVERSAL_DEBT', referral._id.toString(), 'Referral', {
      topupTxId,
      reversalTxId,
      commissionDebtCoins,
      welcomeDebtCoins,
      debtCoins,
      reason,
    }).catch(() => {});
  }
  return {
    referral: updated,
    entry,
    reversalTxId,
    welcomeReversalTxId: isFirstEntry ? welcomeReversalTxId : null,
    welcomeCoins,
    debtCoins,
    commissionDebtCoins,
    welcomeDebtCoins,
  };
}

// ── Legacy alias kept so old callers don't break during transition ─────────────
const processFirstTopup = processTopupCommission;

// ── Get referral stats for a user ─────────────────────────────────────────────

async function getStats(telegramId) {
  const user = await User.findByTelegramId(telegramId);
  if (!user) throw new Error('User not found');

  const code = user.referralCode || await getOrCreateCode(telegramId);
  const status = await SystemStatus.get();

  const [total, completed, pending, active, frozen] = await Promise.all([
    Referral.countDocuments({ referrerId: user._id }),
    Referral.countDocuments({ referrerId: user._id, status: 'Completed' }),
    Referral.countDocuments({ referrerId: user._id, status: 'Pending' }),
    Referral.countDocuments({ referrerId: user._id, status: 'Active' }),
    Referral.countDocuments({ referrerId: user._id, isFraudSuspected: true }),
  ]);
  const completedCount = completed + active;

  // Sum total commissions earned
  const agg = await Referral.aggregate([
    { $match: { referrerId: user._id, bonusPaid: true } },
    { $group: { _id: null, totalKS: { $sum: '$totalCommissionKS' }, totalCoins: { $sum: '$totalCommissionCoins' } } },
  ]);
  const earned = agg[0] || { totalKS: 0, totalCoins: 0 };

  // Recent referrals (masked)
  const recentReferrals = await Referral
    .find({ referrerId: user._id })
    .populate('refereeId', 'username first_name telegramId')
    .sort({ createdAt: -1 })
    .limit(8);

  const { currentTier, nextTier } = resolveTierInfo(completedCount, status.referralTiers);
  const milestones = [1, 5, 10, 25, 50, 100];
  const nextMilestone = milestones.find((value) => value > completedCount) || null;

  return {
    code,
    link:        getReferralLink(code),
    shareLinks: {
      telegram: getReferralLink(code, 'telegram'),
      facebook: getReferralLink(code, 'facebook'),
      tiktok: getReferralLink(code, 'tiktok'),
    },
    total,
    completed,
    pending,
    active,
    frozen,
    completedCount,
    nextMilestone,
    tier:            currentTier,
    nextTier,
    totalKSEarned:    earned.totalKS,
    totalCoinsEarned: earned.totalCoins,
    commissionRate:   currentTier ? currentTier.rate : (status.referralCommissionRate || 2),
    commissionMode:   status.referralCommissionMode || 'first',
    commissionType:   'Coin', // Policy: all rewards paid in Mental Coins only.
    referralEnabled:  status.referralEnabled,
    welcomeBonus: {
      ks:    0, // Policy: welcome bonus paid in Mental Coins only.
      coins: (status.referralWelcomeBonusCoins || 50) + (status.referralWelcomeBonusKS || 200),
    },
    recentReferrals:     recentReferrals.map((r) => ({
      id:         r._id.toString(),
      status:     r.status,
      earned:     (r.totalCommissionCoins || 0) + (r.totalCommissionKS || 0),
      isFraud:    r.isFraudSuspected,
      maskedName: r.refereeId
        ? maskName(r.refereeId.username, r.refereeId.first_name)
        : 'Unknown',
      createdAt:  r.createdAt,
    })),
  };
}

// ── Get leaderboard (top referrers) ──────────────────────────────────────────

async function getLeaderboard(limit = 10) {
  return Referral.aggregate([
    { $match: { status: { $in: ['Completed', 'Active'] } } },
    {
      $group: {
        _id:        '$referrerId',
        count:      { $sum: 1 },
        totalKS:    { $sum: '$totalCommissionKS' },
        totalCoins: { $sum: '$totalCommissionCoins' },
      },
    },
    { $sort: { count: -1, totalCoins: -1, totalKS: -1 } },
    { $limit: limit },
    { $lookup: { from: 'users', localField: '_id', foreignField: '_id', as: 'user' } },
    { $unwind: '$user' },
    {
      $project: {
        count: 1,
        totalKS: 1,
        totalCoins: 1,
        'user.username':      1,
        'user.telegramId':    1,
        'user.membershipTier': 1,
      },
    },
  ]);
}

// ── Admin: manual commission adjustment ───────────────────────────────────────

/**
 * Manually credit or debit referral commission for a user.
 * @param {number}  adminTid   — admin telegram ID
 * @param {number}  userTid    — target user telegram ID
 * @param {number}  amount     — positive = credit, negative = debit (KS)
 * @param {string}  note       — reason
 */
async function adminAdjustCommission(adminTid, userTid, amount, note = '') {
  const user = await User.findByTelegramId(userTid);
  if (!user) throw new Error('User not found');

  if (!Number.isInteger(amount) || amount === 0) throw new Error('Amount must be a non-zero integer');
  if (amount > 0) {
    await creditKS(user._id, amount, { type: 'AdminCredit', note: note || 'Manual referral adjustment' });
  } else {
    // Atomic conditional debit: ledger and balance can never diverge, and
    // an over-debit is rejected instead of silently clamped.
    await debitKS(user._id, -amount, { type: 'AdminDebit', note: note || 'Manual referral debit' });
  }

  await auditLog(adminTid, 'REFERRAL_MANUAL_ADJUST', userTid.toString(), 'System', { amount, note });
}

module.exports = {
  getOrCreateCode,
  normalizeRefCode,
  getReferralLink,
  registerReferral,
  processTopupCommission,
  reverseTopupCommission,
  processFirstTopup,    // legacy alias
  getStats,
  getLeaderboard,
  adminAdjustCommission,
  maskName,
  resolveTierInfo,
  DEFAULT_TIERS,
};
