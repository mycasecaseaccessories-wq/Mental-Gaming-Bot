import { Router } from "express";
import suppliersRouter from "./suppliers";
import adminProductsRouter from "./adminProducts";
import { PRODUCT_SOURCES, PRODUCT_CLASSES, resolveProductSource, buildVariantStockRestore } from "../../../../lib/product-core/index.js";
import type { Request, Response, NextFunction } from "express";
import { ObjectId } from "mongodb";
import { getCollection } from "../lib/mongodb";
import { telegramAuth } from "../middlewares/telegramAuth";
import { adminProductServiceAuth } from "../middlewares/adminProductServiceAuth";
import adminPortalAssetsRouter from "./adminPortalAssets";
import { logger } from "../lib/logger";
import { fetchTelegramFile, sendMessage } from "../lib/telegramApi";
import {
  calcCoinBonus,
  creditCoinIdempotent,
  grantTopupCoupon,
  happyHourBonusMC,
  processTopupCommission,
} from "../lib/topupRewards";

const router = Router();
export const adminProductPortalRouter = Router();

// ── Types ────────────────────────────────────────────────────────────────────

interface AdminDoc {
  _id: ObjectId;
  telegramId: number;
  role: string;
  isActive: boolean;
}

interface UserDoc {
  _id: ObjectId;
  telegramId: number;
  username?: string | null;
  first_name?: string | null;
  firstName?: string | null;
  balanceKS: number;
  balanceCoin: number;
  totalDeposited: number;
  membershipTier: "Silver" | "Gold" | "Platinum";
  warningsCount?: number;
  restrictedRights?: string[];
  isBlocked?: boolean;
  createdAt?: Date;
  joinDate?: Date;
}

interface TxDoc {
  _id: ObjectId;
  userId: ObjectId;
  type: string;
  amount: number;
  txId?: string | null;
  status: string;
  paymentMethod?: string | null;
  screenshotUrl?: string | null;
  screenshotHash?: string | null;
  note?: string | null;
  rejectionReason?: string | null;
  processedBy?: number | null;
  balanceAfter?: number | null;
  balanceBefore?: number | null;
  timestamp: Date;
}

interface OrderDoc {
  _id: ObjectId;
  userId: ObjectId;
  status: string;
  productName?: string | null;
  productType?: string | null;
  gameId?: string | null;
  zoneId?: string | null;
  checkoutData?: Array<{ key: string; label: string; value: string }>;
  totalKS?: number | null;
  shortId?: string | null;
  trackingMsgId?: number | null;
  statusHistory?: Array<{ status: string; at: Date; byAdminId?: number; note?: string }>;
  timestamp: Date;
}

interface ProductAdminDoc {
  _id: ObjectId;
  productSource?: string;
  productClass?: string | null;
  name: string;
  category: string;
  region: string;
  productType: "DirectTopup" | "DigitalCode";
  finalPrice: number;
  flashSalePrice?: number | null;
  flashSaleStart?: Date | null;
  flashSaleEnd?: Date | null;
  stockCount: number;
  isActive: boolean;
  status?: "active" | "out_of_stock" | "coming_soon" | "hidden";
  imageUrl?: string | null;
  description?: string;
  catalogId?: ObjectId | null;
  sortOrder?: number;
  accountSource?: string;
  planDuration?: string;
  accountType?: string;
  warrantyDays?: number;
  warrantyNote?: string;
  waitingTime?: string;
}

// ── Admin auth middleware ─────────────────────────────────────────────────────

// Role hierarchy mirrors the bot (AdminService): OWNER > ADMIN = MANAGER >
// STAFF = SUPPORT. adminAuth attaches the role; requireManager gates every
// route the bot restricts to MANAGER+ so the Mini App API cannot be used by
// STAFF/SUPPORT admins to bypass bot-side finance/store/users permissions.
const ADMIN_ROLE_LEVEL: Record<string, number> = {
  OWNER: 3, ADMIN: 2, MANAGER: 2, STAFF: 1, SUPPORT: 1,
};

type AdminRequest = Request & { adminRole?: string };

function adminRoleOf(req: Request): string {
  return (req as AdminRequest).adminRole ?? "";
}

function isManagerRole(role: string): boolean {
  return (ADMIN_ROLE_LEVEL[role.toUpperCase()] ?? 0) >= ADMIN_ROLE_LEVEL["MANAGER"]!;
}

async function adminAuth(req: Request, res: Response, next: NextFunction) {
  if (!req.tgUser) {
    res.status(401).json({ error: "Unauthorized" });
    return;
  }
  const tid = req.tgUser.id;
  const rawAdminId = process.env["ADMIN_ID"];
  if (rawAdminId && Number(rawAdminId) === tid) {
    (req as AdminRequest).adminRole = "OWNER";
    return next();
  }
  try {
    const admins = await getCollection<AdminDoc>("admins");
    const rec = await admins.findOne({ telegramId: tid, isActive: true });
    if (rec) {
      (req as AdminRequest).adminRole = String(rec.role ?? "STAFF").toUpperCase();
      return next();
    }
  } catch (err) {
    logger.error({ err }, "adminAuth DB error");
  }
  res.status(403).json({ error: "Forbidden" });
}

function requireManager(req: Request, res: Response, next: NextFunction) {
  if (!isManagerRole(adminRoleOf(req))) {
    res.status(403).json({ error: "Forbidden: manager role required" });
    return;
  }
  return next();
}

// Crown-jewel operations (payment gateway control, financial export) are
// OWNER-only, matching the bot's ownerOnly() gates for /export,
// /setbackupchan and /setminiappurl. MANAGER/ADMIN must not reach them
// through the Mini App API either.
function requireOwner(req: Request, res: Response, next: NextFunction) {
  if (adminRoleOf(req).toUpperCase() !== "OWNER") {
    res.status(403).json({ error: "Forbidden: owner role required" });
    return;
  }
  return next();
}

// ── Helpers ───────────────────────────────────────────────────────────────────

/** Parse a positive page number; invalid input falls back to 1 (never NaN). */
function pageOf(req: Request): number {
  const n = parseInt(String(req.query["page"] ?? "1"), 10);
  return Number.isFinite(n) && n >= 1 ? n : 1;
}

/** Validate an :id route param as an ObjectId, responding 400 when invalid. */
function objectIdParam(req: Request, res: Response): ObjectId | null {
  const id = String(req.params["id"] ?? "");
  if (!ObjectId.isValid(id)) {
    res.status(400).json({ error: "Invalid id" });
    return null;
  }
  return new ObjectId(id);
}


function calcTier(totalDeposited: number): "Silver" | "Gold" | "Platinum" {
  if (totalDeposited >= 2_000_000) return "Platinum";
  if (totalDeposited >= 500_000) return "Gold";
  return "Silver";
}

// ── Routes ────────────────────────────────────────────────────────────────────

// GET /store/admin/me
router.get("/admin/me", telegramAuth, adminAuth, async (req, res) => {
  const tid = req.tgUser!.id;
  const rawAdminId = process.env["ADMIN_ID"];
  if (rawAdminId && Number(rawAdminId) === tid) {
    res.json({ isAdmin: true, role: "Owner" });
    return;
  }
  const admins = await getCollection<AdminDoc>("admins");
  const rec = await admins.findOne({ telegramId: tid, isActive: true });
  res.json({ isAdmin: true, role: rec?.role ?? "Staff" });
});

// GET /store/admin/summary
router.get("/admin/summary", telegramAuth, adminAuth, requireManager, async (_req, res) => {
  try {
    const orders = await getCollection<OrderDoc>("orders");
    const txs = await getCollection<TxDoc>("transactions");
    const users = await getCollection<UserDoc>("users");
    const startOfDay = new Date();
    startOfDay.setHours(0, 0, 0, 0);
    const [pendingOrders, processingOrders, pendingTopups, ordersToday, salesToday, topupsToday, totalUsers, walletTotals] = await Promise.all([
      orders.countDocuments({ status: "Pending" }),
      orders.countDocuments({ status: "Processing" }),
      txs.countDocuments({ type: "Topup", status: "Pending" }),
      orders.countDocuments({ timestamp: { $gte: startOfDay } }),
      orders.aggregate([
        { $match: { timestamp: { $gte: startOfDay }, status: "Success" } },
        {
          $group: {
            _id: null,
            // Bot orders use totalKS while Mini App orders use amount.
            total: { $sum: { $ifNull: ["$amount", "$totalKS"] } },
          },
        },
      ]).toArray(),
      txs.aggregate([
        { $match: { timestamp: { $gte: startOfDay }, type: "Topup", status: "Completed" } },
        { $group: { _id: null, total: { $sum: "$amount" } } },
      ]).toArray(),
      users.countDocuments({}),
      users.aggregate([
        { $group: { _id: null, balanceKS: { $sum: "$balanceKS" }, balanceCoin: { $sum: "$balanceCoin" } } },
      ]).toArray(),
    ]);
    const sales = (salesToday[0] as { total?: number } | undefined)?.total ?? 0;
    const topups = (topupsToday[0] as { total?: number } | undefined)?.total ?? 0;
    const wallets = (walletTotals[0] as { balanceKS?: number; balanceCoin?: number } | undefined) ?? {};
    res.json({
      pendingOrders,
      processingOrders,
      pendingTopups,
      ordersToday,
      salesToday: sales,
      topupsToday: topups,
      totalUsers,
      walletKS: wallets.balanceKS ?? 0,
      walletCoin: wallets.balanceCoin ?? 0,
    });
  } catch (err) {
    logger.error({ err }, "admin summary error");
    res.status(500).json({ error: "Internal error" });
  }
});

// GET /store/admin/orders?status=Pending&page=1
router.get("/admin/orders", telegramAuth, adminAuth, async (req, res) => {
  try {
    const status = (req.query["status"] as string) || "Pending";
    const page = pageOf(req);
    const limit = 20;
    const skip = (page - 1) * limit;

    const orders = await getCollection<OrderDoc>("orders");
    const users = await getCollection<UserDoc>("users");

    const docs = await orders.find({ status }).sort({ timestamp: -1 }).skip(skip).limit(limit).toArray();

    const userObjIds: ObjectId[] = Array.from(new Set(docs.map((o) => o.userId.toString()))).map(
      (s) => new ObjectId(s),
    );
    const userDocs = await users.find({ _id: { $in: userObjIds } } as never).toArray();
    const userMap = Object.fromEntries(userDocs.map((u) => [u._id.toString(), u]));

    const items = docs.map((o) => {
      const u = userMap[o.userId.toString()];
      return {
        id: o._id.toString(),
        shortId: o.shortId,
        status: o.status,
        productName: o.productName,
        productType: o.productType,
        gameId: o.gameId,
        zoneId: o.zoneId,
        checkoutData: o.checkoutData ?? [],
        totalKS: o.totalKS,
        timestamp: o.timestamp,
        statusHistory: o.statusHistory ?? [],
        user: u
          ? {
              id: u._id.toString(),
              telegramId: u.telegramId,
              name: u.first_name ?? u.firstName ?? u.username ?? "User",
              username: u.username,
              tier: u.membershipTier,
            }
          : null,
      };
    });

    const total = await orders.countDocuments({ status });
    res.json({ items, total, page, pages: Math.ceil(total / limit) });
  } catch (err) {
    logger.error({ err }, "admin orders list error");
    res.status(500).json({ error: "Internal error" });
  }
});

// PATCH /store/admin/orders/:id
//
// State rules (bot OrderService parity):
//   - Success (delivered) is final: it can never move to Processing /
//     Cancelled / Refunded, so a delivered order can never be refunded
//     (directly, or via a Success→Processing→Cancelled detour).
//   - Cancelled/Refunded are final too, EXCEPT a retry of the same
//     terminal status while refundPending is set: if the refund or stock
//     release failed after the cancel claim, the order stays
//     Cancelled+refundPending and re-PATCHing the same status retries the
//     refund (deterministic REFUND-<orderId> ledger id makes it
//     idempotent) instead of being blocked as "already cancelled".
//   - Marking a DigitalCode order Success issues `quantity` codes from
//     `gamecodes` (not one), atomically claimed per code; if fewer codes
//     than quantity are available the order is NOT marked Success.
let gameCodeIndexEnsured: Promise<void> | null = null;
function ensureGameCodeUniqueIndex(): Promise<void> {
  if (!gameCodeIndexEnsured) {
    gameCodeIndexEnsured = (async () => {
      const gameCodes = await getCollection("gamecodes");
      // Unique index on the code itself: the same credential must never be
      // stocked (and therefore sold) twice. The bot model declares the same
      // index (artifacts/bot/src/models/GameCode.js).
      // PRE-CHECK before this can build on existing data: find duplicates
      // first, e.g.
      //   db.gamecodes.aggregate([{ $group: { _id: "$code", n: { $sum: 1 } } },
      //                           { $match: { n: { $gt: 1 } } }])
      // and remove/merge duplicate rows; index creation fails (logged
      // below, delivery continues) while duplicates exist.
      await gameCodes.createIndex(
        { code: 1 },
        { unique: true, name: "uniq_gamecode_code" }
      );
    })().catch((err) => {
      logger.error(
        { err },
        "Could not ensure unique gamecodes.code index — check for duplicate codes"
      );
    });
  }
  return gameCodeIndexEnsured;
}

router.patch("/admin/orders/:id", telegramAuth, adminAuth, async (req, res) => {
  try {
    const id = String(req.params["id"]);
    if (!ObjectId.isValid(id)) { res.status(400).json({ error: "Invalid id" }); return; }
    const { status, note } = req.body as { status: string; note?: string };
    const allowed = ["Processing", "Success", "Cancelled", "Refunded"];
    if (!allowed.includes(status)) {
      res.status(400).json({ error: "Invalid status" });
      return;
    }
    // Cancelling/refunding moves wallet money — MANAGER+ only, matching the
    // bot. STAFF/SUPPORT may still mark Processing/Success (orders permission).
    if ((status === "Cancelled" || status === "Refunded") && !isManagerRole(adminRoleOf(req))) {
      res.status(403).json({ error: "Forbidden: manager role required to cancel/refund" });
      return;
    }

    const orders = await getCollection<OrderDoc>("orders");
    const order = await orders.findOne({ _id: new ObjectId(id) });
    if (!order) {
      res.status(404).json({ error: "Order not found" });
      return;
    }
    type OrderExt = OrderDoc & {
      productId?: ObjectId;
      quantity?: number;
      variantId?: string | null;
      variantName?: string | null;
      reservationUnits?: number;
      reservationReleasedAt?: Date | null;
      deliveredData?: string | null;
      amount?: number;
      paidWith?: string;
      coinCost?: number;
      refundPending?: boolean;
      refundTransactionId?: string | null;
    };
    const oExt = order as OrderExt;

    const terminal = ["Cancelled", "Refunded"];
    const isRefundRetry =
      terminal.includes(order.status) && status === order.status && oExt.refundPending === true;

    // Delivered orders are final — never cancel/refund (or un-deliver) them.
    if (order.status === "Success" && status !== "Success") {
      res.status(409).json({ error: "A delivered (Success) order cannot be changed or refunded" });
      return;
    }
    if (terminal.includes(order.status) && !isRefundRetry && status !== order.status) {
      res.status(409).json({ error: "A cancelled or refunded order cannot be reopened" });
      return;
    }
    if (terminal.includes(status) && !isRefundRetry && !["Pending", "Processing"].includes(order.status)) {
      // Covers Success (above) and any unexpected status: only an
      // undelivered order may be cancelled/refunded.
      res.status(409).json({ error: `Order is already ${order.status}` });
      return;
    }

    const historyEntry = { status, at: new Date(), byAdminId: req.tgUser!.id, note: note ?? "" };

    // ── Digital code issuance on delivery ───────────────────────────────────
    // Claim `quantity` codes BEFORE the status transition; release them if
    // the transition loses a race. Insufficient codes → 409, order stays
    // Pending/Processing so admin can add codes and retry.
    let issuedCodes: string[] = [];
    const releaseIssuedCodes = async (): Promise<void> => {
      if (!issuedCodes.length) return;
      const codes = issuedCodes;
      issuedCodes = [];
      const gameCodes = await getCollection("gamecodes");
      await gameCodes.updateMany(
        { productId: oExt.productId, code: { $in: codes }, usedBy: order._id },
        { $set: { isUsed: false, usedAt: null, usedBy: null } }
      );
    };
    if (
      status === "Success" &&
      order.status !== "Success" &&
      order.productType === "DigitalCode" &&
      !oExt.deliveredData
    ) {
      if (!oExt.productId) {
        res.status(409).json({ error: "DigitalCode order has no product; cannot issue codes" });
        return;
      }
      await ensureGameCodeUniqueIndex();
      const qty =
        oExt.quantity && Number.isInteger(oExt.quantity) && oExt.quantity > 0
          ? oExt.quantity
          : 1;
      const gameCodes = await getCollection<{
        _id: ObjectId;
        productId: ObjectId;
        code: string;
        isUsed: boolean;
        usedBy?: ObjectId | null;
        usedAt?: Date | null;
      }>("gamecodes");
      for (let i = 0; i < qty; i++) {
        const claimed = await gameCodes.findOneAndUpdate(
          { productId: oExt.productId, isUsed: false },
          { $set: { isUsed: true, usedAt: new Date(), usedBy: order._id } },
          { returnDocument: "after", sort: { createdAt: 1 } }
        );
        if (!claimed) break;
        issuedCodes.push(claimed.code);
      }
      if (issuedCodes.length < qty) {
        const available = issuedCodes.length;
        await releaseIssuedCodes().catch((err) =>
          logger.error({ err }, "digital code release after insufficient stock failed")
        );
        res.status(409).json({
          error: `Not enough digital codes available: need ${qty}, have ${available}. Add codes and retry.`,
        });
        return;
      }
    }

    // Claim the transition. For cancel/refund the claim also sets
    // refundPending so a later failure stays retryable (see header).
    const claimFilter: Record<string, unknown> = { _id: order._id, status: order.status };
    if (isRefundRetry) claimFilter["refundPending"] = true;
    const claimSet: Record<string, unknown> = { status };
    if (terminal.includes(status)) claimSet["refundPending"] = true;
    if (status === "Success") {
      claimSet["processedBy"] = req.tgUser!.id;
      if (issuedCodes.length) claimSet["deliveredData"] = issuedCodes.join("\n");
    }
    const changed = await orders.updateOne(
      claimFilter as never,
      (isRefundRetry
        ? { $set: claimSet }
        : { $set: claimSet, $push: { statusHistory: historyEntry } }) as never,
    );
    if (changed.modifiedCount !== 1) {
      await releaseIssuedCodes().catch((err) =>
        logger.error({ err }, "digital code release after lost race failed")
      );
      res.status(409).json({ error: "Order was updated by another admin; refresh and retry" });
      return;
    }
    issuedCodes = []; // delivered with the order; no longer releasable here

    if (terminal.includes(status)) {
      try {
        // Refund the wallet exactly once (deterministic REFUND-<orderId>
        // ledger reference). If a previous attempt already recorded the
        // refund, skip the credit entirely.
        const refundTxId = `REFUND-${order._id.toString()}`;
        const refundField = oExt.paidWith === "coin" ? "balanceCoin" : "balanceKS";
        const refundAmount = oExt.paidWith === "coin" ? (oExt.coinCost ?? 0) : (oExt.amount ?? 0);
        if (refundAmount > 0) {
          const users = await getCollection<UserDoc>("users");
          const txs = await getCollection<TxDoc>("transactions");
          const existingRefund = await txs.findOne({ txId: refundTxId });
          if (!existingRefund) {
            const credited = await users.findOneAndUpdate(
              { _id: order.userId },
              { $inc: { [refundField]: refundAmount } } as never,
              { returnDocument: "after" },
            );
            if (!credited) {
              throw new Error("Order user not found");
            }
            const after = (credited as unknown as Record<string, number>)[refundField] ?? refundAmount;
            try {
              await txs.insertOne({
                _id: new ObjectId(),
                userId: order.userId,
                type: "Refund",
                wallet: refundField === "balanceCoin" ? "Coin" : "KS",
                amount: refundAmount,
                balanceBefore: after - refundAmount,
                balanceAfter: after,
                txId: refundTxId,
                status: "Completed",
                note: `Refund for ${status.toLowerCase()} order #${order._id.toString().slice(-8).toUpperCase()} (Mini App admin)`,
                timestamp: new Date(),
              } as never);
            } catch (ledgerErr) {
              // Reverse the credit; on duplicate txId the refund was
              // already recorded by a concurrent attempt (not an error),
              // otherwise rethrow so refundPending stays set for retry.
              await users.updateOne(
                { _id: order.userId },
                { $inc: { [refundField]: -refundAmount } } as never,
              ).catch(() => {});
              if ((ledgerErr as { code?: number })?.code !== 11000) throw ledgerErr;
            }
          }
          await orders.updateOne(
            { _id: order._id },
            { $set: { refundTransactionId: refundTxId } } as never,
          );
        }

        // Release reserved stock exactly once (reservationReleasedAt claim,
        // bot parity). reservationUnits is authoritative when present —
        // including 0 for unlimited/giveaway-reserved orders; only legacy
        // orders without the field fall back to quantity. Variant orders
        // (Phase 5) restore the embedded variant's stock instead of the
        // product's, and are NOT gated on product stockCount: a variant
        // reservation exists even when the main product is unlimited (-1)
        // or at 0. The restore pipeline only tops up finite variant stock,
        // so an unlimited/deleted variant is a harmless no-op.
        if (oExt.productId) {
          const products = await getCollection<{ _id: ObjectId; stockCount: number }>("products");
          const qty =
            typeof oExt.reservationUnits === "number"
              ? oExt.reservationUnits
              : oExt.quantity && oExt.quantity > 0
                ? oExt.quantity
                : 1;
          const restoreStock = async (apply: () => Promise<unknown>): Promise<void> => {
            const released = await orders.findOneAndUpdate(
              { _id: order._id, reservationReleasedAt: null },
              { $set: { reservationReleasedAt: new Date(), reservationExpiresAt: null } } as never,
              { returnDocument: "after" },
            );
            if (!released) return;
            try {
              await apply();
            } catch (stockErr) {
              // Un-claim the release so the refundPending retry can
              // restore stock; refund itself is already recorded and
              // will be skipped on retry via the REFUND txId check.
              await orders.updateOne(
                { _id: order._id },
                { $set: { reservationReleasedAt: null } } as never,
              ).catch(() => {});
              throw stockErr;
            }
          };
          if (oExt.variantId) {
            if (qty > 0) {
              const variantId = oExt.variantId;
              const productId = oExt.productId;
              await restoreStock(async () => {
                const { filter, update } = buildVariantStockRestore(productId, variantId, qty);
                await products.updateOne(filter as never, update as never);
              });
            }
          } else {
            const prod = await products.findOne({ _id: oExt.productId });
            if (prod && prod.stockCount !== -1 && qty > 0) {
              const productId = oExt.productId;
              await restoreStock(() =>
                products.updateOne(
                  { _id: productId },
                  { $inc: { stockCount: qty } }
                )
              );
            }
          }
        }

        await orders.updateOne(
          { _id: order._id },
          { $set: { refundPending: false } } as never,
        );
      } catch (refundErr) {
        // Order stays Cancelled/Refunded with refundPending=true: retry by
        // PATCHing the same status again. Never report success here.
        logger.error({ err: refundErr, orderId: order._id.toString() }, "admin order refund failed; refundPending left set for retry");
        res.status(500).json({
          error: "Refund failed and is pending retry. Re-apply the same status to retry the refund.",
          refundPending: true,
          status,
        });
        return;
      }
    }

    await writeAudit(req.tgUser!.id, "ORDER_STATUS_" + status.toUpperCase(), order._id.toString(),
      { from: order.status, to: status, note: note ?? "", refundRetry: isRefundRetry }, "Order");
    res.json({ ok: true, status });
  } catch (err) {
    logger.error({ err }, "admin order patch error");
    res.status(500).json({ error: "Internal error" });
  }
});

// Product management handlers are shared by the existing Telegram admin API
// and the narrowly scoped HMAC-authenticated website admin route.
async function listAdminProducts(req: Request, res: Response): Promise<void> {
  try {
    const requestedPage = Number(req.query["page"] ?? 1);
    const page = Number.isSafeInteger(requestedPage) && requestedPage > 0 ? requestedPage : 1;
    const limit = 24;
    const search = String(req.query["search"] ?? "").trim().slice(0, 120);
    const escapedSearch = search.replace(/[.*+?^${}()|[\]\\]/g, "\\$&");
    const clauses: Record<string, unknown>[] = [];
    if (search) {
      clauses.push({ $or: [{ name: { $regex: escapedSearch, $options: "i" } }, { category: { $regex: escapedSearch, $options: "i" } }] });
    }
    const requestedCatalogId = String(req.query["catalogId"] ?? "").trim();
    if (requestedCatalogId) {
      if (!ObjectId.isValid(requestedCatalogId)) {
        res.status(400).json({ error: "Invalid catalog id" });
        return;
      }
      const catalogs = await getCollection<{ _id: ObjectId; name: string }>("catalogs");
      const catalog = await catalogs.findOne({ _id: new ObjectId(requestedCatalogId) });
      if (!catalog) {
        res.status(404).json({ error: "Catalog not found" });
        return;
      }
      const catalogClauses: Record<string, unknown>[] = [{ catalogId: catalog._id }];
      if (await catalogs.countDocuments({ name: catalog.name }) === 1) {
        catalogClauses.push({ catalogId: null, category: catalog.name });
      }
      clauses.push({ $or: catalogClauses });
    }
    const filter = clauses.length > 1 ? { $and: clauses } : clauses[0] ?? {};
    const products = await getCollection<ProductAdminDoc>("products");
    const [docs, total] = await Promise.all([
      products.find(filter as never).sort({ sortOrder: 1, name: 1 }).skip((page - 1) * limit).limit(limit).toArray(),
      products.countDocuments(filter as never),
    ]);
    res.json({
      items: docs.map((p) => ({
        id: p._id.toString(), name: p.name, category: p.category, region: p.region,
        productSource: resolveProductSource(p), productClass: p.productClass ?? null,
        productType: p.productType, finalPrice: p.finalPrice, flashSalePrice: p.flashSalePrice ?? null,
        stockCount: p.stockCount, isActive: p.isActive, status: p.status ?? (p.isActive ? "active" : "hidden"),
        imageUrl: p.imageUrl ?? null, description: p.description ?? "", sortOrder: p.sortOrder ?? 0,
        catalogId: p.catalogId?.toString() ?? null,
        accountSource: p.accountSource ?? "", planDuration: p.planDuration ?? "",
        accountType: p.accountType ?? "", warrantyDays: p.warrantyDays ?? 0,
        warrantyNote: p.warrantyNote ?? "", waitingTime: p.waitingTime ?? "",
      })),
      total, page, pages: Math.max(1, Math.ceil(total / limit)),
    });
  } catch (err) {
    logger.error({ err }, "admin products list error");
    res.status(500).json({ error: "Internal error" });
  }
}

function isValidProductImageUrl(value: string): boolean {
  if (!value) return true;
  try {
    const url = new URL(value);
    return url.protocol === "https:" || url.protocol === "http:";
  } catch {
    return false;
  }
}

const PRODUCT_STATUSES: ProductAdminDoc["status"][] = ["active", "out_of_stock", "coming_soon", "hidden"];
const PRODUCT_TYPES: ProductAdminDoc["productType"][] = ["DirectTopup", "DigitalCode"];

async function createAdminProduct(req: Request, res: Response): Promise<void> {
  try {
    const body = (req.body && typeof req.body === "object" && !Array.isArray(req.body) ? req.body : {}) as Record<string, unknown>;
    const name = String(body["name"] ?? "").trim();
    let category = String(body["category"] ?? "").trim();
    let catalogId: ObjectId | null = null;
    const requestedCatalogId = String(body["catalogId"] ?? "").trim();
    if (requestedCatalogId) {
      if (!ObjectId.isValid(requestedCatalogId)) {
        res.status(400).json({ error: "Invalid catalog id" });
        return;
      }
      const catalogs = await getCollection<{ _id: ObjectId; name: string; isActive: boolean }>("catalogs");
      const catalog = await catalogs.findOne({ _id: new ObjectId(requestedCatalogId), isActive: true });
      if (!catalog) {
        res.status(400).json({ error: "Select an active catalog" });
        return;
      }
      catalogId = catalog._id;
      category = catalog.name;
    }
    const finalPrice = Number(body["finalPrice"]);
    const region = String(body["region"] ?? "Global").trim() || "Global";
    const productType = body["productType"] === undefined ? "DirectTopup" : body["productType"];
    const status = body["status"] === undefined ? "active" : body["status"];
    const imageUrl = String(body["imageUrl"] ?? "").trim();
    const description = String(body["description"] ?? "");
    const flashSaleValue = body["flashSalePrice"];
    const flashSalePrice = flashSaleValue === null || flashSaleValue === undefined || flashSaleValue === ""
      ? null
      : Number(flashSaleValue);
    const stockCount = body["stockCount"] === undefined || body["stockCount"] === ""
      ? -1
      : Number(body["stockCount"]);
    const sortOrder = body["sortOrder"] === undefined ? 0 : Number(body["sortOrder"]);

    if (
      !name || name.length > 160 || !category || category.length > 100 || region.length > 100 ||
      !PRODUCT_TYPES.includes(productType as ProductAdminDoc["productType"]) ||
      !PRODUCT_STATUSES.includes(status as ProductAdminDoc["status"]) ||
      !Number.isFinite(finalPrice) || finalPrice < 0 ||
      (flashSalePrice !== null && (!Number.isFinite(flashSalePrice) || flashSalePrice < 0)) ||
      !Number.isInteger(stockCount) || stockCount < -1 ||
      !Number.isInteger(sortOrder) || description.length > 5000 || !isValidProductImageUrl(imageUrl)
    ) {
      res.status(400).json({ error: "Name, category and valid price are required" });
      return;
    }
    const productSource = body["productSource"] ?? "OWN";
    const productClass = body["productClass"] ?? null;
    if (!PRODUCT_SOURCES.includes(productSource as string) || (productClass !== null && !PRODUCT_CLASSES.includes(productClass as string))) {
      res.status(400).json({ error: "Invalid product source or class" });
      return;
    }
    const doc = {
      productSource: productSource as string, productClass: productClass as string | null,
      name, category, region,
      productType: productType as ProductAdminDoc["productType"],
      finalPrice, flashSalePrice,
      flashSaleStart: null, flashSaleEnd: null,
      stockCount,
      isActive: status !== "hidden" && body["isActive"] !== false,
      status: status as ProductAdminDoc["status"],
      imageUrl: imageUrl || null,
      catalogId,
      description, sortOrder,
      accountSource: String(body["accountSource"] ?? "").trim().slice(0, 160),
      planDuration: String(body["planDuration"] ?? "").trim().slice(0, 100),
      accountType: String(body["accountType"] ?? "").trim().slice(0, 160),
      warrantyDays: Math.max(0, Math.min(3650, Number(body["warrantyDays"] ?? 0))),
      warrantyNote: String(body["warrantyNote"] ?? "").trim().slice(0, 200),
      waitingTime: String(body["waitingTime"] ?? "").trim().slice(0, 100),
    } satisfies Omit<ProductAdminDoc, "_id">;
    const products = await getCollection<ProductAdminDoc>("products");
    const result = await products.insertOne(doc as ProductAdminDoc);
    await writeAudit(req.tgUser?.id ?? 0, "CREATE_PRODUCT", result.insertedId.toString(),
      { name: doc.name, finalPrice: doc.finalPrice, via: req.tgUser ? "telegram-admin" : "portal", portalEmail: res.locals.productServiceAdminEmail ?? null }, "Product");
    res.status(201).json({ ok: true, id: result.insertedId.toString() });
  } catch (err) {
    logger.error({ err }, "admin product create error");
    res.status(500).json({ error: "Internal error" });
  }
}

// Best effort: the price change is already saved, so a history write failure
// is logged and does not fail the request.
async function recordPriceChanges(before: ProductAdminDoc | null, update: Record<string, unknown>, req: Request, res: Response): Promise<void> {
  if (!before) return;
  const rows = (["finalPrice", "flashSalePrice"] as const)
    .filter((f) => update[f] !== undefined && update[f] !== (before[f] ?? null))
    .map((field) => ({
      productId: before._id, field, oldPrice: before[field] ?? null, newPrice: update[field],
      source: req.tgUser ? "admin_api" : "admin_portal",
      actor: String(req.tgUser?.id ?? res.locals["productServiceAdminEmail"] ?? "unknown"),
      createdAt: new Date(),
    }));
  if (!rows.length) return;
  try {
    await (await getCollection("pricehistories")).insertMany(rows);
  } catch (err) {
    logger.error({ err }, "price history write failed");
  }
}

async function updateAdminProduct(req: Request, res: Response): Promise<void> {
  try {
    const id = String(req.params["id"]);
    if (!ObjectId.isValid(id)) { res.status(400).json({ error: "Invalid product id" }); return; }
    const body = (req.body && typeof req.body === "object" && !Array.isArray(req.body) ? req.body : {}) as Record<string, unknown>;
    const update: Record<string, unknown> = {};
    for (const key of ["name", "category", "region", "productType", "imageUrl", "description", "status"]) {
      if (body[key] === undefined) continue;
      if (typeof body[key] !== "string") { res.status(400).json({ error: `Invalid ${key}` }); return; }
      const value = String(body[key]).trim();
      if (key === "name" && (!value || value.length > 160)) { res.status(400).json({ error: "Invalid name" }); return; }
      if (key === "category" && (!value || value.length > 100)) { res.status(400).json({ error: "Invalid category" }); return; }
      if (key === "region" && value.length > 100) { res.status(400).json({ error: "Invalid region" }); return; }
      if (key === "productType" && !PRODUCT_TYPES.includes(value as ProductAdminDoc["productType"])) { res.status(400).json({ error: "Invalid product type" }); return; }
      if (key === "status" && !PRODUCT_STATUSES.includes(value as ProductAdminDoc["status"])) { res.status(400).json({ error: "Invalid status" }); return; }
      if (key === "imageUrl" && !isValidProductImageUrl(value)) { res.status(400).json({ error: "Invalid image URL" }); return; }
      if (key === "description" && value.length > 5000) { res.status(400).json({ error: "Invalid description" }); return; }
      update[key] = key === "imageUrl" && !value ? null : value;
    }
    if (body["productSource"] !== undefined) {
      if (!PRODUCT_SOURCES.includes(body["productSource"] as string)) { res.status(400).json({ error: "Invalid product source" }); return; }
      update.productSource = body["productSource"];
    }
    if (body["productClass"] !== undefined) {
      if (body["productClass"] !== null && !PRODUCT_CLASSES.includes(body["productClass"] as string)) { res.status(400).json({ error: "Invalid product class" }); return; }
      update.productClass = body["productClass"];
    }
    if (body["catalogId"] !== undefined) {
      const requestedCatalogId = body["catalogId"];
      if (requestedCatalogId === null || requestedCatalogId === "") {
        update.catalogId = null;
      } else if (typeof requestedCatalogId === "string" && ObjectId.isValid(requestedCatalogId)) {
        const catalogs = await getCollection<{ _id: ObjectId; name: string; isActive: boolean }>("catalogs");
        const catalog = await catalogs.findOne({ _id: new ObjectId(requestedCatalogId), isActive: true });
        if (!catalog) {
          res.status(400).json({ error: "Select an active catalog" });
          return;
        }
        update.catalogId = catalog._id;
        update.category = catalog.name;
      } else {
        res.status(400).json({ error: "Invalid catalog id" });
        return;
      }
    }
    for (const key of ["finalPrice", "flashSalePrice", "stockCount", "sortOrder"]) {
      if (body[key] === undefined) continue;
      if (key === "flashSalePrice" && (body[key] === null || body[key] === "")) {
        update[key] = null;
        continue;
      }
      const value = Number(body[key]);
      if (!Number.isFinite(value) || ((key === "finalPrice" || key === "flashSalePrice") && value < 0)) {
        res.status(400).json({ error: `Invalid ${key}` }); return;
      }
      if ((key === "stockCount" || key === "sortOrder") && !Number.isInteger(value)) {
        res.status(400).json({ error: `Invalid ${key}` }); return;
      }
      if (key === "stockCount" && value < -1) { res.status(400).json({ error: "Invalid stock count" }); return; }
      update[key] = value;
    }
    if (body["isActive"] !== undefined) {
      if (typeof body["isActive"] !== "boolean") { res.status(400).json({ error: "Invalid active state" }); return; }
      update.isActive = body["isActive"];
    }
    for (const key of ["accountSource", "planDuration", "accountType", "warrantyNote", "waitingTime"]) {
      if (body[key] === undefined) continue;
      const max = key === "planDuration" || key === "waitingTime" ? 100 : 200;
      if (typeof body[key] !== "string" || String(body[key]).length > max) {
        res.status(400).json({ error: `Invalid ${key}` }); return;
      }
      update[key] = String(body[key]).trim();
    }
    if (body["warrantyDays"] !== undefined) {
      const days = Number(body["warrantyDays"]);
      if (!Number.isInteger(days) || days < 0 || days > 3650) { res.status(400).json({ error: "Invalid warrantyDays" }); return; }
      update.warrantyDays = days;
    }
    if (!Object.keys(update).length) { res.status(400).json({ error: "No fields to update" }); return; }
    if (update.status === "hidden") update.isActive = false;
    if (update.status === "active") update.isActive = true;
    const products = await getCollection<ProductAdminDoc>("products");
    const before = await products.findOne({ _id: new ObjectId(id) });
    const result = await products.updateOne({ _id: new ObjectId(id) }, { $set: update });
    if (!result.matchedCount) { res.status(404).json({ error: "Product not found" }); return; }
    await recordPriceChanges(before, update, req, res);
    await writeAudit(req.tgUser?.id ?? 0, "UPDATE_PRODUCT", id,
      { fields: Object.keys(update), finalPrice: update.finalPrice ?? null, via: req.tgUser ? "telegram-admin" : "portal", portalEmail: res.locals.productServiceAdminEmail ?? null }, "Product");
    res.json({ ok: true });
  } catch (err) {
    logger.error({ err }, "admin product update error");
    res.status(500).json({ error: "Internal error" });
  }
}

// Supplier data and costs: MANAGER or OWNER only; not exposed to the web portal.
router.use("/admin/supply", telegramAuth, adminAuth, (req, res, next) => {
  if (!isManagerRole(adminRoleOf(req))) { res.status(403).json({ error: "Forbidden: manager role required" }); return; }
  next();
}, suppliersRouter);

// Phase 3 admin product management: MANAGER+ only (cost/supplier data).
router.use("/admin/product-management", telegramAuth, adminAuth, requireManager, adminProductsRouter);

// Existing Telegram admin access remains unchanged.
router.get("/admin/products", telegramAuth, adminAuth, listAdminProducts);
router.post("/admin/products", telegramAuth, adminAuth, requireManager, createAdminProduct);
router.patch("/admin/products/:id", telegramAuth, adminAuth, requireManager, updateAdminProduct);

// The separate website receives access to these product operations only.
adminProductPortalRouter.get("/products", adminProductServiceAuth, listAdminProducts);
adminProductPortalRouter.post("/products", adminProductServiceAuth, createAdminProduct);
adminProductPortalRouter.patch("/products/:id", adminProductServiceAuth, updateAdminProduct);
adminProductPortalRouter.use(adminPortalAssetsRouter);

// GET /store/admin/topups
router.get("/admin/topups", telegramAuth, adminAuth, requireManager, async (req, res) => {
  try {
    const page = pageOf(req);
    const limit = 20;
    const skip = (page - 1) * limit;

    const txs = await getCollection<TxDoc>("transactions");
    const users = await getCollection<UserDoc>("users");

    const docs = await txs
      .find({ type: "Topup", status: "Pending" })
      .sort({ timestamp: -1 })
      .skip(skip)
      .limit(limit)
      .toArray();

    const userObjIds: ObjectId[] = Array.from(new Set(docs.map((t) => t.userId.toString()))).map(
      (s) => new ObjectId(s),
    );
    const userDocs = await users.find({ _id: { $in: userObjIds } } as never).toArray();
    const userMap = Object.fromEntries(userDocs.map((u) => [u._id.toString(), u]));

    const items = docs.map((t) => {
      const u = userMap[t.userId.toString()];
      return {
        id: t._id.toString(),
        txId: t.txId,
        amount: t.amount,
        amountDisplay: `${Math.round(t.amount).toLocaleString()} Ks`,
        paymentMethod: t.paymentMethod,
        hasScreenshot: Boolean(t.screenshotUrl),
        timestamp: t.timestamp,
        user: u
          ? {
              id: u._id.toString(),
              telegramId: u.telegramId,
              name: u.first_name ?? u.firstName ?? u.username ?? "User",
              username: u.username,
              tier: u.membershipTier,
              balanceKS: u.balanceKS,
            }
          : null,
      };
    });

    const total = await txs.countDocuments({ type: "Topup", status: "Pending" });
    res.json({ items, total, page, pages: Math.ceil(total / limit) });
  } catch (err) {
    logger.error({ err }, "admin topups list error");
    res.status(500).json({ error: "Internal error" });
  }
});


// GET /store/admin/topups/:id/screenshot — server-side proxy so the bot
// token is never shipped to the browser (previously VITE_BOT_TOKEN).
router.get("/admin/topups/:id/screenshot", telegramAuth, adminAuth, requireManager, async (req, res) => {
  try {
    const oid = objectIdParam(req, res);
    if (!oid) return;
    const txs = await getCollection<TxDoc>("transactions");
    const tx = await txs.findOne({ _id: oid, type: "Topup" });
    if (!tx?.screenshotUrl) {
      res.status(404).json({ error: "Screenshot not found" });
      return;
    }
    const file = await fetchTelegramFile(tx.screenshotUrl);
    res.setHeader("Content-Type", file.contentType);
    res.setHeader("Cache-Control", "private, no-store");
    res.send(file.data);
  } catch (err) {
    logger.error({ err }, "admin topup screenshot error");
    res.status(502).json({ error: "Could not load screenshot" });
  }
});

// PATCH /store/admin/topups/:id/approve
//
// Parity with bot approval (WalletService.approveTopup + topup.js handler):
// KS credit + tier recalc, coin bonus at the GameConfig tier rate for the
// POST-topup tier, happy-hour MC, top-up coupon grant, and referral
// commission + welcome bonus. Bonus/happy-hour/coupon/referral failures are
// logged and never roll back (or fail) a completed KS credit — same as bot.
router.patch("/admin/topups/:id/approve", telegramAuth, adminAuth, requireManager, async (req, res) => {
  try {
    const id = String(req.params["id"]);
    if (!ObjectId.isValid(id)) { res.status(400).json({ error: "Invalid id" }); return; }
    const adminTid = req.tgUser!.id;

    const txs = await getCollection<TxDoc>("transactions");
    const users = await getCollection<UserDoc>("users");

    const tx = await txs.findOne({ _id: new ObjectId(id), type: "Topup", status: "Pending" });
    if (!tx) {
      res.status(404).json({ error: "Pending top-up not found" });
      return;
    }

    const user = await users.findOne({ _id: tx.userId });
    if (!user) {
      res.status(404).json({ error: "User not found" });
      return;
    }

    const amountKS = tx.amount;
    const sourceTxId = tx.txId ?? tx._id.toString();
    // Claim the pending ledger row exactly once before changing the wallet.
    // Concurrent approvals can no longer both credit the same top-up.
    // The original txId is kept so the customer's reference stays valid
    // (matches bot WalletService.approveTopup).
    const claimed = await txs.updateOne(
      { _id: tx._id, type: "Topup", status: "Pending" },
      {
        $set: {
          status: "Completed",
          processedBy: adminTid,
          note: "Approved by admin (Mini App)",
          // Same crash-recovery stamps as bot approveTopup: if this process
          // dies after the claim, the bot sweeper finishes the credit
          // exactly once (shared appliedWalletTxIds guards below).
          approvalClaimedAt: new Date(),
        },
      },
    );
    if (claimed.modifiedCount !== 1) {
      res.status(409).json({ error: "Already approved or no longer pending" });
      return;
    }

    let updatedUser;
    try {
      // Guard + increment atomically, same guard id as bot
      // completeTopupCredit, so API/bot/sweeper can never credit twice.
      const creditGuard = `topup-credit:${sourceTxId}`;
      updatedUser = await users.findOneAndUpdate(
        { _id: user._id, appliedWalletTxIds: { $ne: creditGuard } } as never,
        {
          $inc: { balanceKS: amountKS, totalDeposited: amountKS },
          $addToSet: { appliedWalletTxIds: creditGuard },
        } as never,
        { returnDocument: "after" },
      );
      if (!updatedUser) {
        // Guard already applied (bot/sweeper credited first): use the
        // current user doc; do not credit again.
        updatedUser = await users.findOne({ _id: user._id });
      }
      if (!updatedUser) throw new Error("User not found");
    } catch (creditErr) {
      // Roll the claim back so the top-up can be approved again instead of
      // being Completed with no money credited. (If the guard had applied,
      // re-approval is still safe: the guard blocks a second credit.)
      await txs.updateOne(
        { _id: tx._id, status: "Completed" },
        { $set: { status: "Pending", processedBy: null, note: "Awaiting admin approval", approvalClaimedAt: null } },
      ).catch(() => {});
      throw creditErr;
    }
    // Money has moved: from here on, failures are logged, never rolled back
    // to Pending (re-approve would double-credit). Bot parity.
    const newTier = calcTier(updatedUser.totalDeposited ?? amountKS);
    await txs.updateOne(
      { _id: tx._id },
      { $set: { balanceBefore: updatedUser.balanceKS - amountKS, balanceAfter: updatedUser.balanceKS, creditAppliedAt: new Date() } },
    ).catch((err) => logger.error({ err }, "topup approve balance stamp failed"));
    await users.updateOne({ _id: user._id }, { $set: { membershipTier: newTier } })
      .catch((err) => logger.error({ err }, "topup approve tier update failed"));

    // Coin bonus at the configured rate for the post-topup tier (bot
    // recalcTier runs before calcCoinBonus). Idempotent ledger id.
    let bonusCoins = 0;
    try {
      bonusCoins = await calcCoinBonus(amountKS, newTier);
      // Persist the amount before applying (bot completeTopupCredit), so
      // sweeper recovery grants the same amount even if the tier changes.
      await txs.updateOne({ _id: tx._id }, { $set: { bonusCoins } } as never)
        .catch((err) => logger.error({ err }, "topup bonus stamp failed"));
      if (bonusCoins > 0) {
        await creditCoinIdempotent(
          user._id,
          bonusCoins,
          `${sourceTxId}_bonus`,
          "Top-up bonus (Mini App approval)"
        );
      }
    } catch (err) {
      logger.error({ err }, "topup bonus error");
      bonusCoins = 0;
    }

    // Happy-hour extra MC (bot PromoPerksService).
    let happyHourCoins = 0;
    let happyHourPct = 0;
    try {
      const hh = await happyHourBonusMC(amountKS);
      await txs.updateOne({ _id: tx._id }, { $set: { happyHourCoins: hh.bonus } } as never)
        .catch((err) => logger.error({ err }, "happy hour stamp failed"));
      if (hh.bonus > 0) {
        happyHourCoins = hh.bonus;
        happyHourPct = hh.pct;
        await creditCoinIdempotent(
          user._id,
          happyHourCoins,
          `${sourceTxId}_happyhour`,
          `Happy Hour bonus (+${hh.pct}%)`
        );
      }
    } catch (err) {
      logger.error({ err }, "happy hour bonus error");
      happyHourCoins = 0;
      happyHourPct = 0;
    }

    // Top-up reward coupon when enabled (bot approveTopup grant).
    let topupCoupon: string | null = null;
    try {
      const coupon = await grantTopupCoupon(adminTid, user._id, amountKS, sourceTxId);
      topupCoupon = coupon?.code ?? null;
      if (topupCoupon) {
        // Stamp so chargeback reversal can deactivate an unused coupon and
        // sweeper recovery reuses it instead of minting a second.
        await txs.updateOne({ _id: tx._id }, { $set: { topupCouponCode: topupCoupon } } as never)
          .catch((err) => logger.error({ err }, "topup coupon stamp failed"));
      }
    } catch (err) {
      logger.error({ err }, "topup coupon grant error");
    }

    // Referral commission + referee welcome bonus (bot topup.js handler
    // calls processTopupCommission after approveTopup).
    let referralCommissionCoins = 0;
    let commissionResult: Awaited<ReturnType<typeof processTopupCommission>> = null;
    try {
      commissionResult = await processTopupCommission(user._id, amountKS, sourceTxId);
      referralCommissionCoins = commissionResult?.commissionCoins ?? 0;
      if (commissionResult?.isFirstTopup) {
        // RefCampaign hook parity: bot sweeper runs onReferralCompleted.
        await txs.updateOne(
          { _id: tx._id },
          { $set: { refCampaignHookPendingAt: new Date() } } as never
        ).catch((err) => logger.error({ err }, "ref campaign marker failed"));
      }
    } catch (err) {
      logger.error({ err }, "referral commission error");
    }

    await txs.updateOne({ _id: tx._id }, { $set: { completionAppliedAt: new Date() } } as never)
      .catch((err) => logger.error({ err }, "topup completion stamp failed"));

    // Telegram notifications (bot topup.js parity, best-effort: a failed
    // send never fails or rolls back a completed credit).
    try {
      const fresh = await users.findOne({ _id: user._id });
      if (user.telegramId) {
        await sendMessage(
          user.telegramId,
          `✅ *Top-up Approved!*\n\n` +
            `💰 *${amountKS.toLocaleString()} KS* added to your wallet.\n` +
            (bonusCoins > 0 ? `🎁 Coin Bonus: *+${bonusCoins.toLocaleString()} Mental Coins*\n` : "") +
            (happyHourCoins > 0 ? `⏰ Happy Hour (+${happyHourPct}%): *+${happyHourCoins.toLocaleString()} MC*\n` : "") +
            (topupCoupon ? `🎟 Top-up Coupon: \`${topupCoupon}\`\n` : "") +
            `🔖 Ref: \`${sourceTxId}\`` +
            (fresh ? `\n💰 KS Balance: *${fresh.balanceKS.toLocaleString()} KS*` : ""),
          "Markdown"
        );
      }
      if (commissionResult && commissionResult.commissionCoins > 0 && commissionResult.referrerTelegramId) {
        await sendMessage(
          commissionResult.referrerTelegramId,
          `🎉 *Referral Commission Earned!*\n\n` +
            `💰 Commission (${commissionResult.rate}%): *+${commissionResult.commissionCoins.toLocaleString()} MC*`,
          "Markdown"
        );
      }
      if (commissionResult?.isFirstTopup && commissionResult.welcomeCoins > 0 && commissionResult.refereeTelegramId) {
        await sendMessage(
          commissionResult.refereeTelegramId,
          `🎁 *Welcome Bonus Unlocked!*\n\n🪙 *+${commissionResult.welcomeCoins} Mental Coins* added!`,
          "Markdown"
        );
      }
    } catch (err) {
      logger.error({ err }, "topup approve telegram notify failed");
    }

    await writeAudit(adminTid, "APPROVE_TOPUP", tx._id.toString(),
      { amountKS, bonusCoins, happyHourCoins, topupCoupon, referralCommissionCoins, txId: tx.txId ?? null }, "Transaction");
    res.json({
      ok: true,
      amountKS,
      bonusCoins,
      happyHourCoins,
      happyHourPct,
      topupCoupon,
      referralCommissionCoins,
      newTier,
    });
  } catch (err) {
    // Race condition: two concurrent approve requests — treat as already approved
    if ((err as any)?.code === 11000) {
      res.status(409).json({ error: "Already approved" });
      return;
    }
    logger.error({ err }, "admin topup approve error");
    res.status(500).json({ error: "Internal error" });
  }
});

// PATCH /store/admin/topups/:id/reject
router.patch("/admin/topups/:id/reject", telegramAuth, adminAuth, requireManager, async (req, res) => {
  try {
    const id = String(req.params["id"]);
    if (!ObjectId.isValid(id)) { res.status(400).json({ error: "Invalid id" }); return; }
    const { reason } = req.body as { reason?: string };
    const adminTid = req.tgUser!.id;

    const txs = await getCollection<TxDoc>("transactions");
    const tx = await txs.findOne({ _id: new ObjectId(id), type: "Topup", status: "Pending" });
    if (!tx) {
      res.status(404).json({ error: "Pending top-up not found" });
      return;
    }

    const rejected = await txs.updateOne(
      { _id: tx._id, type: "Topup", status: "Pending" },
      {
        $set: {
          status: "Rejected",
          processedBy: adminTid,
          rejectionReason: reason ?? "Rejected by admin",
          note: `Rejected: ${reason ?? "no reason given"}`,
        },
      },
    );
    if (rejected.modifiedCount !== 1) {
      res.status(409).json({ error: "Already processed" });
      return;
    }

    await writeAudit(adminTid, "REJECT_TOPUP", tx._id.toString(),
      { reason: reason ?? "Rejected by admin", txId: tx.txId ?? null }, "Transaction");
    // Telegram notification (bot reject parity, best-effort).
    try {
      const users = await getCollection<UserDoc>("users");
      const rejectedUser = await users.findOne({ _id: tx.userId });
      if (rejectedUser?.telegramId) {
        await sendMessage(
          rejectedUser.telegramId,
          `❌ *Your top-up request was rejected.*\n\n` +
            `💰 Amount: *${tx.amount.toLocaleString()} KS*\n` +
            `📝 Reason: ${reason ?? "Rejected by admin"}\n\n` +
            `_Please contact /support if you believe this is a mistake._`,
          "Markdown"
        );
      }
    } catch (err) {
      logger.error({ err }, "topup reject telegram notify failed");
    }
    res.json({ ok: true });
  } catch (err) {
    logger.error({ err }, "admin topup reject error");
    res.status(500).json({ error: "Internal error" });
  }
});

// ── User management helpers ───────────────────────────────────────────────────

function genTxId(): string {
  const date = new Date().toISOString().slice(0, 10).replace(/-/g, "");
  const rand = Math.random().toString(36).slice(2, 6).toUpperCase();
  return `MGS-${date}-${rand}`;
}

async function uniqueTxId(txs: Awaited<ReturnType<typeof getCollection<TxDoc>>>): Promise<string> {
  for (let i = 0; i < 10; i++) {
    const id = genTxId();
    // eslint-disable-next-line no-await-in-loop
    const dup = await txs.findOne({ txId: id });
    if (!dup) return id;
  }
  throw new Error("Could not generate unique txId");
}

async function writeAudit(
  adminId: number,
  action: string,
  targetId: string,
  details: Record<string, unknown>,
  targetType = "User",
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
    logger.error({ err }, "writeAudit failed");
  }
}

function publicUser(u: UserDoc) {
  return {
    id: u._id.toString(),
    telegramId: u.telegramId,
    name: u.first_name ?? u.firstName ?? u.username ?? "User",
    username: u.username ?? null,
    balanceKS: u.balanceKS ?? 0,
    balanceCoin: u.balanceCoin ?? 0,
    totalDeposited: u.totalDeposited ?? 0,
    tier: u.membershipTier,
    warningsCount: u.warningsCount ?? 0,
    restrictedRights: u.restrictedRights ?? [],
    isBlocked: !!u.isBlocked,
    joinDate: u.joinDate ?? u.createdAt ?? null,
  };
}

// GET /store/admin/users?q=&page=  — search + paginate
router.get("/admin/users", telegramAuth, adminAuth, requireManager, async (req, res) => {
  try {
    const q = String(req.query["q"] ?? "").trim();
    const page = pageOf(req);
    const limit = 20;
    const skip = (page - 1) * limit;

    const users = await getCollection<UserDoc>("users");

    let filter: Record<string, unknown> = {};
    if (q) {
      const safe = q.replace(/[.*+?^${}()|[\]\\]/g, "\\$&");
      const or: Record<string, unknown>[] = [{ username: { $regex: safe, $options: "i" } }];
      const asNumber = parseInt(q, 10);
      if (!isNaN(asNumber)) or.push({ telegramId: asNumber });
      filter = { $or: or };
    }

    const [docs, total] = await Promise.all([
      users.find(filter as never).sort({ createdAt: -1 }).skip(skip).limit(limit).toArray(),
      users.countDocuments(filter as never),
    ]);

    res.json({
      items: docs.map(publicUser),
      total,
      page,
      pages: Math.ceil(total / limit),
    });
  } catch (err) {
    logger.error({ err }, "admin users list error");
    res.status(500).json({ error: "Internal error" });
  }
});

// GET /store/admin/users/:id  — full user info card
router.get("/admin/users/:id", telegramAuth, adminAuth, requireManager, async (req, res) => {
  try {
    const id = String(req.params["id"]);
    if (!ObjectId.isValid(id)) {
      res.status(400).json({ error: "Invalid user id" });
      return;
    }
    const users = await getCollection<UserDoc>("users");
    const orders = await getCollection<OrderDoc>("orders");
    const txs = await getCollection<TxDoc>("transactions");

    const user = await users.findOne({ _id: new ObjectId(id) });
    if (!user) {
      res.status(404).json({ error: "User not found" });
      return;
    }

    const [orderCount, pendingOrders, spentAgg, pendingTopup] = await Promise.all([
      orders.countDocuments({ userId: user._id }),
      orders.countDocuments({ userId: user._id, status: "Pending" }),
      orders
        .aggregate([
          { $match: { userId: user._id, status: "Success" } },
          { $group: { _id: null, total: { $sum: "$amount" } } },
        ])
        .toArray(),
      txs.findOne({ userId: user._id, type: "Topup", status: "Pending" }),
    ]);

    res.json({
      user: publicUser(user),
      orderCount,
      pendingOrders,
      totalSpent: (spentAgg[0] as { total?: number } | undefined)?.total ?? 0,
      hasPendingTopup: !!pendingTopup,
    });
  } catch (err) {
    logger.error({ err }, "admin user info error");
    res.status(500).json({ error: "Internal error" });
  }
});

// PATCH /store/admin/users/:id  — { action, amount?, note?, reason? }
// actions: ban | unban | warn | unwarn | adjustBalance
router.patch("/admin/users/:id", telegramAuth, adminAuth, requireManager, async (req, res) => {
  try {
    const id = String(req.params["id"]);
    if (!ObjectId.isValid(id)) {
      res.status(400).json({ error: "Invalid user id" });
      return;
    }
    const adminTid = req.tgUser!.id;
    const body = (req.body ?? {}) as {
      action?: string;
      amount?: number;
      note?: string;
      reason?: string;
    };
    const action = String(body.action ?? "");

    const users = await getCollection<UserDoc>("users");
    const user = await users.findOne({ _id: new ObjectId(id) });
    if (!user) {
      res.status(404).json({ error: "User not found" });
      return;
    }

    if (user.telegramId === adminTid && (action === "ban" || action === "warn")) {
      res.status(400).json({ error: "Cannot ban or warn yourself" });
      return;
    }
    // The env OWNER must never be banned/warned/debited by another admin —
    // attachUser blocks isBlocked users before any command runs, so banning
    // the owner would lock them out of their own bot.
    const envOwnerId = Number(process.env["ADMIN_ID"]);
    if (
      Number.isFinite(envOwnerId) && envOwnerId > 0 &&
      user.telegramId === envOwnerId && adminTid !== envOwnerId &&
      ["ban", "warn", "adjustBalance"].includes(action)
    ) {
      res.status(403).json({ error: "Cannot modify the owner account" });
      return;
    }
    // No self-credit: an admin must not top up their own wallet.
    if (action === "adjustBalance" && user.telegramId === adminTid && Number(body.amount) > 0) {
      res.status(400).json({ error: "Cannot credit your own wallet" });
      return;
    }

    if (action === "ban") {
      await users.updateOne({ _id: user._id }, { $set: { isBlocked: true } });
      await writeAudit(adminTid, "BAN_USER", String(user.telegramId), {
        reason: body.reason ?? "No reason given",
      });
      res.json({ ok: true, isBlocked: true });
      return;
    }

    if (action === "unban") {
      await users.updateOne(
        { _id: user._id },
        { $set: { isBlocked: false, warningsCount: 0 } },
      );
      await writeAudit(adminTid, "UNBAN_USER", String(user.telegramId), {});
      res.json({ ok: true, isBlocked: false, warningsCount: 0 });
      return;
    }

    if (action === "warn") {
      const newCount = (user.warningsCount ?? 0) + 1;
      const autoBanned = newCount >= 3;
      await users.updateOne(
        { _id: user._id },
        { $set: { warningsCount: newCount, ...(autoBanned ? { isBlocked: true } : {}) } },
      );
      await writeAudit(adminTid, "WARN_USER", String(user.telegramId), {
        reason: body.reason ?? "No reason given",
        warningsCount: newCount,
        autoBanned,
      });
      res.json({ ok: true, warningsCount: newCount, autoBanned });
      return;
    }

    if (action === "unwarn") {
      const newCount = Math.max(0, (user.warningsCount ?? 1) - 1);
      const unblock = newCount < 3 && user.isBlocked;
      await users.updateOne(
        { _id: user._id },
        { $set: { warningsCount: newCount, ...(unblock ? { isBlocked: false } : {}) } },
      );
      await writeAudit(adminTid, "UNWARN_USER", String(user.telegramId), { newCount });
      res.json({ ok: true, warningsCount: newCount });
      return;
    }

    if (action === "adjustBalance") {
      const amount = Number(body.amount);
      if (!Number.isInteger(amount) || amount === 0 || Math.abs(amount) > 10_000_000) {
        res.status(400).json({ error: "amount must be a non-zero integer within ±10,000,000" });
        return;
      }
      const note = typeof body.note === "string" && body.note.trim() ? body.note.trim() : "Admin adjustment";

      // Atomic balance mutation: for debits, guard balanceKS >= |amount| inside
      // the filter so concurrent adjustments cannot drive the balance negative
      // or lose an update. balanceBefore/After are derived from the returned doc.
      const filter =
        amount < 0
          ? { _id: user._id, balanceKS: { $gte: Math.abs(amount) } }
          : { _id: user._id };
      const updated = await users.findOneAndUpdate(
        filter as never,
        { $inc: { balanceKS: amount } },
        { returnDocument: "after" },
      );
      if (!updated) {
        res.status(400).json({
          error: `Insufficient balance. Need: ${Math.abs(amount)}`,
        });
        return;
      }
      const after = updated.balanceKS;
      const before = after - amount;

      const txs = await getCollection<TxDoc>("transactions");
      const txId = await uniqueTxId(txs);

      try {
        await txs.insertOne({
        _id: new ObjectId(),
        userId: user._id,
        type: amount > 0 ? "AdminCredit" : "AdminDebit",
        wallet: "KS",
        amount,
        balanceBefore: before,
        balanceAfter: after,
        txId,
        status: "Completed",
        note,
        timestamp: new Date(),
        } as never);
      } catch (ledgerErr) {
        // Compensate so balance never moves without a ledger entry.
        await users.updateOne({ _id: user._id }, { $inc: { balanceKS: -amount } }).catch(() => {});
        throw ledgerErr;
      }

      await writeAudit(adminTid, amount > 0 ? "ADMIN_CREDIT" : "ADMIN_DEBIT", String(user.telegramId), {
        amount,
        note,
      });

      res.json({ ok: true, balanceKS: after, amount });
      return;
    }

    res.status(400).json({ error: "Unknown action" });
  } catch (err) {
    logger.error({ err }, "admin user patch error");
    res.status(500).json({ error: "Internal error" });
  }
});

// ── Analytics (parity with bot AnalyticsService) ──────────────────────────────

const TZ = "Asia/Rangoon";
const MMT_OFFSET_MS = 6.5 * 3_600_000; // UTC+6:30

interface ProductProfitDoc {
  _id: ObjectId;
  name?: string | null;
  category?: string | null;
  region?: string | null;
  baseProfitKS?: number | null;
  profitMargin?: number | null;
  profitMode?: string | null;
}

function analyticsDateRange(period: string): { start: Date; end: Date; label: string } {
  const now = new Date();
  if (period === "today") {
    const mmtNow = new Date(now.getTime() + MMT_OFFSET_MS);
    const dateStr = mmtNow.toISOString().split("T")[0]!;
    const start = new Date(new Date(`${dateStr}T00:00:00.000Z`).getTime() - MMT_OFFSET_MS);
    return { start, end: now, label: `Today (${dateStr} MMT)` };
  }
  if (period === "yesterday") {
    const mmtYest = new Date(now.getTime() + MMT_OFFSET_MS - 86_400_000);
    const dateStr = mmtYest.toISOString().split("T")[0]!;
    const start = new Date(new Date(`${dateStr}T00:00:00.000Z`).getTime() - MMT_OFFSET_MS);
    const end = new Date(start.getTime() + 86_400_000 - 1);
    return { start, end, label: `Yesterday (${dateStr} MMT)` };
  }
  if (period === "week") {
    const start = new Date(now.getTime() - 7 * 86_400_000);
    return { start, end: now, label: "Last 7 Days" };
  }
  const start = new Date(now.getTime() - 30 * 86_400_000);
  return { start, end: now, label: "Last 30 Days" };
}

// GET /store/admin/analytics?period=today|yesterday|week|month
router.get("/admin/analytics", telegramAuth, adminAuth, requireManager, async (req, res) => {
  try {
    const allowed = new Set(["today", "yesterday", "week", "month"]);
    const period = allowed.has(String(req.query["period"])) ? String(req.query["period"]) : "month";
    const { start, end, label } = analyticsDateRange(period);
    const dateMatch = { timestamp: { $gte: start, $lte: end } };

    const orders = await getCollection<OrderDoc & { amount?: number; productId?: ObjectId; promoDiscount?: number; tierDiscount?: number; quantity?: number }>("orders");
    const txs = await getCollection<TxDoc>("transactions");
    const users = await getCollection<UserDoc>("users");
    const products = await getCollection<ProductProfitDoc>("products");

    const [
      successOrders,
      refundAgg,
      topupAgg,
      topProducts,
      categories,
      gateway,
      trendOrders,
      trendTopups,
      velocity,
      cancelled,
      totalInRange,
      newUsers,
      totalUsers,
      activeUserIds,
      tierBreakdown,
    ] = await Promise.all([
      orders.find({ ...dateMatch, status: "Success" }).project({ amount: 1, productId: 1, promoDiscount: 1, tierDiscount: 1, quantity: 1 }).toArray(),
      txs.aggregate([
        { $match: { ...dateMatch, type: "Refund" } },
        { $group: { _id: null, total: { $sum: { $abs: "$amount" } }, count: { $sum: 1 } } },
      ]).toArray(),
      txs.aggregate([
        { $match: { ...dateMatch, type: "Topup", status: "Completed" } },
        { $group: { _id: null, total: { $sum: "$amount" }, count: { $sum: 1 } } },
      ]).toArray(),
      orders.aggregate([
        { $match: { ...dateMatch, status: "Success" } },
        { $group: { _id: "$productId", revenue: { $sum: "$amount" }, count: { $sum: 1 } } },
        { $sort: { revenue: -1 } },
        { $limit: 10 },
        { $lookup: { from: "products", localField: "_id", foreignField: "_id", as: "product" } },
        { $unwind: { path: "$product", preserveNullAndEmptyArrays: true } },
        {
          $project: {
            name: { $ifNull: ["$product.name", "Unknown"] },
            category: { $ifNull: ["$product.category", "—"] },
            revenue: 1,
            count: 1,
            avgOrder: { $divide: ["$revenue", "$count"] },
          },
        },
      ]).toArray(),
      orders.aggregate([
        { $match: { ...dateMatch, status: "Success" } },
        { $lookup: { from: "products", localField: "productId", foreignField: "_id", as: "product" } },
        { $unwind: { path: "$product", preserveNullAndEmptyArrays: true } },
        { $group: { _id: { $ifNull: ["$product.category", "Unknown"] }, revenue: { $sum: "$amount" }, count: { $sum: 1 } } },
        { $sort: { revenue: -1 } },
      ]).toArray(),
      txs.aggregate([
        { $match: { ...dateMatch, type: "Topup", status: "Completed" } },
        { $group: { _id: { $ifNull: ["$paymentMethod", "Unknown"] }, total: { $sum: "$amount" }, count: { $sum: 1 } } },
        { $sort: { total: -1 } },
      ]).toArray(),
      orders.aggregate([
        { $match: { ...dateMatch, status: "Success" } },
        { $group: { _id: { $dateToString: { format: "%Y-%m-%d", date: "$timestamp", timezone: TZ } }, revenue: { $sum: "$amount" }, count: { $sum: 1 } } },
        { $sort: { _id: 1 } },
      ]).toArray(),
      txs.aggregate([
        { $match: { ...dateMatch, type: "Topup", status: "Completed" } },
        { $group: { _id: { $dateToString: { format: "%Y-%m-%d", date: "$timestamp", timezone: TZ } }, total: { $sum: "$amount" }, count: { $sum: 1 } } },
        { $sort: { _id: 1 } },
      ]).toArray(),
      orders.aggregate([
        { $match: { ...dateMatch, status: "Success" } },
        { $group: { _id: { $mod: [{ $add: [{ $hour: { date: "$timestamp", timezone: TZ } }, 1] }, 24] }, count: { $sum: 1 }, revenue: { $sum: "$amount" } } },
        { $sort: { count: -1 } },
        { $limit: 1 },
      ]).toArray(),
      orders.countDocuments({ ...dateMatch, status: { $in: ["Cancelled", "Refunded"] } }),
      orders.countDocuments({ ...dateMatch }),
      users.countDocuments({ createdAt: { $gte: start, $lte: end } }),
      users.countDocuments({}),
      orders.distinct("userId", { ...dateMatch }),
      users.aggregate([
        { $group: { _id: "$membershipTier", count: { $sum: 1 } } },
        { $sort: { count: -1 } },
      ]).toArray(),
    ]);

    // Profit estimate (mirror bot logic): profit per order via product margin
    const pids = [...new Set(successOrders.map((o) => o.productId?.toString()).filter(Boolean))].map((s) => new ObjectId(s as string));
    const prodDocs = pids.length ? await products.find({ _id: { $in: pids } }).toArray() : [];
    const profitById = new Map(prodDocs.map((p) => [p._id.toString(), p]));

    let grossRevenue = 0;
    let estimatedCOGS = 0;
    let promoDiscountSum = 0;
    let tierDiscountSum = 0;
    for (const o of successOrders) {
      const amt = o.amount ?? 0;
      grossRevenue += amt;
      promoDiscountSum += o.promoDiscount ?? 0;
      tierDiscountSum += o.tierDiscount ?? 0;
      const p = o.productId ? profitById.get(o.productId.toString()) : undefined;
      if (!p) { estimatedCOGS += amt * 0.75; continue; }
      if (p.baseProfitKS) {
        const profit = p.baseProfitKS * (o.quantity || 1);
        estimatedCOGS += Math.max(0, amt - profit);
      } else if (p.profitMode === "percentage" && (p.profitMargin ?? 0) > 0) {
        estimatedCOGS += amt * (1 - (p.profitMargin ?? 0) / 100);
      } else {
        estimatedCOGS += amt * 0.75;
      }
    }

    const refunds = (refundAgg[0] as { total: number; count: number } | undefined) ?? { total: 0, count: 0 };
    const topups = (topupAgg[0] as { total: number; count: number } | undefined) ?? { total: 0, count: 0 };
    const netRevenue = grossRevenue - refunds.total;
    const netProfit = netRevenue - estimatedCOGS;

    // Merge daily trend
    const trendMap = new Map<string, { date: string; revenue: number; orders: number; topups: number }>();
    for (const o of trendOrders as Array<{ _id: string; revenue: number; count: number }>) {
      trendMap.set(o._id, { date: o._id, revenue: o.revenue, orders: o.count, topups: 0 });
    }
    for (const t of trendTopups as Array<{ _id: string; total: number }>) {
      const cur = trendMap.get(t._id) ?? { date: t._id, revenue: 0, orders: 0, topups: 0 };
      cur.topups = t.total;
      trendMap.set(t._id, cur);
    }
    const trend = [...trendMap.values()].sort((a, b) => a.date.localeCompare(b.date));

    const peakRow = velocity[0] as { _id: number; count: number; revenue: number } | undefined;

    res.json({
      meta: { period, label, from: start, to: end, generatedAt: new Date() },
      revenue: {
        grossRevenue,
        estimatedCOGS: Math.round(estimatedCOGS),
        netRevenue,
        netProfit: Math.round(netProfit),
        estimatedMarginPct: grossRevenue > 0 ? Math.round((netProfit / grossRevenue) * 100) : 0,
        refunds,
        topups,
        orderCount: successOrders.length,
        discounts: { promo: promoDiscountSum, tier: tierDiscountSum },
      },
      products: topProducts,
      categories: categories.map((c) => ({ category: c["_id"], revenue: c["revenue"], count: c["count"] })),
      users: {
        newUsers,
        totalUsers,
        activeUsers: activeUserIds.length,
        tierBreakdown: tierBreakdown.map((t) => ({ tier: t["_id"] ?? "Unknown", count: t["count"] })),
      },
      gateway: gateway.map((g) => ({ method: g["_id"], total: g["total"], count: g["count"] })),
      trend,
      cancellation: { cancelled, total: totalInRange, rate: totalInRange > 0 ? Math.round((cancelled / totalInRange) * 100) : 0 },
      peak: peakRow ? { hour: peakRow._id, count: peakRow.count, revenue: peakRow.revenue } : null,
    });
  } catch (err) {
    logger.error({ err }, "admin analytics error");
    res.status(500).json({ error: "Internal error" });
  }
});

// ── Config: Referral Tiers + Spin Rewards ────────────────────────────────────
// Reads/writes the SAME shared singletons the bot uses:
//   • referral tiers  → `systemstatuses` { _id: "global" }.referralTiers
//   • spin rewards    → `gameconfigs`    { _id: "global" } (weights + custom prizes)
// Any edit here is honored live by both the bot and the mini app.

interface ReferralTier {
  minRefs: number;
  rate: number;
  label: string;
  emoji: string;
}

interface SystemStatusConfigDoc {
  _id: string;
  referralTiers?: ReferralTier[];
}

interface CustomSpinPrizeDoc {
  _id?: ObjectId;
  label: string;
  type: "coin" | "ks" | "spin" | "none";
  value?: number;
  weight?: number;
}

interface GameConfigConfigDoc {
  _id: string;
  spinCostCoins?: number;
  spinWeightThanks?: number;
  spinWeightCoins50?: number;
  spinWeightCoins200?: number;
  spinWeightCoins500?: number;
  spinWeightKS1000?: number;
  spinWeightKS5000?: number;
  spinWeightFreeSpin?: number;
  customSpinPrizes?: CustomSpinPrizeDoc[];
}

const DEFAULT_REFERRAL_TIERS: ReferralTier[] = [
  { minRefs: 1, rate: 2, label: "Bronze", emoji: "🥉" },
  { minRefs: 6, rate: 3, label: "Silver", emoji: "🥈" },
  { minRefs: 16, rate: 5, label: "Gold", emoji: "🥇" },
];

// Default weight for each of the seven built-in spin prizes (matches bot).
const SPIN_WEIGHT_DEFAULTS: Record<string, number> = {
  spinWeightThanks: 55,
  spinWeightCoins50: 25,
  spinWeightCoins200: 10,
  spinWeightCoins500: 5,
  spinWeightKS1000: 3,
  spinWeightKS5000: 1,
  spinWeightFreeSpin: 1,
};

const SPIN_PRIZE_TYPES = ["coin", "ks", "spin", "none"] as const;

// GET /store/admin/config — current referral tiers + spin config
router.get("/admin/config", telegramAuth, adminAuth, requireManager, async (_req, res) => {
  try {
    const statusColl = await getCollection<SystemStatusConfigDoc>("systemstatuses");
    const gameColl = await getCollection<GameConfigConfigDoc>("gameconfigs");
    const [status, game] = await Promise.all([
      statusColl.findOne({ _id: "global" }),
      gameColl.findOne({ _id: "global" }),
    ]);

    const referralTiers =
      Array.isArray(status?.referralTiers) && status.referralTiers.length > 0
        ? status.referralTiers
        : DEFAULT_REFERRAL_TIERS;

    res.json({
      referralTiers: referralTiers.map((t) => ({
        minRefs: t.minRefs,
        rate: t.rate,
        label: t.label,
        emoji: t.emoji ?? "🏅",
      })),
      spin: {
        spinCostCoins:
          typeof game?.spinCostCoins === "number" ? game.spinCostCoins : 150,
        weights: {
          thanks: game?.spinWeightThanks ?? SPIN_WEIGHT_DEFAULTS["spinWeightThanks"],
          coins50: game?.spinWeightCoins50 ?? SPIN_WEIGHT_DEFAULTS["spinWeightCoins50"],
          coins200: game?.spinWeightCoins200 ?? SPIN_WEIGHT_DEFAULTS["spinWeightCoins200"],
          coins500: game?.spinWeightCoins500 ?? SPIN_WEIGHT_DEFAULTS["spinWeightCoins500"],
          ks1000: game?.spinWeightKS1000 ?? SPIN_WEIGHT_DEFAULTS["spinWeightKS1000"],
          ks5000: game?.spinWeightKS5000 ?? SPIN_WEIGHT_DEFAULTS["spinWeightKS5000"],
          freeSpin: game?.spinWeightFreeSpin ?? SPIN_WEIGHT_DEFAULTS["spinWeightFreeSpin"],
        },
        customPrizes: (game?.customSpinPrizes ?? []).map((c) => ({
          id: c._id?.toString() ?? "",
          label: c.label,
          type: c.type,
          value: c.value ?? 0,
          weight: c.weight ?? 0,
        })),
      },
    });
  } catch (err) {
    logger.error({ err }, "admin get config error");
    res.status(500).json({ error: "Internal error" });
  }
});

// PUT /store/admin/config/referral-tiers — { tiers: [{minRefs,rate,label,emoji}] }
router.put("/admin/config/referral-tiers", telegramAuth, adminAuth, requireManager, async (req, res) => {
  try {
    const body = req.body as { tiers?: unknown };
    if (!Array.isArray(body.tiers) || body.tiers.length === 0) {
      res.status(400).json({ error: "tiers must be a non-empty array" });
      return;
    }
    if (body.tiers.length > 10) {
      res.status(400).json({ error: "Too many tiers (max 10)" });
      return;
    }

    const cleaned: ReferralTier[] = [];
    for (const raw of body.tiers) {
      const t = raw as Record<string, unknown>;
      const minRefs = Math.floor(Number(t["minRefs"]));
      const rate = Number(t["rate"]);
      const label = String(t["label"] ?? "").trim();
      const emoji = String(t["emoji"] ?? "🏅").trim() || "🏅";
      if (!Number.isFinite(minRefs) || minRefs < 0) {
        res.status(400).json({ error: "Each tier needs a valid minRefs (>= 0)" });
        return;
      }
      if (!Number.isFinite(rate) || rate < 0 || rate > 100) {
        res.status(400).json({ error: "Each tier needs a valid rate (0-100)" });
        return;
      }
      if (!label) {
        res.status(400).json({ error: "Each tier needs a label" });
        return;
      }
      cleaned.push({ minRefs, rate, label, emoji });
    }
    cleaned.sort((a, b) => a.minRefs - b.minRefs);

    const statusColl = await getCollection<SystemStatusConfigDoc>("systemstatuses");
    await statusColl.updateOne(
      { _id: "global" },
      { $set: { referralTiers: cleaned } },
      { upsert: true },
    );

    const admin = req.tgUser as { id: number } | undefined;
    await writeAudit(admin?.id ?? 0, "config_referral_tiers", "global", { tiers: cleaned });

    res.json({ ok: true, referralTiers: cleaned });
  } catch (err) {
    logger.error({ err }, "admin put referral-tiers error");
    res.status(500).json({ error: "Internal error" });
  }
});

// PUT /store/admin/config/spin — { spinCostCoins?, weights?:{thanks,coins50,...} }
router.put("/admin/config/spin", telegramAuth, adminAuth, requireManager, async (req, res) => {
  try {
    const body = req.body as {
      spinCostCoins?: unknown;
      weights?: Record<string, unknown>;
    };

    const update: Partial<GameConfigConfigDoc> = {};

    if (body.spinCostCoins !== undefined) {
      const cost = Math.floor(Number(body.spinCostCoins));
      if (!Number.isFinite(cost) || cost < 0) {
        res.status(400).json({ error: "spinCostCoins must be >= 0" });
        return;
      }
      update.spinCostCoins = cost;
    }

    if (body.weights && typeof body.weights === "object") {
      const map: Record<string, keyof GameConfigConfigDoc> = {
        thanks: "spinWeightThanks",
        coins50: "spinWeightCoins50",
        coins200: "spinWeightCoins200",
        coins500: "spinWeightCoins500",
        ks1000: "spinWeightKS1000",
        ks5000: "spinWeightKS5000",
        freeSpin: "spinWeightFreeSpin",
      };
      for (const [key, field] of Object.entries(map)) {
        const v = body.weights[key];
        if (v === undefined) continue;
        const n = Number(v);
        if (!Number.isFinite(n) || n < 0) {
          res.status(400).json({ error: `Weight "${key}" must be >= 0` });
          return;
        }
        (update as Record<string, number>)[field] = n;
      }
    }

    if (Object.keys(update).length === 0) {
      res.status(400).json({ error: "Nothing to update" });
      return;
    }

    const gameColl = await getCollection<GameConfigConfigDoc>("gameconfigs");
    await gameColl.updateOne({ _id: "global" }, { $set: update }, { upsert: true });

    const admin = req.tgUser as { id: number } | undefined;
    await writeAudit(admin?.id ?? 0, "config_spin", "global", update as Record<string, unknown>);

    res.json({ ok: true, updated: update });
  } catch (err) {
    logger.error({ err }, "admin put spin config error");
    res.status(500).json({ error: "Internal error" });
  }
});

// POST /store/admin/config/spin/prizes — add a custom prize
router.post("/admin/config/spin/prizes", telegramAuth, adminAuth, requireManager, async (req, res) => {
  try {
    const body = req.body as {
      label?: unknown;
      type?: unknown;
      value?: unknown;
      weight?: unknown;
    };
    const label = String(body.label ?? "").trim();
    const type = String(body.type ?? "");
    const value = Math.floor(Number(body.value ?? 0));
    const weight = Number(body.weight ?? 1);

    if (!label) {
      res.status(400).json({ error: "label is required" });
      return;
    }
    if (!SPIN_PRIZE_TYPES.includes(type as (typeof SPIN_PRIZE_TYPES)[number])) {
      res.status(400).json({ error: "type must be coin, ks, spin or none" });
      return;
    }
    if (!Number.isFinite(value) || value < 0) {
      res.status(400).json({ error: "value must be >= 0" });
      return;
    }
    if (!Number.isFinite(weight) || weight < 0) {
      res.status(400).json({ error: "weight must be >= 0" });
      return;
    }

    const prize: CustomSpinPrizeDoc = {
      _id: new ObjectId(),
      label,
      type: type as CustomSpinPrizeDoc["type"],
      value,
      weight,
    };

    const gameColl = await getCollection<GameConfigConfigDoc>("gameconfigs");
    await gameColl.updateOne(
      { _id: "global" },
      { $push: { customSpinPrizes: prize } },
      { upsert: true },
    );

    const admin = req.tgUser as { id: number } | undefined;
    await writeAudit(admin?.id ?? 0, "config_spin_prize_add", "global", { prize });

    res.json({
      ok: true,
      prize: {
        id: prize._id?.toString() ?? "",
        label: prize.label,
        type: prize.type,
        value: prize.value,
        weight: prize.weight,
      },
    });
  } catch (err) {
    logger.error({ err }, "admin add spin prize error");
    res.status(500).json({ error: "Internal error" });
  }
});

// DELETE /store/admin/config/spin/prizes/:prizeId — remove a custom prize
router.delete("/admin/config/spin/prizes/:prizeId", telegramAuth, adminAuth, requireManager, async (req, res) => {
  try {
    const prizeId = String(req.params["prizeId"]);
    if (!ObjectId.isValid(prizeId)) {
      res.status(400).json({ error: "Invalid prize id" });
      return;
    }

    const gameColl = await getCollection<GameConfigConfigDoc>("gameconfigs");
    const result = await gameColl.updateOne(
      { _id: "global" },
      { $pull: { customSpinPrizes: { _id: new ObjectId(prizeId) } } },
    );

    if (result.modifiedCount === 0) {
      res.status(404).json({ error: "Prize not found" });
      return;
    }

    const admin = req.tgUser as { id: number } | undefined;
    await writeAudit(admin?.id ?? 0, "config_spin_prize_remove", "global", { prizeId });

    res.json({ ok: true });
  } catch (err) {
    logger.error({ err }, "admin remove spin prize error");
    res.status(500).json({ error: "Internal error" });
  }
});

// ═══════════════════════════════════════════════════════════════════════════
// Gateway Control (payment on/off) — mirrors bot /setgateway + /setgatewaynote.
// Reads/writes the SHARED `systemstatuses` { _id: "global" } singleton so the
// bot and mini-app enforce the same gateway availability.
// ═══════════════════════════════════════════════════════════════════════════

type GatewayStatus = "Online" | "Busy" | "Offline";

interface GatewayStatusDoc {
  _id: string;
  kpayStatus?: GatewayStatus;
  waveStatus?: GatewayStatus;
  ayaStatus?: GatewayStatus;
  cbStatus?: GatewayStatus;
  gatewayNote?: string | null;
}

const GATEWAY_STATUSES: GatewayStatus[] = ["Online", "Busy", "Offline"];

// method key → SystemStatus field
const GATEWAY_FIELDS: Record<string, keyof GatewayStatusDoc> = {
  kpay: "kpayStatus",
  wave: "waveStatus",
  aya: "ayaStatus",
  cb: "cbStatus",
};

// GET /store/admin/gateways — current gateway statuses + note
router.get("/admin/gateways", telegramAuth, adminAuth, requireOwner, async (_req, res) => {
  try {
    const statusColl = await getCollection<GatewayStatusDoc>("systemstatuses");
    const doc = await statusColl.findOne({ _id: "global" });
    res.json({
      gateways: {
        kpay: doc?.kpayStatus ?? "Online",
        wave: doc?.waveStatus ?? "Online",
        aya: doc?.ayaStatus ?? "Online",
        cb: doc?.cbStatus ?? "Online",
      },
      note: doc?.gatewayNote ?? null,
    });
  } catch (err) {
    logger.error({ err }, "admin get gateways error");
    res.status(500).json({ error: "Internal error" });
  }
});

// PUT /store/admin/gateways — { gateways?: {kpay,wave,aya,cb}, note?: string|null }
router.put("/admin/gateways", telegramAuth, adminAuth, requireOwner, async (req, res) => {
  try {
    const body = req.body as {
      gateways?: Record<string, unknown>;
      note?: unknown;
    };

    const update: Partial<GatewayStatusDoc> = {};

    if (body.gateways && typeof body.gateways === "object") {
      for (const [key, field] of Object.entries(GATEWAY_FIELDS)) {
        const v = body.gateways[key];
        if (v === undefined) continue;
        const status = String(v);
        if (!GATEWAY_STATUSES.includes(status as GatewayStatus)) {
          res.status(400).json({ error: `Invalid status for ${key}` });
          return;
        }
        (update as Record<string, GatewayStatus>)[field] = status as GatewayStatus;
      }
    }

    if (body.note !== undefined) {
      const note = body.note === null ? null : String(body.note).trim();
      update.gatewayNote = note && note.length > 0 ? note : null;
    }

    if (Object.keys(update).length === 0) {
      res.status(400).json({ error: "Nothing to update" });
      return;
    }

    const statusColl = await getCollection<GatewayStatusDoc>("systemstatuses");
    await statusColl.updateOne({ _id: "global" }, { $set: update }, { upsert: true });

    const admin = req.tgUser as { id: number } | undefined;
    await writeAudit(admin?.id ?? 0, "config_gateways", "global", update as Record<string, unknown>);

    res.json({ ok: true, updated: update });
  } catch (err) {
    logger.error({ err }, "admin put gateways error");
    res.status(500).json({ error: "Internal error" });
  }
});

// ═══════════════════════════════════════════════════════════════════════════
// Financial Export (CSV) — mirrors bot FinancialExportService. Builds a
// period-based financial report from the SHARED `orders`/`transactions`/`users`
// collections and returns it as a downloadable CSV (UTF-8 with BOM).
// Order revenue uses status "Success"; top-ups use type Topup + status Completed
// (same conventions as GET /admin/analytics).
// ═══════════════════════════════════════════════════════════════════════════

interface OrderExportDoc {
  _id: ObjectId;
  userId: ObjectId;
  productId?: ObjectId;
  productName?: string | null;
  status: string;
  amount?: number;
  originalAmount?: number;
  promoDiscount?: number;
  tierDiscount?: number;
  quantity?: number;
  timestamp: Date;
}

const EXPORT_TZ = "Asia/Rangoon";

function mmtDate(d: Date): string {
  return new Date(d).toLocaleDateString("en-GB", { timeZone: EXPORT_TZ });
}
function mmtDatetime(d: Date): string {
  return new Date(d).toLocaleString("en-GB", { timeZone: EXPORT_TZ });
}

function exportDateRange(
  period: string,
  from?: string,
  to?: string,
): { start: Date; end: Date; label: string } {
  const now = new Date();
  if (period === "custom" && from && to) {
    const start = new Date(`${from}T00:00:00.000Z`);
    const end = new Date(`${to}T23:59:59.999Z`);
    if (!Number.isNaN(start.getTime()) && !Number.isNaN(end.getTime())) {
      return { start, end, label: `${mmtDate(start)} – ${mmtDate(end)}` };
    }
  }
  if (period === "today") {
    const mmtNow = new Date(now.getTime() + 6.5 * 3600_000);
    const midnight = mmtNow.toISOString().split("T")[0] + "T00:00:00.000Z";
    const start = new Date(new Date(midnight).getTime() - 6.5 * 3600_000);
    return { start, end: now, label: `Today (${mmtDate(now)} MMT)` };
  }
  if (period === "week") {
    const start = new Date(now.getTime() - 7 * 86_400_000);
    return { start, end: now, label: `Last 7 Days (${mmtDate(start)} – ${mmtDate(now)} MMT)` };
  }
  const start = new Date(now.getTime() - 30 * 86_400_000);
  return { start, end: now, label: `Last 30 Days (${mmtDate(start)} – ${mmtDate(now)} MMT)` };
}

function csvEsc(val: unknown): string {
  if (val === null || val === undefined) return "";
  let s = String(val);
  // Neutralize spreadsheet formula injection (cells starting with = + - @ tab CR).
  if (/^[=+\-@\t\r]/.test(s)) s = "'" + s;
  return s.includes(",") || s.includes('"') || s.includes("\n")
    ? '"' + s.replace(/"/g, '""') + '"'
    : s;
}
function csvRow(...cols: unknown[]): string {
  return cols.map(csvEsc).join(",");
}

// GET /store/admin/export?period=today|week|month|custom&from=YYYY-MM-DD&to=YYYY-MM-DD
router.get("/admin/export", telegramAuth, adminAuth, requireOwner, async (req, res) => {
  try {
    const period = String(req.query["period"] ?? "month");
    const allowed = ["today", "week", "month", "custom"];
    if (!allowed.includes(period)) {
      res.status(400).json({ error: "Invalid period" });
      return;
    }
    const from = req.query["from"] ? String(req.query["from"]) : undefined;
    const to = req.query["to"] ? String(req.query["to"]) : undefined;
    const { start, end, label } = exportDateRange(period, from, to);

    const dateMatch = { timestamp: { $gte: start, $lte: end } };

    const orders = await getCollection<OrderExportDoc>("orders");
    const txs = await getCollection<TxDoc>("transactions");
    const usersColl = await getCollection<UserDoc>("users");
    const productsColl = await getCollection<{ _id: ObjectId; baseProfitKS?: number | null }>(
      "products",
    );

    const [
      byStatus,
      topupAgg,
      refundAgg,
      successOrders,
      topProductsAgg,
      topCustomersAgg,
      pmAgg,
      trendOrders,
      trendTopups,
      newUsers,
    ] = await Promise.all([
      orders
        .aggregate<{ _id: string; count: number; amount: number }>([
          { $match: dateMatch },
          { $group: { _id: "$status", count: { $sum: 1 }, amount: { $sum: "$amount" } } },
        ])
        .toArray(),
      txs
        .aggregate<{ total: number; count: number }>([
          { $match: { ...dateMatch, type: "Topup", status: "Completed" } },
          { $group: { _id: null, total: { $sum: "$amount" }, count: { $sum: 1 } } },
        ])
        .toArray(),
      txs
        .aggregate<{ total: number; count: number }>([
          { $match: { ...dateMatch, type: "Refund" } },
          { $group: { _id: null, total: { $sum: { $abs: "$amount" } }, count: { $sum: 1 } } },
        ])
        .toArray(),
      orders
        .find({ ...dateMatch, status: "Success" })
        .project<{
          amount?: number;
          originalAmount?: number;
          promoDiscount?: number;
          tierDiscount?: number;
        }>({ amount: 1, originalAmount: 1, promoDiscount: 1, tierDiscount: 1 })
        .toArray(),
      orders
        .aggregate<{ _id: ObjectId; revenue: number; count: number; name: string }>([
          { $match: { ...dateMatch, status: "Success" } },
          { $group: { _id: "$productId", revenue: { $sum: "$amount" }, count: { $sum: 1 } } },
          { $sort: { revenue: -1 } },
          { $limit: 10 },
          { $lookup: { from: "products", localField: "_id", foreignField: "_id", as: "product" } },
          { $unwind: { path: "$product", preserveNullAndEmptyArrays: true } },
          {
            $project: {
              name: { $ifNull: ["$product.name", "$productName", "Unknown"] },
              revenue: 1,
              count: 1,
            },
          },
        ])
        .toArray(),
      orders
        .aggregate<{
          spent: number;
          orders: number;
          username: string;
          telegramId: number | string;
          tier: string;
        }>([
          { $match: { ...dateMatch, status: "Success" } },
          { $group: { _id: "$userId", spent: { $sum: "$amount" }, orders: { $sum: 1 } } },
          { $sort: { spent: -1 } },
          { $limit: 10 },
          { $lookup: { from: "users", localField: "_id", foreignField: "_id", as: "user" } },
          { $unwind: { path: "$user", preserveNullAndEmptyArrays: true } },
          {
            $project: {
              username: { $ifNull: ["$user.username", "—"] },
              telegramId: { $ifNull: ["$user.telegramId", "—"] },
              tier: { $ifNull: ["$user.membershipTier", "—"] },
              spent: 1,
              orders: 1,
            },
          },
        ])
        .toArray(),
      txs
        .aggregate<{ _id: string; total: number; count: number }>([
          { $match: { ...dateMatch, type: "Topup", status: "Completed" } },
          { $group: { _id: "$paymentMethod", total: { $sum: "$amount" }, count: { $sum: 1 } } },
          { $sort: { total: -1 } },
        ])
        .toArray(),
      orders
        .aggregate<{ _id: string; revenue: number; orders: number }>([
          { $match: { ...dateMatch, status: "Success" } },
          {
            $group: {
              _id: { $dateToString: { format: "%Y-%m-%d", date: "$timestamp", timezone: EXPORT_TZ } },
              revenue: { $sum: "$amount" },
              orders: { $sum: 1 },
            },
          },
          { $sort: { _id: 1 } },
        ])
        .toArray(),
      txs
        .aggregate<{ _id: string; amount: number; count: number }>([
          { $match: { ...dateMatch, type: "Topup", status: "Completed" } },
          {
            $group: {
              _id: { $dateToString: { format: "%Y-%m-%d", date: "$timestamp", timezone: EXPORT_TZ } },
              amount: { $sum: "$amount" },
              count: { $sum: 1 },
            },
          },
          { $sort: { _id: 1 } },
        ])
        .toArray(),
      usersColl.countDocuments({
        $or: [{ createdAt: { $gte: start, $lte: end } }, { joinDate: { $gte: start, $lte: end } }],
      }),
    ]);

    void productsColl;

    const statusMap: Record<string, { count: number; amount: number }> = {};
    for (const r of byStatus) statusMap[r._id] = { count: r.count, amount: r.amount };
    const completed = statusMap["Success"] ?? { count: 0, amount: 0 };
    const cancelled = statusMap["Cancelled"] ?? { count: 0, amount: 0 };
    const refundedStatus = statusMap["Refunded"] ?? { count: 0, amount: 0 };
    const pending = statusMap["Pending"] ?? { count: 0, amount: 0 };
    const processing = statusMap["Processing"] ?? { count: 0, amount: 0 };

    const topup = topupAgg[0] ?? { total: 0, count: 0 };
    const refund = refundAgg[0] ?? { total: 0, count: 0 };

    let grossOrderValue = 0;
    let totalPromoDisc = 0;
    let totalTierDisc = 0;
    let ordersWithPromo = 0;
    let ordersWithTier = 0;
    for (const o of successOrders) {
      grossOrderValue += o.originalAmount ?? o.amount ?? 0;
      totalPromoDisc += o.promoDiscount ?? 0;
      totalTierDisc += o.tierDiscount ?? 0;
      if ((o.promoDiscount ?? 0) > 0) ordersWithPromo += 1;
      if ((o.tierDiscount ?? 0) > 0) ordersWithTier += 1;
    }

    const netRevenue = completed.amount - refund.total;
    const totalOrders =
      completed.count + cancelled.count + refundedStatus.count + pending.count + processing.count;

    const fmt = (n: number) => Math.round(n).toLocaleString();
    const dash = csvRow("--------------------");
    const lines: string[] = [];

    lines.push(csvRow("Mental Gaming Store — Financial Report"));
    lines.push(csvRow("Period", label));
    lines.push(csvRow("Generated", mmtDatetime(new Date()) + " MMT"));
    lines.push(csvRow("From", mmtDatetime(start) + " MMT"));
    lines.push(csvRow("To", mmtDatetime(end) + " MMT"));

    lines.push("", "REVENUE SUMMARY", dash);
    lines.push(csvRow("Metric", "Amount (KS)", "Count"));
    lines.push(csvRow("Gross Revenue (Completed Orders)", fmt(completed.amount), completed.count));
    lines.push(csvRow("Total Refunds", fmt(refund.total), refund.count));
    lines.push(csvRow("Net Revenue", fmt(netRevenue), ""));
    lines.push(csvRow("Top-ups Collected", fmt(topup.total), topup.count));
    lines.push(csvRow("New Users", "", newUsers));

    lines.push("", "ORDERS BREAKDOWN", dash);
    lines.push(csvRow("Status", "Count", "Amount (KS)"));
    lines.push(csvRow("Completed (Success)", completed.count, fmt(completed.amount)));
    lines.push(csvRow("Processing", processing.count, "—"));
    lines.push(csvRow("Cancelled", cancelled.count, fmt(cancelled.amount)));
    lines.push(csvRow("Refunded", refundedStatus.count, fmt(refundedStatus.amount)));
    lines.push(csvRow("Pending", pending.count, "—"));
    lines.push(csvRow("TOTAL", totalOrders, fmt(completed.amount + cancelled.amount + refundedStatus.amount)));

    lines.push("", "DISCOUNT ANALYSIS", dash);
    lines.push(csvRow("Metric", "Amount (KS)", "Orders"));
    lines.push(csvRow("Gross Order Value (pre-discount)", fmt(grossOrderValue), ""));
    lines.push(csvRow("Tier Discounts Applied", fmt(totalTierDisc), ordersWithTier));
    lines.push(csvRow("Promo Discounts Applied", fmt(totalPromoDisc), ordersWithPromo));
    lines.push(csvRow("Total Discounts", fmt(totalTierDisc + totalPromoDisc), ""));

    lines.push("", "TOP PRODUCTS BY REVENUE", dash);
    lines.push(csvRow("Rank", "Product Name", "Orders", "Revenue (KS)"));
    topProductsAgg.forEach((p, i) => lines.push(csvRow(i + 1, p.name, p.count, fmt(p.revenue))));

    lines.push("", "TOP CUSTOMERS BY SPENDING", dash);
    lines.push(csvRow("Rank", "Username", "Telegram ID", "Tier", "Orders", "Total Spent (KS)"));
    topCustomersAgg.forEach((c, i) =>
      lines.push(csvRow(i + 1, c.username, c.telegramId, c.tier, c.orders, fmt(c.spent))),
    );

    lines.push("", "PAYMENT METHODS (TOP-UPS)", dash);
    lines.push(csvRow("Method", "Transactions", "Total Collected (KS)"));
    for (const pm of pmAgg) lines.push(csvRow(pm._id || "Unknown", pm.count, fmt(pm.total)));

    lines.push("", "DAILY REVENUE TREND", dash);
    lines.push(csvRow("Date (MMT)", "Orders Completed", "Order Revenue (KS)", "Top-ups", "Topup Amount (KS)"));
    const trendMap: Record<string, { revenue: number; orders: number; topups: number; topupCount: number }> = {};
    for (const o of trendOrders)
      trendMap[o._id] = { revenue: o.revenue, orders: o.orders, topups: 0, topupCount: 0 };
    for (const t of trendTopups) {
      if (!trendMap[t._id]) trendMap[t._id] = { revenue: 0, orders: 0, topups: 0, topupCount: 0 };
      trendMap[t._id]!.topups = t.amount;
      trendMap[t._id]!.topupCount = t.count;
    }
    Object.keys(trendMap)
      .sort()
      .forEach((d) => {
        const row = trendMap[d]!;
        lines.push(csvRow(d, row.orders, fmt(row.revenue), row.topupCount, fmt(row.topups)));
      });

    lines.push("", csvRow("--- End of Report ---"));

    const csv = "\uFEFF" + lines.join("\r\n");

    const admin = req.tgUser as { id: number } | undefined;
    await writeAudit(admin?.id ?? 0, "financial_export", "global", { period, label });

    const stamp = new Date().toISOString().split("T")[0].replace(/-/g, "");
    const filename = `MGS_Report_${period}_${stamp}.csv`;
    res.setHeader("Content-Type", "text/csv; charset=utf-8");
    res.setHeader("Content-Disposition", `attachment; filename="${filename}"`);
    res.send(csv);
  } catch (err) {
    logger.error({ err }, "admin financial export error");
    res.status(500).json({ error: "Internal error" });
  }
});

export default router;
