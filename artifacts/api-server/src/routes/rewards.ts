/**
 * Coin Rewards & Redeem Codes — mini-app routes.
 * Replicates bot RewardService logic directly against the shared MongoDB.
 *
 *   product reward → creates a coin-paid Order (amount 0, paidWith 'coin')
 *   coupon reward  → issues a personal Promo restricted to the redeemer
 *
 * Reward items cost Mental Coins (balanceCoin). Redeem codes are free.
 */
import { Router, type IRouter, type Request, type Response } from "express";
import { ObjectId } from "mongodb";
import { getCollection } from "../lib/mongodb";
import { telegramAuth, type StoreUser } from "../middlewares/telegramAuth";
import { logger } from "../lib/logger";
import { safePublicImageUrl } from "../lib/publicImageUrl";
import { sendMessage } from "../lib/telegramApi";

const router: IRouter = Router();
router.use(telegramAuth);

function asUser(req: Request): StoreUser {
  return req.storeUser as StoreUser;
}

// ── Restriction enforcement (mirrors bot PenaltyService) ─────────────────────
interface RestrictionDoc {
  _id: ObjectId;
  balanceCoin: number;
  isBlocked?: boolean;
  restrictedRights?: string[];
  restrictedUntil?: Date | null;
}

// Expired time-based restriction lifts specific rights; 'all'/isBlocked stay.
function isRestricted(u: RestrictionDoc, right: string, now = new Date()): boolean {
  if (u.isBlocked) return true;
  const rights = u.restrictedRights ?? [];
  if (rights.includes("all")) return true;
  if (u.restrictedUntil && now >= new Date(u.restrictedUntil)) return false;
  return rights.includes(right);
}

async function loadFreshUser(userId: ObjectId): Promise<RestrictionDoc | null> {
  const users = await getCollection<RestrictionDoc>("users");
  return users.findOne({ _id: userId });
}

// Returns true when the request may proceed; otherwise sends 403/404.
async function enforceRewardsRight(
  userId: ObjectId, res: Response
): Promise<RestrictionDoc | null> {
  const fresh = await loadFreshUser(userId);
  if (!fresh) {
    res.status(404).json({ error: "User not found" });
    return null;
  }
  if (isRestricted(fresh, "rewards")) {
    res.status(403).json({ error: "restricted", right: "rewards" });
    return null;
  }
  return fresh;
}

function escapeHtml(text: string): string {
  return text.replace(/&/g, "&amp;").replace(/</g, "&lt;").replace(/>/g, "&gt;");
}

// Best-effort admin notification for a product redemption order, via the
// existing Telegram API client + ADMIN_ID (same mechanism store.ts uses).
// Never blocks or fails the redemption itself.
async function notifyAdminProductRedemption(opts: {
  telegramId: number;
  productName: string;
  shortId: string;
  source: string;
  coinCost: number;
}): Promise<void> {
  const raw = process.env["ADMIN_ID"];
  const adminId = raw ? Number(raw) : NaN;
  if (!Number.isFinite(adminId)) {
    logger.warn("ADMIN_ID not configured — reward product redemption not notified to admin");
    return;
  }
  const text =
    `🎁 <b>Reward product redemption</b>\n\n` +
    `📦 ${escapeHtml(opts.productName)}\n` +
    `🧾 Order: <code>${escapeHtml(opts.shortId)}</code> (Pending)\n` +
    `👤 User: <code>${opts.telegramId}</code>\n` +
    `🪙 Coin cost: ${opts.coinCost} MC\n` +
    `🔖 Source: ${escapeHtml(opts.source)}`;
  await sendMessage(adminId, text, "HTML").catch((err) =>
    logger.warn({ err }, "admin reward-redemption notification failed")
  );
}

// ── Types ─────────────────────────────────────────────────────────────────────
type RewardType = "product" | "coupon";
type DiscountType = "Flat" | "Percentage";

interface CheckoutField {
  key: string;
  label: string;
  fieldType?: string;
  required?: boolean;
  placeholder?: string;
  sortOrder?: number;
}

interface ProductDoc {
  _id: ObjectId;
  name: string;
  productType?: string;
  category?: string;
  catalogId?: ObjectId | null;
  checkoutFieldsOverride?: CheckoutField[] | null;
  stockCount?: number;
  isActive?: boolean;
  status?: string;
}

interface CatalogDoc {
  _id: ObjectId;
  checkoutFields?: CheckoutField[];
  parentCategory?: ObjectId | null;
}

interface RewardItemDoc {
  _id: ObjectId;
  name: string;
  description?: string;
  imageUrl?: string | null;
  coinPrice: number;
  rewardType: RewardType;
  productId?: ObjectId | null;
  couponDiscountType?: DiscountType | null;
  couponValue?: number | null;
  couponMinOrder?: number;
  couponExpiryDays?: number | null;
  stockCount?: number;
  perUserLimit?: number;
  redeemCount?: number;
  redeemedBy?: { userId: ObjectId; at: Date; entryId?: string }[];
  status?: string;
  sortOrder?: number;
}

interface RedeemCodeDoc {
  _id: ObjectId;
  code: string;
  description?: string;
  rewardType: RewardType;
  productId?: ObjectId | null;
  couponDiscountType?: DiscountType | null;
  couponValue?: number | null;
  couponMinOrder?: number;
  couponExpiryDays?: number | null;
  maxUses?: number | null;
  currentUses?: number;
  perUserLimit?: number;
  expiryDate?: Date | null;
  usedBy?: { userId: ObjectId; at: Date; entryId?: string }[];
  isActive?: boolean;
  status?: string;
}

interface PromoDoc {
  _id: ObjectId;
  code: string;
  discountType: DiscountType;
  value: number;
  maxUses?: number | null;
  currentUses?: number;
  expiryDate?: Date | null;
  minOrderAmount?: number;
  restrictedToUserId?: ObjectId | null;
  isActive?: boolean;
  createdBy?: number | null;
  description?: string;
  createdAt?: Date;
  updatedAt?: Date;
}

interface CheckoutValue {
  key: string;
  label: string;
  value: string;
}

// ── Helpers ───────────────────────────────────────────────────────────────────
const ZONE_REQUIRED = ["mobile legends", "ml", "moonton"];
function needsZone(gameName = ""): boolean {
  return ZONE_REQUIRED.some((g) => gameName.toLowerCase().includes(g));
}

async function resolveCheckoutFields(product: ProductDoc): Promise<CheckoutField[]> {
  if (Array.isArray(product.checkoutFieldsOverride)) {
    return product.checkoutFieldsOverride
      .slice()
      .sort((a, b) => (a.sortOrder || 0) - (b.sortOrder || 0));
  }
  if (product.catalogId) {
    const catalogs = await getCollection<CatalogDoc>("catalogs");
    const catalog = await catalogs.findOne({ _id: product.catalogId });
    if (catalog?.checkoutFields?.length) {
      return catalog.checkoutFields.slice().sort((a, b) => (a.sortOrder || 0) - (b.sortOrder || 0));
    }
    if (catalog?.parentCategory) {
      const parent = await catalogs.findOne({ _id: catalog.parentCategory });
      if (parent?.checkoutFields?.length) {
        return parent.checkoutFields.slice().sort((a, b) => (a.sortOrder || 0) - (b.sortOrder || 0));
      }
    }
  }
  if (product.productType === "DirectTopup") {
    return [
      { key: "game_id", label: "Game ID", fieldType: "text", required: true, placeholder: "Enter your Player ID" },
      ...(needsZone(product.category || product.name)
        ? [{ key: "zone_id", label: "Server ID", fieldType: "number", required: true, placeholder: "Your Server / Zone ID" }]
        : []),
    ];
  }
  return [];
}

function productInStock(p: ProductDoc): boolean {
  return p.stockCount === -1 || (typeof p.stockCount === "number" ? p.stockCount > 0 : true);
}
function productAvailable(p: ProductDoc | null): p is ProductDoc {
  return !!p && p.isActive !== false && p.status !== "hidden" && p.status !== "coming_soon" && p.status !== "out_of_stock";
}

function couponSummary(d: { couponDiscountType?: DiscountType | null; couponValue?: number | null; couponMinOrder?: number }) {
  return {
    discountType: d.couponDiscountType ?? null,
    value: d.couponValue ?? null,
    minOrder: d.couponMinOrder ?? 0,
  };
}

async function uniqueCouponCode(): Promise<string> {
  const promos = await getCollection<PromoDoc>("promos");
  for (let i = 0; i < 12; i++) {
    const code = "RW" + Math.random().toString(36).slice(2, 8).toUpperCase();
    if (!(await promos.findOne({ code }))) return code;
  }
  throw new Error("Could not generate a unique coupon code");
}

async function debitCoins(
  userId: ObjectId, cost: number, note: string, txId?: string
): Promise<number> {
  const users = await getCollection<{ _id: ObjectId; balanceCoin: number }>("users");
  const debited = await users.findOneAndUpdate(
    { _id: userId, balanceCoin: { $gte: cost } },
    { $inc: { balanceCoin: -cost } },
    { returnDocument: "after" }
  );
  if (!debited) throw new Error("Not enough Mental Coins.");
  const now = new Date();
  const txs = await getCollection<Record<string, unknown>>("transactions");
  try {
    await txs.insertOne({
      _id: new ObjectId(), userId, type: "Debit", wallet: "Coin",
      amount: -cost,
      // Derived from the atomic debit result, never a stale pre-read.
      balanceBefore: debited.balanceCoin + cost,
      balanceAfter: debited.balanceCoin,
      status: "Completed", note, ...(txId ? { txId } : {}),
      createdAt: now, timestamp: now,
    });
  } catch (err) {
    await users.updateOne({ _id: userId }, { $inc: { balanceCoin: cost } }).catch(() => {});
    throw err;
  }
  return debited.balanceCoin;
}

async function creditCoins(
  userId: ObjectId, amount: number, note: string, txId?: string
): Promise<number> {
  const users = await getCollection<{ _id: ObjectId; balanceCoin: number }>("users");
  const after = await users.findOneAndUpdate(
    { _id: userId }, { $inc: { balanceCoin: amount } }, { returnDocument: "after" }
  );
  if (!after) throw new Error("User not found");
  const now = new Date();
  const txs = await getCollection<Record<string, unknown>>("transactions");
  try {
    await txs.insertOne({
      _id: new ObjectId(), userId, type: "Refund", wallet: "Coin",
      amount, balanceBefore: after.balanceCoin - amount,
      balanceAfter: after.balanceCoin, status: "Completed", note,
      ...(txId ? { txId } : {}), createdAt: now, timestamp: now,
    });
  } catch (err) {
    await users.updateOne({ _id: userId }, { $inc: { balanceCoin: -amount } }).catch(() => {});
    throw err;
  }
  return after.balanceCoin;
}

async function issuePersonalCoupon(
  userId: ObjectId,
  spec: { discountType: DiscountType; value: number; minOrder?: number; expiryDays?: number | null },
  source: string
): Promise<PromoDoc> {
  if (!["Flat", "Percentage"].includes(spec.discountType)) throw new Error("Invalid coupon discount type");
  if (!(spec.value > 0)) throw new Error("Coupon value must be positive");
  const code = await uniqueCouponCode();
  const now = new Date();
  const doc: PromoDoc = {
    _id: new ObjectId(),
    code,
    discountType: spec.discountType,
    value: spec.value,
    maxUses: 1,
    currentUses: 0,
    expiryDate: spec.expiryDays ? new Date(Date.now() + spec.expiryDays * 86400000) : null,
    minOrderAmount: spec.minOrder || 0,
    restrictedToUserId: userId,
    isActive: true,
    createdBy: null,
    description: `Reward coupon (${source})`,
    createdAt: now,
    updatedAt: now,
  };
  const promos = await getCollection<PromoDoc>("promos");
  await promos.insertOne(doc);
  return doc;
}

async function createRedemptionOrder(
  userId: ObjectId, product: ProductDoc, checkoutData: CheckoutValue[], coinCost: number, source: string
): Promise<{ _id: ObjectId; shortId: string }> {
  const products = await getCollection<ProductDoc>("products");
  const orderId = new ObjectId();
  let stockReserved = false;
  let coinDebited = false;

  try {
    // Only a finite numeric stock is reserved; -1/missing means unlimited.
    if (typeof product.stockCount === "number" && product.stockCount !== -1) {
      const reserved = await products.updateOne(
        {
          _id: product._id,
          isActive: { $ne: false },
          status: { $nin: ["hidden"] },
          stockCount: { $gte: 1 },
        } as never,
        { $inc: { stockCount: -1 } },
      );
      if (reserved.modifiedCount !== 1) throw new Error("Product is out of stock");
      stockReserved = true;
    }

    if (coinCost > 0) {
      await debitCoins(
        userId, coinCost, `Coin reward: ${product.name}`,
        `coin-reward:${orderId.toString()}`
      );
      coinDebited = true;
    }

    const now = new Date();
    const orders = await getCollection<Record<string, unknown>>("orders");
    await orders.insertOne({
      _id: orderId,
      userId,
      productId: product._id,
      productType: product.productType,
      amount: 0,
      originalAmount: 0,
      quantity: 1,
      paidWith: "coin",
      coinCost,
      rewardSource: source,
      catalogId: product.catalogId ?? null,
      checkoutData,
      status: "Pending",
      statusHistory: [{ status: "Pending", at: now, note: `Coin redemption (${coinCost} MC)` }],
      timestamp: now,
      createdAt: now,
      updatedAt: now,
    });
    stockReserved = false;
    coinDebited = false;
    return { _id: orderId, shortId: orderId.toString().slice(-8).toUpperCase() };
  } catch (err) {
    if (stockReserved) {
      await products.updateOne({ _id: product._id }, { $inc: { stockCount: 1 } }).catch(() => {});
    }
    if (coinDebited) {
      await creditCoins(
        userId, coinCost, "Reward redemption failed — coin refund",
        `coin-reward-refund:${orderId.toString()}`
      ).catch(() => {});
    }
    throw err;
  }
}

function userCount(list: { userId: ObjectId }[] | undefined, userId: ObjectId): number {
  if (!list) return 0;
  return list.filter((e) => e.userId?.toString() === userId.toString()).length;
}

// ── GET /rewards/items — active coin-reward catalog ─────────────────────────────
router.get("/items", async (req: Request, res: Response) => {
  const u = asUser(req);
  const items = await getCollection<RewardItemDoc>("rewarditems");
  const products = await getCollection<ProductDoc>("products");

  const list = await items.find({ status: "active" }).sort({ sortOrder: 1, createdAt: -1 }).toArray();

  const out = await Promise.all(
    list.map(async (it) => {
      const inStock = it.stockCount === -1 || (typeof it.stockCount === "number" ? it.stockCount > 0 : true);
      const alreadyRedeemed = userCount(it.redeemedBy, u._id);
      const perUserLimit = it.perUserLimit ?? 0;
      let productName: string | null = null;
      let fields: CheckoutField[] = [];
      if (it.rewardType === "product" && it.productId) {
        const p = await products.findOne({ _id: it.productId });
        productName = p?.name ?? null;
        if (p) fields = await resolveCheckoutFields(p);
      }
      return {
        id: it._id.toString(),
        name: it.name,
        description: it.description ?? "",
        imageUrl: safePublicImageUrl(it.imageUrl),
        coinPrice: it.coinPrice,
        rewardType: it.rewardType,
        productName,
        coupon: it.rewardType === "coupon" ? couponSummary(it) : null,
        checkoutFields: fields.map((f) => ({
          key: f.key, label: f.label, fieldType: f.fieldType ?? "text",
          required: f.required !== false, placeholder: f.placeholder ?? "",
        })),
        stockCount: it.stockCount ?? -1,
        perUserLimit,
        redeemedByUser: alreadyRedeemed,
        canRedeem: inStock && (perUserLimit === 0 || alreadyRedeemed < perUserLimit) && u.balanceCoin >= it.coinPrice,
      };
    })
  );

  res.json({ coinBalance: u.balanceCoin, items: out });
});

// ── POST /rewards/items/:id/redeem ──────────────────────────────────────────────
// Reserve-first: one atomic conditional update claims status/stock/per-user
// limit and records the redemption entry BEFORE coins move or a coupon/order
// is created. Any later failure rolls the reservation back (only the entry
// this request added, identified by entryId).
async function reserveRewardItem(
  itemId: ObjectId, userId: ObjectId, entryId: string
): Promise<RewardItemDoc | null> {
  const items = await getCollection<RewardItemDoc>("rewarditems");
  const now = new Date();
  const userEntryCount = {
    $size: {
      $filter: {
        input: { $ifNull: ["$redeemedBy", []] },
        as: "e",
        cond: { $eq: ["$$e.userId", userId] },
      },
    },
  };
  const reserved = await items.findOneAndUpdate(
    {
      _id: itemId,
      status: "active",
      $expr: {
        $and: [
          // stock: -1/missing = unlimited, otherwise must be > 0
          {
            $or: [
              { $eq: [{ $ifNull: ["$stockCount", -1] }, -1] },
              { $gt: ["$stockCount", 0] },
            ],
          },
          // per-user limit: 0/missing = unlimited, otherwise count < limit
          {
            $or: [
              { $eq: [{ $ifNull: ["$perUserLimit", 0] }, 0] },
              { $lt: [userEntryCount, "$perUserLimit"] },
            ],
          },
        ],
      },
    } as never,
    [
      {
        $set: {
          redeemCount: { $add: [{ $ifNull: ["$redeemCount", 0] }, 1] },
          stockCount: {
            $cond: [
              { $eq: [{ $ifNull: ["$stockCount", -1] }, -1] },
              "$stockCount",
              { $subtract: ["$stockCount", 1] },
            ],
          },
          redeemedBy: {
            $concatArrays: [
              { $ifNull: ["$redeemedBy", []] },
              [{ userId, at: now, entryId }],
            ],
          },
        },
      },
    ] as never,
    { returnDocument: "after" }
  );
  return reserved;
}

async function rollbackRewardItemReservation(
  itemId: ObjectId, entryId: string
): Promise<void> {
  const items = await getCollection<RewardItemDoc>("rewarditems");
  await items.updateOne(
    { _id: itemId } as never,
    [
      {
        $set: {
          redeemCount: {
            $max: [0, { $subtract: [{ $ifNull: ["$redeemCount", 0] }, 1] }],
          },
          stockCount: {
            $cond: [
              { $eq: [{ $ifNull: ["$stockCount", -1] }, -1] },
              "$stockCount",
              { $add: ["$stockCount", 1] },
            ],
          },
          redeemedBy: {
            $filter: {
              input: { $ifNull: ["$redeemedBy", []] },
              as: "e",
              cond: { $ne: ["$$e.entryId", entryId] },
            },
          },
        },
      },
    ] as never
  );
}

router.post("/items/:id/redeem", async (req: Request, res: Response) => {
  const u = asUser(req);
  const idParam = String(req.params["id"] ?? "");
  if (!idParam || !ObjectId.isValid(idParam)) return res.status(400).json({ error: "Invalid reward id" });

  const freshUser = await enforceRewardsRight(u._id, res);
  if (!freshUser) return;

  const items = await getCollection<RewardItemDoc>("rewarditems");
  const item = await items.findOne({ _id: new ObjectId(idParam) });
  if (!item) return res.status(404).json({ error: "Reward not found." });

  // Validate everything that can fail cheaply BEFORE reserving, so a bad
  // submission never burns stock or a per-user slot.
  const inStock = item.stockCount === -1 || (typeof item.stockCount === "number" ? item.stockCount > 0 : true);
  if (item.status !== "active" || !inStock) return res.status(409).json({ error: "This reward is not available right now." });
  const perUserLimit = item.perUserLimit ?? 0;
  if (perUserLimit > 0 && userCount(item.redeemedBy, u._id) >= perUserLimit) {
    return res.status(409).json({ error: "You have reached the redemption limit for this reward." });
  }
  if (freshUser.balanceCoin < item.coinPrice) {
    return res.status(402).json({ error: "not_enough_coins", needed: item.coinPrice, balance: freshUser.balanceCoin });
  }

  let product: ProductDoc | null = null;
  let checkoutValues: CheckoutValue[] = [];
  if (item.rewardType === "coupon") {
    if (!item.couponDiscountType || !item.couponValue) return res.status(500).json({ error: "Reward is misconfigured." });
  } else {
    if (!item.productId) return res.status(500).json({ error: "Reward is misconfigured." });
    const products = await getCollection<ProductDoc>("products");
    product = await products.findOne({ _id: item.productId });
    if (!productAvailable(product)) return res.status(409).json({ error: "The linked product is no longer available." });
    if (!productInStock(product)) return res.status(409).json({ error: "The linked product is out of stock." });
    const fields = await resolveCheckoutFields(product);
    const collected = collectCheckout(fields, req.body);
    if (collected.error) return res.status(400).json({ error: collected.error });
    checkoutValues = collected.values;
  }

  const entryId = new ObjectId().toString();
  const reserved = await reserveRewardItem(item._id, u._id, entryId);
  if (!reserved) {
    // Lost a race: report the now-current reason.
    const current = await items.findOne({ _id: item._id });
    if (!current) return res.status(404).json({ error: "Reward not found." });
    if (
      (current.perUserLimit ?? 0) > 0 &&
      userCount(current.redeemedBy, u._id) >= (current.perUserLimit ?? 0)
    ) {
      return res.status(409).json({ error: "You have reached the redemption limit for this reward." });
    }
    return res.status(409).json({ error: "This reward is not available right now." });
  }

  try {
    if (item.rewardType === "coupon") {
      const newBal = item.coinPrice > 0
        ? await debitCoins(u._id, item.coinPrice, `Coin reward: ${item.name}`, `reward-item:${entryId}`)
        : freshUser.balanceCoin;
      let promo: PromoDoc;
      try {
        promo = await issuePersonalCoupon(
          u._id,
          { discountType: item.couponDiscountType!, value: item.couponValue!, minOrder: item.couponMinOrder ?? 0, expiryDays: item.couponExpiryDays ?? null },
          "reward_item"
        );
      } catch (e) {
        if (item.coinPrice > 0) {
          await creditCoins(u._id, item.coinPrice, "Reward coupon failed — coin refund", `reward-item-refund:${entryId}`).catch(() => {});
        }
        throw e;
      }
      return res.json({
        type: "coupon",
        coupon: { code: promo.code, discountType: promo.discountType, value: promo.value, minOrderAmount: promo.minOrderAmount ?? 0, expiryDate: promo.expiryDate ?? null },
        newBalanceCoin: newBal,
      });
    }

    const order = await createRedemptionOrder(u._id, product!, checkoutValues, item.coinPrice, "reward_item");
    await notifyAdminProductRedemption({
      telegramId: u.telegramId, productName: product!.name,
      shortId: order.shortId, source: "reward_item", coinCost: item.coinPrice,
    });
    const afterUser = await loadFreshUser(u._id);
    return res.json({
      type: "product",
      order: { id: order._id.toString(), shortId: order.shortId, productName: product!.name, status: "Pending" },
      newBalanceCoin: afterUser?.balanceCoin ?? freshUser.balanceCoin - item.coinPrice,
    });
  } catch (err) {
    await rollbackRewardItemReservation(item._id, entryId).catch((e) =>
      logger.error({ err: e }, "reward item reservation rollback failed")
    );
    logger.error({ err }, "reward item redeem failed");
    const message = (err as Error).message || "Redemption failed.";
    if (message === "Not enough Mental Coins.") {
      const current = await loadFreshUser(u._id);
      return res.status(402).json({
        error: "not_enough_coins", needed: item.coinPrice,
        balance: current?.balanceCoin ?? freshUser.balanceCoin,
      });
    }
    if (message === "Product is out of stock") {
      return res.status(409).json({ error: "The linked product is out of stock." });
    }
    // Generic outward error; internal detail stays in logs.
    return res.status(500).json({ error: "Redemption failed." });
  }
});

// ── GET /rewards/codes/:code/preview ────────────────────────────────────────────
router.get("/codes/:code/preview", async (req: Request, res: Response) => {
  const u = asUser(req);
  if (!(await enforceRewardsRight(u._id, res))) return;
  const raw = String(req.params["code"] ?? "").toUpperCase().trim();
  if (!raw) return res.status(400).json({ error: "Enter a code." });

  const codes = await getCollection<RedeemCodeDoc>("redeemcodes");
  const code = await codes.findOne({ code: raw });
  if (!code) return res.status(404).json({ error: "Invalid redeem code." });
  if (!codeValid(code)) return res.status(409).json({ error: "This code has expired or is no longer active." });
  if (codePerUserLimit(code) > 0 && userCount(code.usedBy, u._id) >= codePerUserLimit(code)) {
    return res.status(409).json({ error: "You have already redeemed this code." });
  }

  let productName: string | null = null;
  let fields: CheckoutField[] = [];
  if (code.rewardType === "product" && code.productId) {
    const products = await getCollection<ProductDoc>("products");
    const p = await products.findOne({ _id: code.productId });
    if (!productAvailable(p)) return res.status(409).json({ error: "The linked product is no longer available." });
    if (!productInStock(p)) return res.status(409).json({ error: "The linked product is out of stock." });
    productName = p.name;
    fields = await resolveCheckoutFields(p);
  }

  return res.json({
    code: code.code,
    description: code.description ?? "",
    rewardType: code.rewardType,
    productName,
    coupon: code.rewardType === "coupon" ? couponSummary(code) : null,
    checkoutFields: fields.map((f) => ({
      key: f.key, label: f.label, fieldType: f.fieldType ?? "text",
      required: f.required !== false, placeholder: f.placeholder ?? "",
    })),
  });
});

// ── POST /rewards/codes/redeem — body { code, ...fields } ────────────────────────
router.post("/codes/redeem", async (req: Request, res: Response) => {
  const u = asUser(req);
  if (!(await enforceRewardsRight(u._id, res))) return;
  const raw = String((req.body as { code?: string }).code ?? "").toUpperCase().trim();
  if (!raw) return res.status(400).json({ error: "Enter a code." });

  const codes = await getCollection<RedeemCodeDoc>("redeemcodes");
  const code = await codes.findOne({ code: raw });
  if (!code) return res.status(404).json({ error: "Invalid redeem code." });
  if (!codeValid(code)) return res.status(409).json({ error: "This code has expired or is no longer active." });
  if (codePerUserLimit(code) > 0 && userCount(code.usedBy, u._id) >= codePerUserLimit(code)) {
    return res.status(409).json({ error: "You have already redeemed this code." });
  }

  // Validate any required product fields BEFORE consuming the code so a bad
  // submission never burns a use.
  let product: ProductDoc | null = null;
  let checkoutValues: CheckoutValue[] = [];
  if (code.rewardType === "product") {
    if (!code.productId) return res.status(500).json({ error: "Code is misconfigured." });
    const products = await getCollection<ProductDoc>("products");
    product = await products.findOne({ _id: code.productId });
    if (!productAvailable(product)) return res.status(409).json({ error: "The linked product is no longer available." });
    if (!productInStock(product)) return res.status(409).json({ error: "The linked product is out of stock." });
    const fields = await resolveCheckoutFields(product);
    const collected = collectCheckout(fields, req.body);
    if (collected.error) return res.status(400).json({ error: collected.error });
    checkoutValues = collected.values;
  } else if (!code.couponDiscountType || !code.couponValue) {
    return res.status(500).json({ error: "Code is misconfigured." });
  }

  // Atomically consume one use (guards isActive/expiry/maxUses/per-user in the
  // filter itself) so concurrent requests can never over-redeem a free code.
  const entryId = await tryConsumeCode(code, u._id);
  if (!entryId) return res.status(409).json({ error: "This code has expired or is no longer available." });

  try {
    if (code.rewardType === "coupon") {
      const promo = await issuePersonalCoupon(
        u._id,
        { discountType: code.couponDiscountType!, value: code.couponValue!, minOrder: code.couponMinOrder ?? 0, expiryDays: code.couponExpiryDays ?? null },
        "redeem_code"
      );
      return res.json({
        type: "coupon",
        coupon: { code: promo.code, discountType: promo.discountType, value: promo.value, minOrderAmount: promo.minOrderAmount ?? 0, expiryDate: promo.expiryDate ?? null },
      });
    }

    const order = await createRedemptionOrder(u._id, product!, checkoutValues, 0, "redeem_code");
    await notifyAdminProductRedemption({
      telegramId: u.telegramId, productName: product!.name,
      shortId: order.shortId, source: "redeem_code", coinCost: 0,
    });
    return res.json({
      type: "product",
      order: { id: order._id.toString(), shortId: order.shortId, productName: product!.name, status: "Pending" },
    });
  } catch (err) {
    await rollbackCodeUse(code, entryId).catch(() => {});
    logger.error({ err }, "redeem code failed");
    return res.status(500).json({ error: "Redemption failed." });
  }
});

function codeValid(c: RedeemCodeDoc): boolean {
  if (c.isActive === false) return false;
  if (c.status === "hidden" || c.status === "inactive") return false;
  if (c.expiryDate && new Date() > new Date(c.expiryDate)) return false;
  if (c.maxUses !== null && c.maxUses !== undefined && (c.currentUses ?? 0) >= c.maxUses) return false;
  return true;
}

// perUserLimit: missing defaults to 1; 0 (or negative) means unlimited;
// any positive value is enforced atomically in tryConsumeCode.
function codePerUserLimit(c: RedeemCodeDoc): number {
  const limit = c.perUserLimit ?? 1;
  return limit > 0 ? limit : 0;
}

/**
 * Atomically reserve one use of a redeem code. Returns the unique entryId
 * recorded for this use, or null when the code is inactive/hidden, expired,
 * exhausted, or this user already hit the per-user limit — all enforced in
 * the filter itself so simultaneous requests can never over-redeem.
 */
async function tryConsumeCode(code: RedeemCodeDoc, userId: ObjectId): Promise<string | null> {
  const codes = await getCollection<RedeemCodeDoc>("redeemcodes");
  const now = new Date();
  const entryId = new ObjectId().toString();
  const userEntryCount = {
    $size: {
      $filter: {
        input: { $ifNull: ["$usedBy", []] },
        as: "e",
        cond: { $eq: ["$$e.userId", userId] },
      },
    },
  };
  const updated = await codes.findOneAndUpdate(
    {
      _id: code._id,
      isActive: { $ne: false },
      status: { $nin: ["hidden", "inactive"] },
      $or: [{ expiryDate: null }, { expiryDate: { $exists: false } }, { expiryDate: { $gt: now } }],
      $expr: {
        $and: [
          {
            $or: [
              { $eq: [{ $ifNull: ["$maxUses", null] }, null] },
              { $lt: [{ $ifNull: ["$currentUses", 0] }, "$maxUses"] },
            ],
          },
          // Re-read the limit from the document itself so an admin edit
          // between preview and redeem is honored; 0/missing = unlimited
          // only when the stored value says so (missing defaults to 1,
          // matching codePerUserLimit via the $ifNull below).
          {
            $or: [
              { $lte: [{ $ifNull: ["$perUserLimit", 1] }, 0] },
              { $lt: [userEntryCount, { $ifNull: ["$perUserLimit", 1] }] },
            ],
          },
        ],
      },
    } as never,
    { $inc: { currentUses: 1 }, $push: { usedBy: { userId, at: now, entryId } } } as never,
    { returnDocument: "after" }
  );
  return updated ? entryId : null;
}

// Pull only the entry this request added (by entryId), never every entry
// belonging to the user.
async function rollbackCodeUse(code: RedeemCodeDoc, entryId: string): Promise<void> {
  const codes = await getCollection<RedeemCodeDoc>("redeemcodes");
  await codes.updateOne(
    { _id: code._id } as never,
    [
      {
        $set: {
          currentUses: {
            $max: [0, { $subtract: [{ $ifNull: ["$currentUses", 0] }, 1] }],
          },
          usedBy: {
            $filter: {
              input: { $ifNull: ["$usedBy", []] },
              as: "e",
              cond: { $ne: ["$$e.entryId", entryId] },
            },
          },
        },
      },
    ] as never
  );
}

function collectCheckout(
  fields: CheckoutField[], body: unknown
): { values: CheckoutValue[]; error?: string } {
  const b = (body ?? {}) as Record<string, unknown>;
  const incoming = (b["checkoutData"] && typeof b["checkoutData"] === "object")
    ? (b["checkoutData"] as Record<string, unknown>)
    : b;
  const values: CheckoutValue[] = [];
  for (const f of fields) {
    const rawVal = incoming[f.key];
    const val = rawVal === undefined || rawVal === null ? "" : String(rawVal).trim();
    if (f.required !== false && !val) return { values, error: `Missing required field: ${f.label}` };
    if (f.fieldType === "number" && val && isNaN(Number(val))) return { values, error: `${f.label} must be a number` };
    if (val) values.push({ key: f.key, label: f.label, value: val });
  }
  return { values };
}

export default router;
