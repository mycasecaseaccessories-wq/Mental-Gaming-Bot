/**
 * GameService — Spin Wheel & Gacha
 *
 * Prize pool with weighted random selection.
 * Cooldown: 1 spin per 24 hours OR spend Mental Coins for extra spins.
 *
 * Prize tiers:
 *   "Thank You"    weight 55  (no reward)
 *   "50 MC"        weight 25
 *   "200 MC"       weight 10
 *   "500 MC"        weight 5
 *   "1000 KS"       weight 3
 *   "5000 KS"       weight 1
 *   "Free Spin"    weight 1
 */

const crypto = require('crypto');
const User = require('../models/User');
const GameConfig = require('../models/GameConfig');
const { creditCoin, debitCoin } = require('./WalletService');
// Shared Asia/Yangon (UTC+6:30) calendar-date helper — ISO-date based, so it
// does not depend on the host process timezone.
const { getMSTDate } = require('./CheckInService');

// Paid spin 150 MC (user decision 2027-01-02; prize EV ~137.5 MC, weights unchanged).
const SPIN_COST_COINS = 150;
const DAILY_FREE_SPIN = true;

const PRIZE_POOL = [
  { id: 'thanks',      label: '🎉 Thank You!',     type: 'none',  value: 0,     weight: 55 },
  { id: 'coins_50',    label: '🪙 50 Mental Coins', type: 'coin',  value: 50,    weight: 25 },
  { id: 'coins_200',   label: '🪙 200 Coins',       type: 'coin',  value: 200,   weight: 10 },
  { id: 'coins_500',   label: '🪙 500 Coins',       type: 'coin',  value: 500,   weight: 5  },
  { id: 'ks_1000',     label: '🪙 1,000 Coins',     type: 'coin', value: 1000,  weight: 3  },
  { id: 'ks_5000',     label: '🪙 5,000 Coins',     type: 'coin', value: 5000,  weight: 1  },
  { id: 'free_spin',   label: '🎰 Free Spin!',      type: 'spin',  value: 1,     weight: 1  },
];

// Map GameConfig.spinWeight* → default prize id so admin weight edits take effect.
const WEIGHT_FIELDS = {
  thanks:    'spinWeightThanks',
  coins_50:  'spinWeightCoins50',
  coins_200: 'spinWeightCoins200',
  coins_500: 'spinWeightCoins500',
  ks_1000:   'spinWeightKS1000',
  ks_5000:   'spinWeightKS5000',
  free_spin: 'spinWeightFreeSpin',
};

// Build the effective prize pool from defaults + admin weights + custom prizes.
async function getEffectivePrizePool() {
  const cfg = await GameConfig.get();
  const pool = PRIZE_POOL.map((p) => ({
    ...p,
    weight: cfg[WEIGHT_FIELDS[p.id]] ?? p.weight,
  }));
  for (const c of (cfg.customSpinPrizes || [])) {
    pool.push({
      id:     `custom_${c._id}`,
      label:  c.label,
      type:   c.type,
      value:  c.value || 0,
      weight: c.weight || 0,
    });
  }
  return pool;
}

// ── Effective paid-spin cost (admin-editable via GameConfig) ─────────────────
async function getSpinCost() {
  const cfg = await GameConfig.get();
  return cfg.spinCostCoins ?? SPIN_COST_COINS;
}

// ── Weighted random pick (uses dynamic pool) ─────────────────────────────────
async function pickPrize() {
  const pool   = await getEffectivePrizePool();
  const total  = pool.reduce((s, p) => s + p.weight, 0) || 1;
  let rand = Math.random() * total;
  for (const prize of pool) {
    rand -= prize.weight;
    if (rand <= 0) return prize;
  }
  return pool[0];
}

// ── Asia/Yangon day boundary ──────────────────────────────────────────────────
// UTC instant at which the current Yangon calendar day began
// (Yangon midnight = 17:30 UTC on the previous UTC day).
function yangonDayStartUTC(now = new Date()) {
  const mstDate = getMSTDate(now); // YYYY-MM-DD in Yangon
  return new Date(Date.parse(`${mstDate}T00:00:00.000Z`) - 6.5 * 60 * 60 * 1000);
}

// ── Restriction gate (service-level backstop; mirrors checkRestrictions /
// PenaltyService.isRestricted semantics: blocked, 'all', or the named right) ──
function assertSpinAllowed(user) {
  const rights = user.restrictedRights || [];
  if (user.isBlocked || rights.includes('all') || rights.includes('spin')) {
    const err = new Error('🚫 Your Spin Wheel rights are suspended.');
    err.code = 'restricted:spin';
    throw err;
  }
}

// ── Check if user can spin for free ──────────────────────────────────────────
// True when a banked free-spin ticket is available OR today's daily free spin
// has not been claimed yet. Date comparison goes through getMSTDate (ISO slice
// of the +6:30-shifted instant), never toDateString(), so the answer is the
// same whatever timezone the host process runs in.
function canFreeSpinToday(user, now = new Date()) {
  if (!user) return false;
  if ((user.freeSpinTickets || 0) > 0) return true;
  if (!user.lastSpinAt) return true;
  return getMSTDate(new Date(user.lastSpinAt)) !== getMSTDate(now);
}

function nextFreeSpinIn(user, now = new Date()) {
  if (canFreeSpinToday(user, now)) return 0;
  const nextMidnightUTC = yangonDayStartUTC(now).getTime() + 24 * 60 * 60 * 1000;
  return Math.max(0, nextMidnightUTC - now.getTime());
}

// ── Spin! ─────────────────────────────────────────────────────────────────────
// Entitlement is claimed with single-document conditional updates (never
// read-check-save), in this order:
//   1. a banked free-spin ticket  ($inc -1 guarded by freeSpinTickets > 0)
//   2. today's daily free spin     (lastSpinAt null or before Yangon day-start)
//   3. a paid spin                 (atomic coin debit; cost 0 skips the debit)
// The prize is picked server-side after the claim. If picking/granting the
// prize fails, the claim is compensated: ticket restored, lastSpinAt restored,
// or the paid debit refunded — a failed spin never burns the entitlement.
async function spin(telegramId, { usePaidSpin = false } = {}) {
  const user = await User.findByTelegramId(telegramId);
  if (!user) throw new Error('User not found');
  assertSpinAllowed(user);

  const now = new Date();
  const attemptId = crypto.randomUUID();
  let entitlement = null; // 'ticket' | 'daily' | 'paid'
  let prevLastSpinAt = null;
  let debitedCost = 0;

  // 1) Banked ticket first. Deliberately does not touch lastSpinAt, so using
  //    a ticket on a new day does not burn that day's daily free spin.
  const ticketClaim = await User.findOneAndUpdate(
    { _id: user._id, freeSpinTickets: { $gt: 0 } },
    { $inc: { freeSpinTickets: -1 } },
    { new: true }
  );
  if (ticketClaim) {
    entitlement = 'ticket';
  } else {
    // 2) Daily free spin — atomic claim. { lastSpinAt: null } also matches a
    //    missing field on legacy documents.
    const dayStart = yangonDayStartUTC(now);
    const dailyClaim = await User.findOneAndUpdate(
      {
        _id: user._id,
        $or: [{ lastSpinAt: null }, { lastSpinAt: { $lt: dayStart } }],
      },
      { $set: { lastSpinAt: now } },
      { new: false } // pre-update doc, so a failed prize grant can restore it
    );
    if (dailyClaim) {
      entitlement = 'daily';
      prevLastSpinAt = dailyClaim.lastSpinAt || null;
    }
  }

  if (!entitlement) {
    if (!usePaidSpin) {
      const fresh = await User.findByTelegramId(telegramId);
      throw new Error(`daily_limit:${nextFreeSpinIn(fresh || user)}`);
    }
    // 3) Paid spin.
    const spinCost = await getSpinCost();
    if (spinCost > 0) {
      try {
        await debitCoin(user._id, spinCost, {
          type: 'Debit',
          note: 'Paid spin',
          txId: `spin:${attemptId}:debit`,
        });
      } catch (err) {
        if (/insufficient/i.test(err.message || '')) {
          const fresh = await User.findByTelegramId(telegramId);
          throw new Error(`not_enough_coins:${fresh ? fresh.balanceCoin : user.balanceCoin}`);
        }
        throw err;
      }
      debitedCost = spinCost;
    }
    // spinCost <= 0: admin-configured free paid spin — no debit to make
    // (WalletService rejects non-positive amounts).
    entitlement = 'paid';
  }

  const usedFreeSpin = entitlement !== 'paid';

  // Compensate the claim if anything below fails before the prize lands.
  async function rollbackClaim() {
    try {
      if (entitlement === 'ticket') {
        await User.findByIdAndUpdate(user._id, { $inc: { freeSpinTickets: 1 } });
      } else if (entitlement === 'daily') {
        // Only restore if nobody else has claimed since (lastSpinAt still ours).
        await User.findOneAndUpdate(
          { _id: user._id, lastSpinAt: now },
          { $set: { lastSpinAt: prevLastSpinAt } }
        );
      } else if (debitedCost > 0) {
        await creditCoin(user._id, debitedCost, {
          type: 'Refund',
          note: 'Spin failed — coin refund',
          txId: `spin:${attemptId}:refund`,
        });
      }
    } catch (rollbackErr) {
      console.error('[GameService] spin claim rollback failed', user._id, attemptId, rollbackErr.message);
    }
  }

  let prize;
  try {
    prize = await pickPrize();

    if ((prize.type === 'coin' || prize.type === 'ks') && prize.value > 0) {
      // Policy: all spin rewards are paid in Mental Coins (legacy 'ks' included).
      await creditCoin(user._id, prize.value, {
        type: 'Bonus',
        note: `Spin wheel prize: ${prize.label}`,
        txId: `spin:${attemptId}:prize`,
      });
    } else if (prize.type === 'spin') {
      // Bank a free-spin ticket (never null lastSpinAt — that raced the
      // daily-limit claim and could grant unbounded same-day spins).
      await User.findByIdAndUpdate(user._id, {
        $inc: { freeSpinTickets: prize.value > 0 ? prize.value : 1 },
      });
    }
  } catch (err) {
    await rollbackClaim();
    throw err;
  }

  const updatedUser = await User.findByTelegramId(telegramId);
  return {
    prize,
    user: updatedUser,
    usedFreeSpin,
    usedTicket: entitlement === 'ticket',
    attemptId,
  };
}

// ── Animation frames ──────────────────────────────────────────────────────────
const WHEEL_FRAMES = [
  '🎰 | 🍒 💎 🎯 | Spinning...',
  '🎰 | 💎 🎯 🌟 | Spinning...',
  '🎰 | 🎯 🌟 🍀 | Spinning...',
  '🎰 | 🌟 🍀 💰 | Spinning...',
  '🎰 | 🍀 💰 🎰 | Spinning...',
  '🎰 | 💰 🎰 🎲 | Spinning...',
  '🎰 | 🎲 🎯 🌟 | Slowing...',
  '🎰 | 🎯 🌟 💎 | Slowing...',
  '🎰 | 🌟 💎 🍀 | Almost...',
];

module.exports = {
  spin,
  pickPrize,
  canFreeSpinToday,
  nextFreeSpinIn,
  yangonDayStartUTC,
  getMSTDate,
  PRIZE_POOL,
  getEffectivePrizePool,
  SPIN_COST_COINS,
  getSpinCost,
  WHEEL_FRAMES,
};
