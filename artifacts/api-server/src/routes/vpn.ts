/**
 * Outline VPN Mini App API — mirrors the bot 🌐 Outline VPN hub exactly
 * (same collections, wallet, trial and pricing rules).
 * Mounted at /store/vpn behind telegramAuth.
 */
import { Router, type IRouter, type Request, type Response } from "express";
import { ObjectId } from "mongodb";
import { getCollection } from "../lib/mongodb";
import { telegramAuth } from "../middlewares/telegramAuth";
import { logger } from "../lib/logger";
import {
  GB, MONTH_DAYS, discountPctForMonths, priceForMonths, remainingDataGb,
  getVpnConfig, ensureDefaultPlans, issueKey, outlineRequest,
  type ServerDoc, type PlanDoc, type KeyDoc,
} from "../lib/vpn";

const router: IRouter = Router();
router.use(telegramAuth);

function safeId(s: unknown): ObjectId | null {
  return typeof s === "string" && ObjectId.isValid(s) ? new ObjectId(s) : null;
}

async function publicKey(k: KeyDoc) {
  const servers = await getCollection<ServerDoc>("outlineservers");
  const plans = await getCollection<PlanDoc>("outlineplans");
  const [server, plan] = await Promise.all([
    servers.findOne({ _id: k.serverId }),
    k.planId ? plans.findOne({ _id: k.planId }) : Promise.resolve(null),
  ]);
  return {
    id: k._id.toString(),
    accessUrl: k.accessUrl,
    isFree: k.isFree,
    status: k.status,
    dataLimitGb: k.dataLimitGb,
    usedBytes: k.usedBytes || 0,
    usedGb: Number(((k.usedBytes || 0) / GB).toFixed(2)),
    expiresAt: k.expiresAt,
    daysLeft: k.expiresAt
      ? Math.ceil((new Date(k.expiresAt).getTime() - Date.now()) / 86400000)
      : null,
    server: server
      ? { id: server._id.toString(), name: server.name, region: server.region || server.name, flag: server.flag || "🌐" }
      : null,
    plan: plan ? { id: plan._id.toString(), name: plan.name, priceKs: plan.priceKs } : null,
  };
}

async function debitWallet(req: Request, amount: number, note: string): Promise<boolean> {
  if (!Number.isFinite(amount) || amount <= 0) return false;
  const u = req.storeUser!;
  // Idempotency: a client retry with the same key must not debit twice.
  const idem = String(req.headers["idempotency-key"] || "").slice(0, 128);
  const txId = idem ? `VPN-${u.telegramId}-${idem}` : null;
  if (txId) {
    const existing = await (await getCollection("transactions")).findOne({ txId });
    if (existing) return false;
  }
  const users = await getCollection("users");
  const debited = await users.findOneAndUpdate(
    { _id: u._id, balanceKS: { $gte: amount } },
    { $inc: { balanceKS: -amount }, $set: { lastActive: new Date() } },
    { returnDocument: "after" }
  );
  if (!debited) return false;
  const txs = await getCollection("transactions");
  const now = new Date();
  try {
    await txs.insertOne({
    _id: new ObjectId(), userId: u._id, type: "Purchase", wallet: "KS", txId,
    amount: -amount, balanceBefore: (debited as unknown as { balanceKS: number }).balanceKS + amount,
    balanceAfter: (debited as unknown as { balanceKS: number }).balanceKS,
    status: "Completed", paymentMethod: null, description: note, note,
    createdAt: now, timestamp: now,
    } as never);
  } catch (err) {
    await users.updateOne({ _id: u._id }, { $inc: { balanceKS: amount } }).catch(() => {});
    throw err;
  }
  return true;
}

async function refundWallet(req: Request, amount: number, note: string): Promise<void> {
  const u = req.storeUser!;
  const users = await getCollection("users");
  const credited = await users.findOneAndUpdate(
    { _id: u._id },
    { $inc: { balanceKS: amount } },
    { returnDocument: "after" }
  );
  const txs = await getCollection("transactions");
  const now = new Date();
  const after = (credited as unknown as { balanceKS: number } | null)?.balanceKS ?? amount;
  await txs.insertOne({
    _id: new ObjectId(), userId: u._id, type: "Refund", wallet: "KS",
    amount, balanceBefore: after - amount, balanceAfter: after,
    status: "Completed", paymentMethod: null, description: note, note,
    createdAt: now, timestamp: now,
  } as never);
}

// GET /store/vpn — hub data: servers, plans, trial, my keys, wallet
router.get("/", async (req: Request, res: Response) => {
  try {
    await ensureDefaultPlans();
    const cfg = await getVpnConfig();
    const serversCol = await getCollection<ServerDoc>("outlineservers");
    const plansCol = await getCollection<PlanDoc>("outlineplans");
    const keysCol = await getCollection<KeyDoc>("outlinekeys");
    const usersCol = await getCollection("users");
    const [servers, plans, keys, me] = await Promise.all([
      serversCol.find({ isActive: true }).sort({ createdAt: 1 }).toArray(),
      plansCol.find({ isActive: true }).sort({ displayOrder: 1, priceKs: 1 }).toArray(),
      keysCol.find({
        telegramId: req.storeUser!.telegramId, status: "active",
        isDisabled: { $ne: true }, deletePending: { $ne: true },
      })
        .sort({ createdAt: -1 }).toArray(),
      usersCol.findOne({ _id: req.storeUser!._id }),
    ]);
    res.json({
      walletKs: (me as { balanceKS?: number } | null)?.balanceKS ?? req.storeUser!.balanceKS,
      trial: {
        enabled: cfg.enabled, dataLimitGb: cfg.dataLimitGb, durationDays: cfg.durationDays,
        claimed: Boolean((me as { vpnTrialClaimedAt?: Date } | null)?.vpnTrialClaimedAt),
      },
      discounts: {
        3: cfg.discount3MonthsPct ?? 5, 6: cfg.discount6MonthsPct ?? 10, 12: cfg.discount12MonthsPct ?? 15,
      },
      servers: servers.map((s) => ({
        id: s._id.toString(), name: s.name, region: s.region || s.name,
        flag: s.flag || "🌐", isOnline: Boolean(s.isOnline), loadPercent: s.loadPercent || 0,
      })),
      plans: plans.map((p) => ({
        id: p._id.toString(), name: p.name, priceKs: p.priceKs,
        dataLimitGb: p.dataLimitGb, deviceLimit: p.deviceLimit ?? null,
        prices: Object.fromEntries([1, 3, 6, 12].map((m) => [m, {
          total: priceForMonths(p.priceKs, m, cfg), discountPct: discountPctForMonths(m, cfg),
        }])),
      })),
      keys: await Promise.all(keys.map(publicKey)),
    });
  } catch (err) {
    logger.error({ err }, "vpn hub failed");
    res.status(500).json({ error: "Failed to load VPN" });
  }
});

// POST /store/vpn/trial
router.post("/trial", async (req: Request, res: Response) => {
  try {
    const cfg = await getVpnConfig();
    if (!cfg.enabled) return res.status(403).json({ error: "Free trial is disabled" });
    const users = await getCollection("users");
    const claimed = await users.findOneAndUpdate(
      { _id: req.storeUser!._id, vpnTrialClaimedAt: null },
      { $set: { vpnTrialClaimedAt: new Date() } },
      { returnDocument: "after" }
    );
    if (!claimed) return res.status(409).json({ error: "Trial already claimed" });
    const serversCol = await getCollection<ServerDoc>("outlineservers");
    const server = await serversCol.find({ isActive: true }).sort({ loadPercent: 1 }).next();
    if (!server) {
      await users.updateOne({ _id: req.storeUser!._id }, { $set: { vpnTrialClaimedAt: null } });
      return res.status(503).json({ error: "No VPN server available yet" });
    }
    try {
      const key = await issueKey({
        userId: req.storeUser!._id, telegramId: req.storeUser!.telegramId,
        server, plan: null, isFree: true, months: 1, pricePaidKs: 0,
        dataLimitGb: cfg.dataLimitGb, durationDays: cfg.durationDays,
      });
      return res.json({ key: await publicKey(key) });
    } catch (err) {
      await users.updateOne({ _id: req.storeUser!._id }, { $set: { vpnTrialClaimedAt: null } });
      throw err;
    }
  } catch (err) {
    logger.error({ err }, "vpn trial failed");
    return res.status(500).json({ error: "Trial claim failed" });
  }
});

// POST /store/vpn/purchase { serverId, planId, months }
router.post("/purchase", async (req: Request, res: Response) => {
  try {
    const serverId = safeId(req.body?.serverId);
    const planId = safeId(req.body?.planId);
    const months = Number(req.body?.months);
    if (![1, 3, 6, 12].includes(months)) return res.status(400).json({ error: "months must be 1, 3, 6 or 12" });
    if (!serverId || !planId) return res.status(400).json({ error: "serverId and planId required" });
    const [server, plan, cfg] = await Promise.all([
      (await getCollection<ServerDoc>("outlineservers")).findOne({ _id: serverId, isActive: true }),
      (await getCollection<PlanDoc>("outlineplans")).findOne({ _id: planId, isActive: true }),
      getVpnConfig(),
    ]);
    if (!server) return res.status(503).json({ error: "Server not available" });
    if (!plan) return res.status(404).json({ error: "Plan not found" });
    const total = priceForMonths(plan.priceKs, months, cfg);
    if (total <= 0) return res.status(400).json({ error: "Invalid plan price" });
    const paid = await debitWallet(req, total, `Outline VPN ${plan.name} x${months}mo (${server.region || server.name})`);
    if (!paid) {
      return res.status(402).json({
        error: "Not enough wallet balance", needed: total, balance: req.storeUser!.balanceKS,
      });
    }
    try {
      const key = await issueKey({
        userId: req.storeUser!._id, telegramId: req.storeUser!.telegramId,
        server, plan, isFree: false, months, pricePaidKs: total,
        dataLimitGb: plan.dataLimitGb ? plan.dataLimitGb * months : null,
        durationDays: MONTH_DAYS * months,
      });
      return res.json({ key: await publicKey(key), total });
    } catch (err) {
      await refundWallet(req, total, "Outline VPN purchase refund (server error)");
      throw err;
    }
  } catch (err) {
    logger.error({ err }, "vpn purchase failed");
    return res.status(500).json({ error: "Purchase failed" });
  }
});

// POST /store/vpn/keys/:id/renew { months }
router.post("/keys/:id/renew", async (req: Request, res: Response) => {
  try {
    const keyId = safeId(req.params["id"]);
    const months = Number(req.body?.months);
    if (![1, 3, 6, 12].includes(months)) return res.status(400).json({ error: "months must be 1, 3, 6 or 12" });
    if (!keyId) return res.status(400).json({ error: "Invalid key id" });
    const keysCol = await getCollection<KeyDoc>("outlinekeys");
    const key = await keysCol.findOne({ _id: keyId, telegramId: req.storeUser!.telegramId });
    if (!key || !key.planId || key.status !== "active" || key.isDisabled || key.deletePending) {
      return res.status(404).json({ error: "Key not renewable" });
    }
    const [plan, cfg, server] = await Promise.all([
      (await getCollection<PlanDoc>("outlineplans")).findOne({ _id: key.planId }),
      getVpnConfig(),
      (await getCollection<ServerDoc>("outlineservers")).findOne({ _id: key.serverId }),
    ]);
    if (!plan) return res.status(404).json({ error: "Plan not found" });
    const total = priceForMonths(plan.priceKs, months, cfg);
    if (total <= 0) return res.status(400).json({ error: "Invalid plan price" });
    const paid = await debitWallet(req, total, `Outline VPN renew ${plan.name} x${months}mo`);
    if (!paid) {
      return res.status(402).json({
        error: "Not enough wallet balance", needed: total, balance: req.storeUser!.balanceKS,
      });
    }
    try {
      const base = key.expiresAt && new Date(key.expiresAt) > new Date()
        ? new Date(key.expiresAt) : new Date();
      const set: Record<string, unknown> = {
        expiresAt: new Date(base.getTime() + MONTH_DAYS * months * 86400000),
        status: "active", isDisabled: false,
        notifiedExpiry3d: false, notifiedExpiry1d: false,
        notifiedData80: false, notifiedData100: false,
        updatedAt: new Date(),
      };
      if (plan.dataLimitGb) {
        const newLimit = (key.dataLimitGb || 0) + plan.dataLimitGb * months;
        set["dataLimitGb"] = newLimit;
        if (!server) throw new Error("VPN server not found");
        await outlineRequest(server, "PUT", `/access-keys/${key.keyId}/data-limit`, {
          limit: { bytes: Math.round(newLimit * GB) },
        });
      }
      await keysCol.updateOne(
        { _id: key._id },
        { $set: set, $inc: { months, pricePaidKs: total } }
      );
      const updated = await keysCol.findOne({ _id: key._id });
      return res.json({ key: await publicKey(updated!), total });
    } catch (err) {
      await refundWallet(req, total, "Outline VPN renew refund (server error)");
      throw err;
    }
  } catch (err) {
    logger.error({ err }, "vpn renew failed");
    return res.status(500).json({ error: "Renew failed" });
  }
});

// POST /store/vpn/keys/:id/region { serverId }
router.post("/keys/:id/region", async (req: Request, res: Response) => {
  try {
    const keyId = safeId(req.params["id"]);
    const serverId = safeId(req.body?.serverId);
    if (!keyId || !serverId) return res.status(400).json({ error: "key id and serverId required" });
    const keysCol = await getCollection<KeyDoc>("outlinekeys");
    const key = await keysCol.findOne({ _id: keyId, telegramId: req.storeUser!.telegramId });
    if (!key) return res.status(404).json({ error: "Key not found" });
    if (
      key.status !== "active" ||
      key.isDisabled ||
      key.deletePending ||
      (key.expiresAt && new Date(key.expiresAt) <= new Date())
    ) {
      return res.status(409).json({ error: "Only an active, unexpired key can change region" });
    }
    if (key.serverId.toString() === serverId.toString()) {
      return res.status(409).json({ error: "Already on this region" });
    }
    const serversCol = await getCollection<ServerDoc>("outlineservers");
    const [target, source, plan] = await Promise.all([
      serversCol.findOne({ _id: serverId, isActive: true }),
      serversCol.findOne({ _id: key.serverId }),
      key.planId
        ? (await getCollection<PlanDoc>("outlineplans")).findOne({ _id: key.planId })
        : Promise.resolve(null),
    ]);
    if (!target) return res.status(503).json({ error: "Region not available" });
    // Carry over REMAINING data only. The new server counts usage from
    // zero, so issuing the original full limit would reset the allowance.
    // Best-effort fresh usage from the source; never below the DB figure.
    let usedBytes = key.usedBytes || 0;
    if (key.dataLimitGb && source) {
      const metrics = await outlineRequest<{ bytesTransferredByUserId?: Record<string, number> }>(
        source, "GET", "/metrics/transfer"
      ).catch(() => null);
      const fresh = metrics?.bytesTransferredByUserId?.[key.keyId];
      if (fresh !== undefined) usedBytes = Math.max(usedBytes, fresh || 0);
    }
    const remainingGb = remainingDataGb(key.dataLimitGb, usedBytes);
    if (remainingGb !== null && remainingGb <= 0) {
      return res.status(409).json({ error: "Data allowance exhausted" });
    }
    const remainingDays = key.expiresAt
      ? Math.max(1, Math.ceil((new Date(key.expiresAt).getTime() - Date.now()) / 86400000))
      : null;
    const newKey = await issueKey({
      userId: req.storeUser!._id, telegramId: req.storeUser!.telegramId,
      server: target, plan, isFree: key.isFree, months: key.months || 1,
      // New key's limit IS the remaining allowance; usedBytes starts at 0,
      // matching how the new server counts. Expiry unchanged below.
      pricePaidKs: 0, dataLimitGb: remainingGb, durationDays: remainingDays,
    });
    await keysCol.updateOne(
      { _id: newKey._id },
      { $set: { expiresAt: key.expiresAt, usedBytes: 0 } }
    );
    // Delete the old server key; on failure keep deletePending so the bot
    // cron retries instead of leaving two live keys. 404 = already gone.
    let deleteError = source ? "" : "server_not_found";
    if (source) {
      await outlineRequest(source, "DELETE", `/access-keys/${key.keyId}`)
        .catch((err: Error) => {
          if (!/^Outline API 404\b/.test(err.message)) deleteError = err.message;
        });
    }
    await keysCol.updateOne(
      { _id: key._id },
      deleteError
        ? {
            $set: {
              status: "revoked", isDisabled: true, deletePending: true,
              deleteLastError: deleteError.slice(0, 300),
              deleteLastAttemptAt: new Date(), updatedAt: new Date(),
            },
            $inc: { deleteAttempts: 1 },
          }
        : {
            $set: {
              status: "revoked", isDisabled: true, deletePending: false,
              deleteLastError: "", deleteLastAttemptAt: new Date(), updatedAt: new Date(),
            },
          }
    );
    const updated = await keysCol.findOne({ _id: newKey._id });
    return res.json({ key: await publicKey(updated!) });
  } catch (err) {
    logger.error({ err }, "vpn region change failed");
    return res.status(500).json({ error: "Region change failed" });
  }
});

export default router;
