/**
 * Gamification routes — Spin Wheel, Daily Check-In, Referral
 * Replicates bot logic directly against the shared MongoDB.
 */
import crypto from "node:crypto";
import { Router, type IRouter, type Request, type Response } from "express";
import { ObjectId } from "mongodb";
import { getCollection } from "../lib/mongodb";
import { telegramAuth, type StoreUser } from "../middlewares/telegramAuth";
import { logger } from "../lib/logger";

const router: IRouter = Router();
router.use(telegramAuth);

// ── Shared helpers ────────────────────────────────────────────────────────────

function asUser(req: Request): StoreUser {
  return req.storeUser as StoreUser;
}

function getMSTDate(d = new Date()): string {
  const mst = new Date(d.getTime() + 6.5 * 60 * 60 * 1000);
  return mst.toISOString().slice(0, 10);
}
function getMSTToday() { return getMSTDate(); }
function getMSTYesterday() { return getMSTDate(new Date(Date.now() - 24 * 60 * 60 * 1000)); }

// Start (UTC instant) of the current Asia/Yangon (UTC+6:30) calendar day.
// A daily free spin is claimable iff lastSpinAt is null/missing or < this.
function yangonDayStartUtc(now = new Date()): Date {
  return new Date(Date.parse(`${getMSTDate(now)}T00:00:00.000Z`) - 6.5 * 60 * 60 * 1000);
}

interface RestrictionFields {
  isBlocked?: boolean;
  restrictedRights?: string[];
  restrictedUntil?: Date | null;
}

// Mirrors bot PenaltyService.isRestricted + autoRecoverIfExpired: an expired
// time-based restriction lifts specific rights, but 'all' (and isBlocked)
// keep applying.
function isRestricted(u: RestrictionFields, right: string, now = new Date()): boolean {
  if (u.isBlocked) return true;
  const rights = u.restrictedRights ?? [];
  if (rights.includes("all")) return true;
  if (u.restrictedUntil && now >= new Date(u.restrictedUntil)) return false;
  return rights.includes(right);
}

// Same rule as a Mongo filter fragment, so claim/debit updates enforce it
// atomically (an admin restriction landing mid-request cannot be raced).
function restrictionGuard(right: string, now: Date): Record<string, unknown> {
  return {
    isBlocked: { $ne: true },
    $nor: [
      { restrictedRights: "all" },
      {
        restrictedRights: right,
        $or: [
          { restrictedUntil: null },
          { restrictedUntil: { $exists: false } },
          { restrictedUntil: { $gt: now } },
        ],
      },
    ],
  };
}

// ── Spin Wheel ────────────────────────────────────────────────────────────────
// Prize pool + weights + cost are read live from the shared `gameconfigs`
// singleton so admin edits (bot OR mini app) take effect immediately. Mirrors
// bot GameService.getEffectivePrizePool().

// Paid spin 150 MC (user decision 2027-01-02; prize EV ~137.5 MC, weights unchanged).
const SPIN_COST_COINS_DEFAULT = 150;

type PrizeType = "none" | "coin" | "ks" | "spin";
interface Prize {
  id: string;
  label: string;
  type: PrizeType;
  value: number;
  weight: number;
}

const DEFAULT_PRIZE_POOL: Prize[] = [
  { id: "thanks",    label: "🎉 Thank You!",      type: "none", value: 0,    weight: 55 },
  { id: "coins_50",  label: "🪙 50 Mental Coins",  type: "coin", value: 50,   weight: 25 },
  { id: "coins_200", label: "🪙 200 Coins",         type: "coin", value: 200,  weight: 10 },
  { id: "coins_500", label: "🪙 500 Coins",         type: "coin", value: 500,  weight: 5  },
  { id: "ks_1000",   label: "🪙 1,000 Coins",       type: "coin", value: 1000, weight: 3  },
  { id: "ks_5000",   label: "🪙 5,000 Coins",       type: "coin", value: 5000, weight: 1  },
  { id: "free_spin", label: "🎰 Free Spin!",        type: "spin", value: 1,    weight: 1  },
];

// Map default prize id → GameConfig weight field (admin-editable weights).
const SPIN_WEIGHT_FIELDS: Record<string, keyof GameConfigDoc> = {
  thanks:    "spinWeightThanks",
  coins_50:  "spinWeightCoins50",
  coins_200: "spinWeightCoins200",
  coins_500: "spinWeightCoins500",
  ks_1000:   "spinWeightKS1000",
  ks_5000:   "spinWeightKS5000",
  free_spin: "spinWeightFreeSpin",
};

interface CustomSpinPrize {
  _id?: ObjectId;
  label: string;
  type: PrizeType;
  value?: number;
  weight?: number;
}

interface GameConfigDoc {
  _id: string;
  spinCostCoins?: number;
  spinWeightThanks?: number;
  spinWeightCoins50?: number;
  spinWeightCoins200?: number;
  spinWeightCoins500?: number;
  spinWeightKS1000?: number;
  spinWeightKS5000?: number;
  spinWeightFreeSpin?: number;
  customSpinPrizes?: CustomSpinPrize[];
}

// Build effective spin config (cost + weighted pool) from `gameconfigs`.
async function getSpinConfig(): Promise<{ spinCostCoins: number; pool: Prize[] }> {
  const coll = await getCollection<GameConfigDoc>("gameconfigs");
  const cfg = await coll.findOne({ _id: "global" });

  // Cost 0 is a valid admin setting (paid spins become free); only a
  // missing/non-finite value falls back to the default, negatives clamp to 0.
  const spinCostCoins =
    typeof cfg?.spinCostCoins === "number" && Number.isFinite(cfg.spinCostCoins)
      ? Math.max(0, cfg.spinCostCoins)
      : SPIN_COST_COINS_DEFAULT;

  const pool: Prize[] = DEFAULT_PRIZE_POOL.map((p) => {
    const field = SPIN_WEIGHT_FIELDS[p.id];
    const w = field ? cfg?.[field] : undefined;
    return { ...p, weight: typeof w === "number" ? w : p.weight };
  });

  for (const c of cfg?.customSpinPrizes ?? []) {
    pool.push({
      id: `custom_${c._id?.toString() ?? ""}`,
      label: c.label,
      type: c.type,
      value: c.value ?? 0,
      weight: c.weight ?? 0,
    });
  }

  return { spinCostCoins, pool };
}

function pickPrize(pool: Prize[]): { prize: Prize; prizeIndex: number } {
  const total = pool.reduce((s, p) => s + p.weight, 0) || 1;
  let rand = Math.random() * total;
  for (let i = 0; i < pool.length; i++) {
    rand -= pool[i].weight;
    if (rand <= 0) return { prize: pool[i], prizeIndex: i };
  }
  return { prize: pool[0], prizeIndex: 0 };
}

function canFreeSpinToday(lastSpinAt: Date | null): boolean {
  if (!lastSpinAt) return true;
  return getMSTDate(lastSpinAt) !== getMSTToday();
}

function nextFreeSpinMs(lastSpinAt: Date | null): number {
  if (!lastSpinAt || canFreeSpinToday(lastSpinAt)) return 0;
  const next = new Date(lastSpinAt);
  next.setUTCHours(17, 30, 0, 0); // midnight MST = 17:30 UTC
  if (next <= new Date()) next.setUTCDate(next.getUTCDate() + 1);
  return Math.max(0, next.getTime() - Date.now());
}

interface UserDoc {
  _id: ObjectId;
  telegramId: number;
  username?: string | null;
  firstName?: string | null;
  first_name?: string | null;
  balanceKS: number;
  balanceCoin: number;
  lastSpinAt?: Date | null;
  freeSpinTickets?: number;
  isBlocked?: boolean;
  restrictedRights?: string[];
  restrictedUntil?: Date | null;
  checkInStreak?: number;
  longestStreak?: number;
  totalCheckIns?: number;
  lastCheckInDate?: string | null;
  referralCode?: string | null;
  membershipTier?: string;
}

interface TxDoc {
  _id: ObjectId;
  userId: ObjectId;
  type: string;
  wallet: "KS" | "Coin";
  amount: number;
  balanceBefore: number;
  balanceAfter: number;
  status: string;
  note?: string;
  txId?: string;
  createdAt?: Date;
  timestamp?: Date;
}

// GET /gamification/spin/status
router.get("/spin/status", async (req: Request, res: Response) => {
  const u = asUser(req);
  const users = await getCollection<UserDoc>("users");
  const dbUser = await users.findOne({ _id: u._id });
  const lastSpin = dbUser?.lastSpinAt ?? null;
  const dailyFree = canFreeSpinToday(lastSpin);
  const freeSpinTickets = Math.max(0, dbUser?.freeSpinTickets ?? 0);
  const { spinCostCoins, pool } = await getSpinConfig();

  res.json({
    canFreeSpin: dailyFree || freeSpinTickets > 0,
    canDailyFreeSpin: dailyFree,
    freeSpinTickets,
    nextFreeSpinMs: dailyFree ? 0 : nextFreeSpinMs(lastSpin),
    coinBalance: dbUser?.balanceCoin ?? u.balanceCoin,
    spinCostCoins,
    prizePool: pool.map((p) => ({ id: p.id, label: p.label, type: p.type, value: p.value })),
  });
});

// POST /gamification/spin
// body: { usePaid?: boolean }
// Claim order is daily-free → free-spin ticket → paid (only when usePaid).
// Every claim is a single conditional update, so concurrent requests can
// never both spend the same daily spin / ticket / coins. A free_spin prize
// credits a ticket; it never nulls lastSpinAt (that would also re-arm the
// daily spin). usePaid while a free spin/ticket is available uses the free
// one and subtracts nothing.
router.post("/spin", async (req: Request, res: Response) => {
  const u = asUser(req);
  const usePaid = (req.body as { usePaid?: unknown } | null)?.usePaid === true;
  const now = new Date();
  const spinId = crypto.randomUUID();

  const users = await getCollection<UserDoc>("users");
  const txs = await getCollection<TxDoc>("transactions");
  const dbUser = await users.findOne({ _id: u._id });
  if (!dbUser) return res.status(404).json({ error: "User not found" });
  if (isRestricted(dbUser, "spin", now)) {
    return res.status(403).json({ error: "restricted", right: "spin" });
  }

  const { spinCostCoins, pool } = await getSpinConfig();
  const guard = restrictionGuard("spin", now);
  const dayStart = yangonDayStartUtc(now);

  type ClaimKind = "daily" | "ticket" | "paid";
  let claim: ClaimKind | null = null;
  let prevLastSpinAt: Date | null = dbUser.lastSpinAt ?? null;
  let paidCost = 0;
  let balanceCoinAfterClaim = dbUser.balanceCoin;

  // 1) Atomic daily-free claim.
  const dailyClaim = await users.findOneAndUpdate(
    {
      _id: u._id,
      ...guard,
      $or: [{ lastSpinAt: null }, { lastSpinAt: { $lt: dayStart } }],
    } as never,
    { $set: { lastSpinAt: now } },
    { returnDocument: "before" }
  );
  if (dailyClaim) {
    claim = "daily";
    prevLastSpinAt = dailyClaim.lastSpinAt ?? null;
    balanceCoinAfterClaim = dailyClaim.balanceCoin;
  }

  // 2) Atomic ticket claim (decrement only when a ticket exists).
  if (!claim) {
    const ticketClaim = await users.findOneAndUpdate(
      { _id: u._id, ...guard, freeSpinTickets: { $gt: 0 } } as never,
      { $inc: { freeSpinTickets: -1 }, $set: { lastSpinAt: now } },
      { returnDocument: "before" }
    );
    if (ticketClaim) {
      claim = "ticket";
      prevLastSpinAt = ticketClaim.lastSpinAt ?? null;
      balanceCoinAfterClaim = ticketClaim.balanceCoin;
    }
  }

  // 3) Paid spin.
  if (!claim) {
    if (!usePaid) {
      const fresh = await users.findOne({ _id: u._id });
      if (fresh && isRestricted(fresh, "spin")) {
        return res.status(403).json({ error: "restricted", right: "spin" });
      }
      return res.status(429).json({
        error: "daily_limit",
        nextFreeSpinMs: nextFreeSpinMs(fresh?.lastSpinAt ?? null),
      });
    }
    if (spinCostCoins > 0) {
      const debited = await users.findOneAndUpdate(
        { _id: u._id, ...guard, balanceCoin: { $gte: spinCostCoins } } as never,
        { $inc: { balanceCoin: -spinCostCoins }, $set: { lastSpinAt: now } },
        { returnDocument: "after" }
      );
      if (!debited) {
        const fresh = await users.findOne({ _id: u._id });
        if (fresh && isRestricted(fresh, "spin")) {
          return res.status(403).json({ error: "restricted", right: "spin" });
        }
        return res.status(402).json({
          error: "not_enough_coins",
          needed: spinCostCoins,
          balance: fresh?.balanceCoin ?? dbUser.balanceCoin,
        });
      }
      claim = "paid";
      paidCost = spinCostCoins;
      balanceCoinAfterClaim = debited.balanceCoin;
      try {
        await txs.insertOne({
          _id: new ObjectId(), userId: u._id, type: "Debit", wallet: "Coin",
          amount: -spinCostCoins,
          // Derived from the atomic debit result, never a stale pre-read.
          balanceBefore: debited.balanceCoin + spinCostCoins,
          balanceAfter: debited.balanceCoin, status: "Completed",
          note: "Paid spin", txId: `spin-debit:${spinId}`,
          createdAt: now, timestamp: now,
        });
      } catch (err) {
        // Ledger failed after the debit: refund so coins never move
        // without a ledger entry, then surface the failure.
        await users.updateOne(
          { _id: u._id },
          { $inc: { balanceCoin: spinCostCoins } }
        ).catch(() => {});
        await users.updateOne(
          { _id: u._id, lastSpinAt: now },
          { $set: { lastSpinAt: prevLastSpinAt } }
        ).catch(() => {});
        logger.error({ err }, "spin debit ledger failed; refunded");
        return res.status(500).json({ error: "spin_failed" });
      }
    } else {
      // Cost 0: paid spin is free — claim lastSpinAt under the guard only.
      const claimed = await users.findOneAndUpdate(
        { _id: u._id, ...guard } as never,
        { $set: { lastSpinAt: now } },
        { returnDocument: "before" }
      );
      if (!claimed) return res.status(403).json({ error: "restricted", right: "spin" });
      claim = "paid";
      prevLastSpinAt = claimed.lastSpinAt ?? null;
      balanceCoinAfterClaim = claimed.balanceCoin;
    }
  }

  const { prize, prizeIndex } = pickPrize(pool);

  // Award prize; on any credit failure refund the paid cost / restore the
  // ticket and the previous lastSpinAt so the user loses nothing.
  let newBalanceCoin = balanceCoinAfterClaim;
  try {
    if ((prize.type === "coin" || prize.type === "ks") && prize.value > 0) {
      // Policy: all spin rewards are paid in Mental Coins (legacy "ks" included).
      const after = await users.findOneAndUpdate(
        { _id: u._id }, { $inc: { balanceCoin: prize.value } }, { returnDocument: "after" }
      );
      if (!after) throw new Error("prize credit: user missing");
      newBalanceCoin = after.balanceCoin;
      try {
        await txs.insertOne({
          _id: new ObjectId(), userId: u._id, type: "Bonus", wallet: "Coin",
          amount: prize.value,
          balanceBefore: after.balanceCoin - prize.value,
          balanceAfter: after.balanceCoin,
          status: "Completed", note: `Spin prize: ${prize.label}`,
          txId: `spin-prize:${spinId}`, createdAt: now, timestamp: now,
        });
      } catch (err) {
        await users.updateOne({ _id: u._id }, { $inc: { balanceCoin: -prize.value } }).catch(() => {});
        throw err;
      }
    } else if (prize.type === "spin") {
      const tickets = prize.value > 0 ? prize.value : 1;
      const after = await users.findOneAndUpdate(
        { _id: u._id }, { $inc: { freeSpinTickets: tickets } }, { returnDocument: "after" }
      );
      if (!after) throw new Error("free-spin ticket credit: user missing");
      newBalanceCoin = after.balanceCoin;
    }
  } catch (err) {
    logger.error({ err, claim }, "spin prize credit failed; rolling back claim");
    if (paidCost > 0) {
      const refunded = await users.findOneAndUpdate(
        { _id: u._id }, { $inc: { balanceCoin: paidCost } }, { returnDocument: "after" }
      ).catch(() => null);
      if (refunded) {
        await txs.insertOne({
          _id: new ObjectId(), userId: u._id, type: "Refund", wallet: "Coin",
          amount: paidCost,
          balanceBefore: refunded.balanceCoin - paidCost,
          balanceAfter: refunded.balanceCoin, status: "Completed",
          note: "Paid spin refund — prize credit failed",
          txId: `spin-refund:${spinId}`, createdAt: new Date(), timestamp: new Date(),
        }).catch((e) => logger.error({ err: e }, "spin refund ledger failed"));
      }
    }
    if (claim === "ticket") {
      await users.updateOne({ _id: u._id }, { $inc: { freeSpinTickets: 1 } }).catch(() => {});
    }
    // Restore the pre-spin lastSpinAt only if nobody else spun meanwhile.
    await users.updateOne(
      { _id: u._id, lastSpinAt: now },
      { $set: { lastSpinAt: prevLastSpinAt } }
    ).catch(() => {});
    return res.status(500).json({ error: "spin_failed" });
  }

  const fresh = await users.findOne({ _id: u._id });
  return res.json({
    prize: { id: prize.id, label: prize.label, type: prize.type, value: prize.value },
    prizeIndex,
    usedFreeSpin: claim === "daily" || claim === "ticket",
    usedDailyFreeSpin: claim === "daily",
    usedTicket: claim === "ticket",
    freeSpinTickets: Math.max(0, fresh?.freeSpinTickets ?? 0),
    newBalanceKS: fresh?.balanceKS ?? dbUser.balanceKS,
    newBalanceCoin: fresh?.balanceCoin ?? newBalanceCoin,
  });
});

// ── Daily Check-In ────────────────────────────────────────────────────────────

const DAILY_REWARDS = [
  { coins: 10,  ks: 0,   label: "Day 1" },
  { coins: 15,  ks: 0,   label: "Day 2" },
  { coins: 25,  ks: 0,   label: "Day 3" },
  { coins: 40,  ks: 0,   label: "Day 4" },
  { coins: 60,  ks: 0,   label: "Day 5" },
  { coins: 90,  ks: 0,   label: "Day 6" },
  { coins: 250, ks: 0,   label: "Day 7 🎉", milestone: true },
];

const MILESTONES = [
  { streak: 14,  coins: 450,  ks: 0, label: "🏅 Two-Week Champion!" },
  { streak: 30,  coins: 1000, ks: 0, label: "🏆 Monthly Legend!" },
  { streak: 100, coins: 2000, ks: 0, label: "💎 Centurion!" },
];

function getDayReward(streakDay: number) {
  return DAILY_REWARDS[(streakDay - 1) % 7];
}

interface CheckInDoc {
  _id: ObjectId;
  userId: ObjectId;
  telegramId: number;
  date: string;
  streakDay: number;
  coinReward?: number;
  ksReward?: number;
  isMilestone?: boolean;
  milestoneLabel?: string | null;
  createdAt?: Date;
  updatedAt?: Date;
}

// GET /gamification/checkin/status
router.get("/checkin/status", async (req: Request, res: Response) => {
  const u = asUser(req);
  const users = await getCollection<UserDoc>("users");
  const checkins = await getCollection<CheckInDoc>("checkins");

  const dbUser = await users.findOne({ _id: u._id });
  const today = getMSTToday();
  const alreadyCheckedIn = !!(await checkins.findOne({ userId: u._id, date: today }));

  const streak = dbUser?.checkInStreak ?? 0;
  const nextReward = getDayReward(streak + 1);
  const milestone = MILESTONES.find((m) => m.streak === streak + 1) ?? null;

  // Last 30 days history for calendar
  const month = today.slice(0, 7);
  const monthCheckins = await checkins
    .find({ userId: u._id, date: { $gte: month + "-01", $lte: month + "-31" } })
    .toArray();
  const checkedDays = monthCheckins.map((c) => Number(c.date.slice(8)));

  res.json({
    canCheckIn: !alreadyCheckedIn,
    alreadyCheckedIn,
    streak,
    longestStreak: dbUser?.longestStreak ?? 0,
    totalCheckIns: dbUser?.totalCheckIns ?? 0,
    nextReward,
    milestoneBonus: milestone,
    checkedDays,
    todayDate: today,
    rewardSchedule: DAILY_REWARDS,
  });
});

// POST /gamification/checkin
// Day boundary is Asia/Yangon (getMSTToday). The unique {userId,date} index
// on checkins is the race backstop: a duplicate insert is a 409, never 500.
router.post("/checkin", async (req: Request, res: Response) => {
  const u = asUser(req);
  const users = await getCollection<UserDoc>("users");
  const checkins = await getCollection<CheckInDoc>("checkins");
  const txs = await getCollection<TxDoc>("transactions");

  const dbUser = await users.findOne({ _id: u._id });
  if (!dbUser) return res.status(404).json({ error: "User not found" });
  if (isRestricted(dbUser, "checkin")) {
    return res.status(403).json({ error: "restricted", right: "checkin" });
  }

  const today = getMSTToday();
  const yesterday = getMSTYesterday();
  const existing = await checkins.findOne({ userId: u._id, date: today });
  if (existing || dbUser.lastCheckInDate === today) {
    return res.status(409).json({ error: "already_checked_in" });
  }

  const lastDate = dbUser.lastCheckInDate ?? null;
  const newStreak = lastDate === yesterday ? (dbUser.checkInStreak ?? 0) + 1 : 1;
  const reward = getDayReward(newStreak);
  const milestone = MILESTONES.find((m) => m.streak === newStreak) ?? null;
  const totalCoins = reward.coins + (milestone?.coins ?? 0);
  const totalKS = reward.ks + (milestone?.ks ?? 0);
  const isMilestone = !!reward.milestone || !!milestone;
  const milestoneLabel = milestone?.label ?? (reward.milestone ? reward.label : null);

  const now = new Date();
  const recordId = new ObjectId();
  try {
    await checkins.insertOne({
      _id: recordId, userId: u._id, telegramId: u.telegramId, date: today,
      streakDay: newStreak, coinReward: totalCoins, ksReward: totalKS,
      isMilestone, milestoneLabel, createdAt: now, updatedAt: now,
    });
  } catch (err) {
    if ((err as { code?: number })?.code === 11000) {
      return res.status(409).json({ error: "already_checked_in" });
    }
    logger.error({ err }, "checkin record insert failed");
    return res.status(500).json({ error: "checkin_failed" });
  }

  // Credit with a deterministic idempotency txId. If a previous attempt
  // already credited (ledger row exists) the balance is not moved again.
  let creditedCoin = 0;
  let creditedKS = 0;
  const insertedTxIds: string[] = [];
  let newBalanceCoin = dbUser.balanceCoin;
  let newBalanceKS = dbUser.balanceKS;
  try {
    if (totalCoins > 0) {
      const txId = `checkin:${u._id.toString()}:${today}`;
      if (!(await txs.findOne({ txId }))) {
        const after = await users.findOneAndUpdate(
          { _id: u._id }, { $inc: { balanceCoin: totalCoins } }, { returnDocument: "after" }
        );
        if (!after) throw new Error("checkin credit: user missing");
        creditedCoin = totalCoins;
        newBalanceCoin = after.balanceCoin;
        try {
          await txs.insertOne({
            _id: new ObjectId(), userId: u._id, type: "Bonus", wallet: "Coin",
            amount: totalCoins,
            balanceBefore: after.balanceCoin - totalCoins,
            balanceAfter: after.balanceCoin, status: "Completed",
            note: `Daily check-in day ${newStreak}`, txId,
            createdAt: now, timestamp: now,
          });
          insertedTxIds.push(txId);
        } catch (err) {
          // Reverse our balance move; if the failure was a duplicate txId a
          // concurrent/prior credit stands and this reversal is exactly the
          // double-credit being undone.
          await users.updateOne({ _id: u._id }, { $inc: { balanceCoin: -totalCoins } }).catch(() => {});
          creditedCoin = 0;
          if ((err as { code?: number })?.code !== 11000) throw err;
          const fresh = await users.findOne({ _id: u._id });
          newBalanceCoin = fresh?.balanceCoin ?? newBalanceCoin;
        }
      }
    }
    if (totalKS > 0) {
      const txId = `checkin-ks:${u._id.toString()}:${today}`;
      if (!(await txs.findOne({ txId }))) {
        const after = await users.findOneAndUpdate(
          { _id: u._id }, { $inc: { balanceKS: totalKS } }, { returnDocument: "after" }
        );
        if (!after) throw new Error("checkin KS credit: user missing");
        creditedKS = totalKS;
        newBalanceKS = after.balanceKS;
        try {
          await txs.insertOne({
            _id: new ObjectId(), userId: u._id, type: "Bonus", wallet: "KS",
            amount: totalKS,
            balanceBefore: after.balanceKS - totalKS,
            balanceAfter: after.balanceKS, status: "Completed",
            note: `Daily check-in day ${newStreak}`, txId,
            createdAt: now, timestamp: now,
          });
          insertedTxIds.push(txId);
        } catch (err) {
          await users.updateOne({ _id: u._id }, { $inc: { balanceKS: -totalKS } }).catch(() => {});
          creditedKS = 0;
          if ((err as { code?: number })?.code !== 11000) throw err;
          const fresh = await users.findOne({ _id: u._id });
          newBalanceKS = fresh?.balanceKS ?? newBalanceKS;
        }
      }
    }

  } catch (err) {
    // Roll back the record (and any credit that did land, including its
    // ledger row so the deterministic txId can be reused) so the user can
    // retry today's check-in instead of being locked out unpaid.
    logger.error({ err }, "checkin credit failed; rolling back record");
    await checkins.deleteOne({ _id: recordId }).catch(() => {});
    if (insertedTxIds.length) {
      await txs.deleteMany({ txId: { $in: insertedTxIds } }).catch(() => {});
    }
    if (creditedCoin > 0) {
      await users.updateOne({ _id: u._id }, { $inc: { balanceCoin: -creditedCoin } }).catch(() => {});
    }
    if (creditedKS > 0) {
      await users.updateOne({ _id: u._id }, { $inc: { balanceKS: -creditedKS } }).catch(() => {});
    }
    return res.status(500).json({ error: "checkin_failed" });
  }

  // Streak fields last; $max keeps longestStreak correct under races. The
  // record + credit already landed, so a failure here must not roll money
  // back — retry once, then log (status derives from the record itself).
  const streakUpdate = {
    $set: { checkInStreak: newStreak, lastCheckInDate: today },
    $max: { longestStreak: newStreak },
    $inc: { totalCheckIns: 1 },
  };
  try {
    await users.updateOne({ _id: u._id }, streakUpdate);
  } catch (err) {
    logger.error({ err }, "checkin streak update failed; retrying once");
    await users.updateOne({ _id: u._id }, streakUpdate)
      .catch((e) => logger.error({ err: e }, "checkin streak update retry failed"));
  }

  const fresh = await users.findOne({ _id: u._id });
  return res.json({
    streak: newStreak,
    reward,
    milestone,
    newBalanceCoin: fresh?.balanceCoin ?? newBalanceCoin,
    newBalanceKS: fresh?.balanceKS ?? newBalanceKS,
  });
});

// ── Referral ──────────────────────────────────────────────────────────────────

const REF_CHARS = "ABCDEFGHJKLMNPQRSTUVWXYZ23456789";
function buildRefCode(telegramId: number): string {
  const suffix = Array.from({ length: 4 }, () => REF_CHARS[Math.floor(Math.random() * REF_CHARS.length)]).join("");
  return String(telegramId).slice(-3) + suffix;
}

interface ReferralDoc {
  _id: ObjectId;
  referrerId: ObjectId;
  refereeId: ObjectId;
  referralCode: string;
  status: string;
  createdAt?: Date;
}

// GET /gamification/referral
router.get("/referral", async (req: Request, res: Response) => {
  const u = asUser(req);
  const users = await getCollection<UserDoc>("users");
  const referrals = await getCollection<ReferralDoc>("referrals");

  let dbUser = await users.findOne({ _id: u._id });
  if (!dbUser) return res.status(404).json({ error: "User not found" });

  // Create referral code if missing — atomically: only set when still
  // null/missing, so a concurrent request's code wins and is returned
  // instead of being overwritten. A duplicate-key collision with another
  // user's code retries with a fresh code; after all attempts we fail
  // rather than ever writing a duplicate.
  if (!dbUser.referralCode) {
    let assigned: string | null = null;
    for (let attempt = 0; attempt < 20 && !assigned; attempt++) {
      const candidate = buildRefCode(u.telegramId);
      try {
        const updated = await users.findOneAndUpdate(
          {
            _id: u._id,
            $or: [
              { referralCode: null },
              { referralCode: { $exists: false } },
              { referralCode: "" },
            ],
          } as never,
          { $set: { referralCode: candidate } },
          { returnDocument: "after" }
        );
        if (updated?.referralCode) {
          assigned = updated.referralCode;
        } else {
          // Lost the race: return the winner's code.
          const fresh = await users.findOne({ _id: u._id });
          if (fresh?.referralCode) assigned = fresh.referralCode;
        }
      } catch (err) {
        if ((err as { code?: number })?.code !== 11000) throw err;
        // Candidate collided with another user — retry a fresh code, but
        // first check whether a concurrent request assigned ours.
        const fresh = await users.findOne({ _id: u._id });
        if (fresh?.referralCode) assigned = fresh.referralCode;
      }
    }
    if (!assigned) {
      logger.error({ userId: u._id.toString() }, "Could not generate unique referral code");
      return res.status(500).json({ error: "referral_code_failed" });
    }
    dbUser = { ...dbUser, referralCode: assigned };
  }

  const code = dbUser?.referralCode ?? "";
  const link = `https://t.me/mentalgamingstorebot?start=ref_${code}`;

  // Full counts for stats/tiers; only the recent list is capped.
  const [totalReferrals, completedCount, allRefs] = await Promise.all([
    referrals.countDocuments({ referrerId: u._id }),
    referrals.countDocuments({ referrerId: u._id, status: { $in: ["Active", "Completed"] } }),
    referrals.find({ referrerId: u._id }).sort({ createdAt: -1 }).limit(10).toArray(),
  ]);

  // Tier logic — read live from shared `systemstatuses` singleton (admin-editable,
  // honored by both bot and mini-app). Falls back to bot defaults when unset.
  const DEFAULT_TIERS = [
    { minRefs: 1,  rate: 2, label: "Bronze", emoji: "🥉" },
    { minRefs: 6,  rate: 3, label: "Silver", emoji: "🥈" },
    { minRefs: 16, rate: 5, label: "Gold",   emoji: "🥇" },
  ];
  const statusColl = await getCollection<{ _id: string; referralTiers?: typeof DEFAULT_TIERS }>("systemstatuses");
  const statusDoc = await statusColl.findOne({ _id: "global" });
  const TIERS =
    Array.isArray(statusDoc?.referralTiers) && statusDoc.referralTiers.length > 0
      ? statusDoc.referralTiers.map((t) => ({
          minRefs: t.minRefs,
          rate: t.rate,
          label: t.label,
          emoji: t.emoji ?? "🏅",
        }))
      : DEFAULT_TIERS;
  const sorted = [...TIERS].sort((a, b) => b.minRefs - a.minRefs);
  const currentTier = sorted.find((t) => completedCount >= t.minRefs) ?? null;
  const ascending = [...TIERS].sort((a, b) => a.minRefs - b.minRefs);
  const idx = currentTier ? ascending.findIndex((t) => t.minRefs === currentTier.minRefs) : -1;
  const nextTier = idx >= 0 ? ascending[idx + 1] ?? null : ascending[0] ?? null;

  // Fetch referee details for recent referrals
  const refereeIds = allRefs.slice(0, 10).map((r) => r.refereeId);
  const refereeUsers = refereeIds.length
    ? await users.find({ _id: { $in: refereeIds } }, { projection: { telegramId: 1, username: 1, first_name: 1, firstName: 1 } }).toArray()
    : [];
  const refereeMap = new Map(refereeUsers.map((u) => [u._id.toString(), u]));

  const recentReferrals = allRefs.slice(0, 10).map((r) => {
    const referee = refereeMap.get(r.refereeId.toString());
    const name = referee?.username || referee?.first_name || referee?.firstName || "User";
    const masked = name.length <= 2 ? name + "***" : name.slice(0, 2) + "***";
    return { id: r._id.toString(), status: r.status, maskedName: masked, at: r.createdAt ?? null };
  });

  return res.json({
    code,
    link,
    totalReferrals,
    completedCount,
    currentTier,
    nextTier,
    recentReferrals,
  });
});

export default router;
