/**
 * Top-up approval parity helpers — mirrors the bot's approval side effects
 * (WalletService.approveTopup + PromoPerksService.happyHourBonusMC +
 * ReferralService.processTopupCommission) against the SAME shared
 * collections, so approving a top-up in the Mini App admin grants exactly
 * what approving it in the bot grants:
 *   - coin bonus at the GameConfig-configured tier rate (not hardcoded)
 *   - happy-hour extra MC during the configured MMT window
 *   - top-up reward coupon when enabled in SystemStatus
 *   - referral commission (Coin) + referee welcome bonus, with tier rates,
 *     budget reservation, rapid-topup fraud flag and claim-first idempotency
 *
 * Telegram notifications are sent by the admin approve/reject routes
 * (lib/telegramApi.sendMessage). The RefCampaignService campaign hook
 * cannot run here: on a first-topup commission the route stamps
 * refCampaignHookPendingAt on the top-up row and the bot's CronService
 * sweeper runs the hook exactly once (parity, delayed <=5 min).
 */
import crypto from "node:crypto";
import { ObjectId } from "mongodb";
import { getCollection } from "./mongodb";
import { logger } from "./logger";

interface TxDoc {
  _id: ObjectId;
  userId: ObjectId;
  type: string;
  wallet?: string;
  amount: number;
  balanceBefore?: number;
  balanceAfter?: number;
  status: string;
  note?: string;
  txId?: string | null;
  timestamp?: Date;
  createdAt?: Date;
}

interface UserDoc {
  _id: ObjectId;
  telegramId: number;
  username?: string | null;
  balanceKS: number;
  balanceCoin: number;
  membershipTier?: string;
  joinDate?: Date;
  appliedWalletTxIds?: string[];
}

interface SystemStatusDoc {
  _id: string;
  referralEnabled?: boolean;
  referralCommissionRate?: number;
  referralMinTopup?: number;
  referralRapidTopupSeconds?: number;
  referralBudgetEnabled?: boolean;
  referralDailyBudgetCoins?: number;
  referralMonthlyBudgetCoins?: number;
  referralBudgetDayKey?: string | null;
  referralBudgetDayUsed?: number;
  referralBudgetMonthKey?: string | null;
  referralBudgetMonthUsed?: number;
  referralWelcomeBonusKS?: number;
  referralWelcomeBonusCoins?: number;
  referralTiers?: Array<{ minRefs: number; rate: number; label?: string; emoji?: string }>;
  happyHourEnabled?: boolean;
  happyHourStartMMT?: number;
  happyHourEndMMT?: number;
  happyHourBonusPct?: number;
  topupCouponEnabled?: boolean;
  topupCouponMinKS?: number;
  topupCouponType?: "Flat" | "Percentage";
  topupCouponValue?: number;
  topupCouponExpiryDays?: number;
  topupCouponScopeType?: "all" | "category" | "product";
  topupCouponScopeCategories?: string[];
  topupCouponScopeProducts?: ObjectId[];
}

async function getSystemStatus(): Promise<SystemStatusDoc | null> {
  const coll = await getCollection<SystemStatusDoc>("systemstatuses");
  return coll.findOne({ _id: "global" });
}

async function writeAudit(
  adminId: number | string,
  action: string,
  targetId: string,
  details: Record<string, unknown>,
  targetType = "System"
): Promise<void> {
  try {
    const logs = await getCollection("auditlogs");
    await logs.insertOne({
      adminId,
      action,
      targetId,
      targetType,
      details,
      timestamp: new Date(),
    } as never);
  } catch (err) {
    logger.error({ err }, "topupRewards writeAudit failed");
  }
}

/**
 * Idempotent coin credit mirroring bot WalletService.creditCoin: a replayed
 * txId for the same user is a no-op; a txId belonging to another user
 * throws. Balance move is compensated if the ledger write fails.
 */
export async function creditCoinIdempotent(
  userId: ObjectId,
  amount: number,
  txId: string,
  note: string
): Promise<void> {
  if (!Number.isFinite(amount) || amount <= 0) return;
  const txs = await getCollection<TxDoc>("transactions");
  const users = await getCollection<UserDoc>("users");
  const existing = await txs.findOne({ txId });
  if (existing) {
    if (existing.userId.toString() !== userId.toString()) {
      throw new Error("Transaction reference already used by another account");
    }
    return;
  }
  // Guard + increment in ONE single-document update (bot
  // WalletService.applyGuardedUserDelta pattern): a crash after the
  // increment but before the ledger insert is detected on retry via the
  // guard, so the coins can never be credited twice. Previously the
  // increment relied on ledger-insert compensation, which a crash skips.
  const guardId = `coin-credit:${txId}`;
  const credited = await users.findOneAndUpdate(
    { _id: userId, appliedWalletTxIds: { $ne: guardId } } as never,
    { $inc: { balanceCoin: amount }, $addToSet: { appliedWalletTxIds: guardId } },
    { returnDocument: "after" }
  );
  const applied = !!credited;
  const user = credited ?? (await users.findOne({ _id: userId }));
  if (!user) throw new Error("User not found");
  try {
    const now = new Date();
    await txs.insertOne({
      _id: new ObjectId(),
      userId,
      type: "Bonus",
      wallet: "Coin",
      amount,
      // On a guard-recovery retry the exact pre-credit balance is unknown
      // (other movements may have intervened); balanceAfter is the current
      // balance, matching bot completeTopupCredit's recovery stamp.
      balanceBefore: user.balanceCoin - amount,
      balanceAfter: user.balanceCoin,
      txId,
      status: "Completed",
      note,
      timestamp: now,
      createdAt: now,
    });
  } catch (err) {
    if ((err as { code?: number })?.code === 11000) {
      // Ledger already exists (bot credited first / concurrent winner).
      // If OUR guard+increment landed, it is a duplicate credit: reverse
      // the increment and drop our guard. If we did not apply, the prior
      // credit is the legitimate one — nothing to do.
      if (applied) {
        await users
          .updateOne(
            { _id: userId },
            { $inc: { balanceCoin: -amount }, $pull: { appliedWalletTxIds: guardId } } as never
          )
          .catch((e) => logger.error({ err: e }, "coin credit compensation failed"));
      }
      return;
    }
    // Ledger write failed for another reason: keep guard+increment (money
    // moved exactly once); a retry re-enters, sees the guard, and ensures
    // the ledger entry. Never compensate here — that would lose the credit
    // while the guard blocks re-crediting.
    throw err;
  }
}

// ── Coin bonus rates (GameConfig, bot WalletService.getCoinBonusRates) ──────

const DEFAULT_COIN_BONUS_RATE: Record<string, number> = {
  Silver: 0.01,
  Gold: 0.015,
  Platinum: 0.02,
};

export async function getCoinBonusRates(): Promise<Record<string, number>> {
  try {
    const coll = await getCollection<{
      _id: string;
      coinBonusRateSilver?: number;
      coinBonusRateGold?: number;
      coinBonusRatePlatinum?: number;
    }>("gameconfigs");
    const cfg = await coll.findOne({ _id: "global" });
    const pick = (v: number | undefined, fallback: number): number =>
      typeof v === "number" && Number.isFinite(v) && v >= 0 ? v : fallback;
    return {
      Silver: pick(cfg?.coinBonusRateSilver, DEFAULT_COIN_BONUS_RATE["Silver"]!),
      Gold: pick(cfg?.coinBonusRateGold, DEFAULT_COIN_BONUS_RATE["Gold"]!),
      Platinum: pick(cfg?.coinBonusRatePlatinum, DEFAULT_COIN_BONUS_RATE["Platinum"]!),
    };
  } catch {
    return { ...DEFAULT_COIN_BONUS_RATE };
  }
}

/** Mirrors bot calcCoinBonus, including its `rates[tier] || rates.Silver`. */
export async function calcCoinBonus(amountKS: number, tier = "Silver"): Promise<number> {
  const rates = await getCoinBonusRates();
  const rate = rates[tier] || rates["Silver"] || 0;
  return Math.floor(amountKS * rate);
}

// ── Happy hour (bot PromoPerksService.happyHourBonusMC) ─────────────────────

const MMT_OFFSET_MS = 6.5 * 60 * 60 * 1000; // UTC+6:30

export function isHappyHourNow(status: SystemStatusDoc | null): boolean {
  if (!status?.happyHourEnabled) return false;
  const pct = status.happyHourBonusPct ?? 5; // SystemStatus schema default
  if (pct <= 0) return false;
  const h = new Date(Date.now() + MMT_OFFSET_MS).getUTCHours();
  const start = status.happyHourStartMMT ?? 18;
  const end = status.happyHourEndMMT ?? 20;
  if (start === end) return false;
  // supports overnight windows (e.g. 22 → 2)
  return start < end ? h >= start && h < end : h >= start || h < end;
}

export async function happyHourBonusMC(
  amountKS: number
): Promise<{ bonus: number; pct: number }> {
  const status = await getSystemStatus();
  if (!isHappyHourNow(status)) return { bonus: 0, pct: 0 };
  const pct = status!.happyHourBonusPct ?? 5;
  return { bonus: Math.floor((amountKS * pct) / 100), pct };
}

// ── Top-up reward coupon (bot WalletService.approveTopup coupon grant) ──────

const COUPON_CHARS = "ABCDEFGHJKLMNPQRSTUVWXYZ23456789";
function generateCouponCode(prefix = "TU"): string {
  let s = "";
  for (let i = 0; i < 6; i++) s += COUPON_CHARS[crypto.randomInt(COUPON_CHARS.length)];
  return `${prefix}-${s}`;
}

export interface TopupCouponResult {
  code: string;
  discountType: "Flat" | "Percentage";
  value: number;
  expiryDate: Date;
}

/** Grants the configured top-up coupon, or returns null when disabled. */
export async function grantTopupCoupon(
  adminId: number,
  userId: ObjectId,
  amountKS: number,
  topupTxId: string
): Promise<TopupCouponResult | null> {
  const st = await getSystemStatus();
  if (!st?.topupCouponEnabled) return null;
  // Bot: `amountKS >= (st.topupCouponMinKS || 0) && st.topupCouponValue > 0`
  // with Mongoose defaults minKS 10000 / value 5 when fields are absent.
  const minKS = (st.topupCouponMinKS ?? 10000) || 0;
  const value = st.topupCouponValue ?? 5;
  if (amountKS < minKS || !(value > 0)) return null;

  const discountType = st.topupCouponType || "Percentage";
  const expiryDate = new Date(
    Date.now() + (st.topupCouponExpiryDays || 7) * 24 * 60 * 60 * 1000
  );
  const promos = await getCollection("promos");
  // Idempotent per top-up: reuse a coupon already minted for this top-up
  // (same description key the bot uses) instead of minting a second one on
  // recovery/retry.
  const description = `Top-up reward — ${amountKS.toLocaleString()} KS (${topupTxId})`;
  const already = await promos.findOne({
    description,
    restrictedToUserId: userId,
    source: "topup",
  } as never);
  if (already) {
    const doc = already as unknown as TopupCouponResult & { expiryDate: Date };
    return {
      code: doc.code,
      discountType: doc.discountType,
      value: doc.value,
      expiryDate: new Date(doc.expiryDate),
    };
  }
  for (let attempt = 0; attempt < 5; attempt++) {
    const code = generateCouponCode("TU");
    try {
      const now = new Date();
      await promos.insertOne({
        _id: new ObjectId(),
        code,
        discountType,
        value,
        maxUses: 1,
        currentUses: 0,
        perUserLimit: 1,
        expiryDate,
        minOrderAmount: 0,
        usedBy: [],
        scopeType: st.topupCouponScopeType || "all",
        scopeCategories: st.topupCouponScopeCategories || [],
        scopeProducts: st.topupCouponScopeProducts || [],
        restrictedToUserId: userId,
        source: "topup",
        isActive: true,
        createdBy: adminId,
        description,
        createdAt: now,
        updatedAt: now,
      } as never);
      return { code, discountType, value, expiryDate };
    } catch (err) {
      if ((err as { code?: number })?.code !== 11000) throw err;
      // duplicate code → retry with a fresh code (bot generateCoupon)
    }
  }
  throw new Error("Could not generate a unique coupon code");
}

// ── Referral commission (bot ReferralService.processTopupCommission) ────────

const DEFAULT_REFERRAL_TIERS = [
  { minRefs: 1, rate: 2, label: "Bronze", emoji: "🥉" },
  { minRefs: 6, rate: 3, label: "Silver", emoji: "🥈" },
  { minRefs: 16, rate: 5, label: "Gold", emoji: "🥇" },
];

function resolveCurrentTier(
  completedCount: number,
  tiers: SystemStatusDoc["referralTiers"]
): { minRefs: number; rate: number } | null {
  const pool = tiers && tiers.length ? tiers : DEFAULT_REFERRAL_TIERS;
  const sorted = [...pool].sort((a, b) => b.minRefs - a.minRefs);
  for (const t of sorted) {
    if (completedCount >= t.minRefs) return t;
  }
  return null;
}

function budgetPeriodKeys(now = new Date()): { dayKey: string; monthKey: string } {
  const parts = new Intl.DateTimeFormat("en-CA", {
    timeZone: "Asia/Rangoon",
    year: "numeric",
    month: "2-digit",
    day: "2-digit",
  })
    .formatToParts(now)
    .reduce<Record<string, string>>((acc, item) => ({ ...acc, [item.type]: item.value }), {});
  return {
    dayKey: `${parts["year"]}-${parts["month"]}-${parts["day"]}`,
    monthKey: `${parts["year"]}-${parts["month"]}`,
  };
}

/** Mirrors SystemStatus.reserveReferralBudget. */
async function reserveReferralBudget(
  amount: number
): Promise<{ allowed: boolean; reserved: boolean }> {
  const requested = Math.max(0, Math.floor(Number(amount) || 0));
  const current = await getSystemStatus();
  if (!current?.referralBudgetEnabled || requested === 0) {
    return { allowed: true, reserved: false };
  }
  const coll = await getCollection<SystemStatusDoc>("systemstatuses");
  const { dayKey, monthKey } = budgetPeriodKeys();
  await coll.updateOne({ _id: "global" }, [
    {
      $set: {
        referralBudgetDayUsed: {
          $cond: [{ $eq: ["$referralBudgetDayKey", dayKey] }, "$referralBudgetDayUsed", 0],
        },
        referralBudgetDayKey: dayKey,
        referralBudgetMonthUsed: {
          $cond: [
            { $eq: ["$referralBudgetMonthKey", monthKey] },
            "$referralBudgetMonthUsed",
            0,
          ],
        },
        referralBudgetMonthKey: monthKey,
      },
    },
  ] as never);
  const reserved = await coll.findOneAndUpdate(
    {
      _id: "global",
      referralBudgetEnabled: true,
      $and: [
        {
          $or: [
            { referralDailyBudgetCoins: { $lte: 0 } },
            {
              $expr: {
                $lte: [
                  { $add: ["$referralBudgetDayUsed", requested] },
                  "$referralDailyBudgetCoins",
                ],
              },
            },
          ],
        },
        {
          $or: [
            { referralMonthlyBudgetCoins: { $lte: 0 } },
            {
              $expr: {
                $lte: [
                  { $add: ["$referralBudgetMonthUsed", requested] },
                  "$referralMonthlyBudgetCoins",
                ],
              },
            },
          ],
        },
      ],
    } as never,
    { $inc: { referralBudgetDayUsed: requested, referralBudgetMonthUsed: requested } },
    { returnDocument: "after" }
  );
  return { allowed: !!reserved, reserved: !!reserved };
}

/** Mirrors SystemStatus.releaseReferralBudget. */
async function releaseReferralBudget(amount: number): Promise<boolean> {
  const requested = Math.max(0, Math.floor(Number(amount) || 0));
  if (!requested) return false;
  const coll = await getCollection<SystemStatusDoc>("systemstatuses");
  const { dayKey, monthKey } = budgetPeriodKeys();
  const released = await coll.findOneAndUpdate(
    {
      _id: "global",
      referralBudgetDayKey: dayKey,
      referralBudgetMonthKey: monthKey,
      referralBudgetDayUsed: { $gte: requested },
      referralBudgetMonthUsed: { $gte: requested },
    },
    { $inc: { referralBudgetDayUsed: -requested, referralBudgetMonthUsed: -requested } },
    { returnDocument: "after" }
  );
  return !!released;
}

interface ReferralDoc {
  _id: ObjectId;
  referrerId: ObjectId;
  refereeId: ObjectId;
  status: string;
  commissionMode?: string;
  commissionRate?: number;
  bonusPaid?: boolean;
  completedAt?: Date | null;
  topupAmount?: number | null;
  totalCommissionKS?: number;
  totalCommissionCoins?: number;
  commissionHistory?: Array<{ txId?: string | null }>;
  refereeBonus?: { ks?: number; coins?: number };
  isFraudSuspected?: boolean;
}

export interface ReferralCommissionResult {
  commissionCoins: number;
  rate: number;
  isFirstTopup: boolean;
  welcomeCoins: number;
  referrerTelegramId: number;
  refereeTelegramId: number;
}

/**
 * Pays referral commission for an approved top-up, mirroring bot
 * processTopupCommission money semantics: claim-first on the referral,
 * deterministic wallet txIds, budget reservation, tier rate, Coin-only
 * commission, first-topup welcome bonus folded into MC, rapid-topup LOW
 * fraud flag (logged, never blocks). Returns null when nothing is owed.
 */
export async function processTopupCommission(
  userId: ObjectId,
  topupAmount: number,
  topupTxId: string
): Promise<ReferralCommissionResult | null> {
  const referrals = await getCollection<ReferralDoc>("referrals");
  const users = await getCollection<UserDoc>("users");

  const referral = await referrals.findOne({
    refereeId: userId,
    status: { $in: ["Pending", "Active"] },
    isFraudSuspected: false,
  });
  if (!referral) return null;
  if ((referral.commissionHistory || []).some((entry) => entry.txId === topupTxId)) {
    return null;
  }

  const [referee, referrer] = await Promise.all([
    users.findOne({ _id: userId }),
    users.findOne({ _id: referral.referrerId }),
  ]);
  if (!referee || !referrer) return null;

  const status = await getSystemStatus();
  // Mongoose default referralEnabled=true when the field/doc is absent.
  if (status && status.referralEnabled === false) return null;
  if (topupAmount < (status?.referralMinTopup || 1000)) return null;
  if (referral.commissionMode === "first" && referral.bonusPaid) return null;

  // Rapid-topup fraud check (LOW severity — flagged, doesn't block).
  // Mirrors FraudDetector.checkTopupFraud minus the admin Telegram notice.
  const rapidTopupSeconds = Number.isFinite(status?.referralRapidTopupSeconds)
    ? status!.referralRapidTopupSeconds!
    : 120;
  const refereeAge = referee.joinDate
    ? Date.now() - new Date(referee.joinDate).getTime()
    : Infinity;
  if (rapidTopupSeconds > 0 && refereeAge < rapidTopupSeconds * 1000) {
    const flags = await getCollection("fraudflags");
    const now = new Date();
    await flags.insertOne({
      _id: new ObjectId(),
      referralId: referral._id,
      referrerTid: referrer.telegramId || 0,
      refereeTid: referee.telegramId || 0,
      type: "RAPID_TOPUP",
      severity: "LOW",
      details: { refereeAgeSeconds: Math.floor(refereeAge / 1000) },
      resolved: false,
      resolvedBy: null,
      resolvedAt: null,
      resolution: null,
      createdAt: now,
      updatedAt: now,
    } as never);
  }

  const completedBefore = await referrals.countDocuments({
    referrerId: referrer._id,
    status: { $in: ["Completed", "Active"] },
    _id: { $ne: referral._id },
  });
  const currentTier = resolveCurrentTier(completedBefore + 1, status?.referralTiers);
  const rate = currentTier
    ? currentTier.rate
    : referral.commissionRate || status?.referralCommissionRate || 2;
  const commissionCoins = Math.floor((topupAmount * rate) / 100);

  let budgetReserved = false;
  if (status?.referralBudgetEnabled && commissionCoins > 0) {
    const reservation = await reserveReferralBudget(commissionCoins);
    if (!reservation.allowed) {
      await writeAudit(
        "System",
        "REFERRAL_BUDGET_BLOCKED",
        referral._id.toString(),
        { commissionKS: commissionCoins },
        "Referral"
      );
      return null;
    }
    budgetReserved = reservation.reserved;
  }
  const releaseBudget = async (): Promise<void> => {
    if (budgetReserved) {
      budgetReserved = false;
      await releaseReferralBudget(commissionCoins).catch(() => {});
    }
  };

  const isFirstTopup = !referral.bonusPaid;
  const welcomeCoins = isFirstTopup
    ? (status?.referralWelcomeBonusCoins || 50) + (status?.referralWelcomeBonusKS || 200)
    : 0;
  const prevState = {
    bonusPaid: !!referral.bonusPaid,
    status: referral.status,
    completedAt: referral.completedAt || null,
    topupAmount: referral.topupAmount || null,
    refereeBonusCoins: referral.refereeBonus?.coins || 0,
  };

  // Claim-first: only the claim winner credits commission/welcome.
  let claimed: ReferralDoc | null;
  try {
    claimed = await referrals.findOneAndUpdate(
      {
        _id: referral._id,
        status: { $in: ["Pending", "Active"] },
        isFraudSuspected: false,
        "commissionHistory.txId": { $ne: topupTxId },
        ...(referral.commissionMode === "first" ? { bonusPaid: false } : {}),
      } as never,
      {
        $inc: { totalCommissionCoins: commissionCoins },
        $set: {
          bonusPaid: true,
          completedAt: referral.completedAt || new Date(),
          topupAmount: referral.topupAmount || topupAmount,
          status: referral.commissionMode === "first" ? "Completed" : "Active",
          ...(isFirstTopup ? { "refereeBonus.coins": welcomeCoins } : {}),
          updatedAt: new Date(),
        },
        $push: {
          commissionHistory: {
            topupAmount,
            commissionRate: rate,
            commissionKS: commissionCoins,
            commissionCoins,
            paidAt: new Date(),
            txId: topupTxId,
            reversed: false,
            reversedAt: null,
            reversalTxId: null,
          },
        },
      } as never,
      { returnDocument: "after" }
    );
  } catch (err) {
    await releaseBudget();
    throw err;
  }
  if (!claimed) {
    await releaseBudget();
    return null;
  }

  const rollbackClaim = async (): Promise<void> => {
    try {
      const afterPull = await referrals.findOneAndUpdate(
        { _id: referral._id, "commissionHistory.txId": topupTxId } as never,
        {
          $pull: { commissionHistory: { txId: topupTxId } },
          $inc: { totalCommissionCoins: -commissionCoins },
        } as never,
        { returnDocument: "after" }
      );
      if (!afterPull) return;
      const remaining = (afterPull.commissionHistory || []).length;
      const restore =
        remaining === 0
          ? {
              bonusPaid: prevState.bonusPaid,
              status: prevState.status,
              completedAt: prevState.completedAt,
              topupAmount: prevState.topupAmount,
              "refereeBonus.coins": prevState.refereeBonusCoins,
            }
          : {
              bonusPaid: true,
              status: referral.commissionMode === "first" ? "Completed" : "Active",
            };
      await referrals.updateOne(
        { _id: referral._id },
        { $set: { ...restore, updatedAt: new Date() } } as never
      );
    } catch (err) {
      logger.error({ err }, "referral claim rollback failed");
    }
  };

  try {
    if (commissionCoins > 0) {
      await creditCoinIdempotent(
        referrer._id,
        commissionCoins,
        `referral:commission:${topupTxId}`,
        `Referral coin commission — source ${topupTxId}`
      );
    }
    if (isFirstTopup && welcomeCoins > 0) {
      await creditCoinIdempotent(
        referee._id,
        welcomeCoins,
        `referral:welcome:${referral._id.toString()}`,
        "Welcome bonus — joined via referral"
      );
    }
  } catch (err) {
    await rollbackClaim();
    await releaseBudget();
    throw err;
  }

  await writeAudit(
    referee.telegramId,
    "REFERRAL_COMMISSION_PAID",
    referral._id.toString(),
    {
      referrerId: referrer.telegramId,
      topupAmount,
      commissionKS: commissionCoins,
      rate,
    },
    "Referral"
  );

  return {
    commissionCoins, rate, isFirstTopup, welcomeCoins,
    referrerTelegramId: referrer.telegramId,
    refereeTelegramId: referee.telegramId,
  };
}
