/**
 * VpnService — Outline VPN business logic shared by bot commands and cron.
 * The Mini App API (artifacts/api-server/src/lib/vpn.ts) mirrors this logic
 * against the same MongoDB collections; keep pricing/trial rules in sync.
 *
 * Wallet: uses existing WalletService (KS). No second wallet, no bonuses.
 */
const OutlineServer = require('../models/OutlineServer');
const OutlinePlan = require('../models/OutlinePlan');
const OutlineKey = require('../models/OutlineKey');
const OutlineFreeConfig = require('../models/OutlineFreeConfig');
const User = require('../models/User');
const OutlineService = require('./OutlineService');
const WalletService = require('./WalletService');
const { decryptSecret } = require('../utils/secretCrypto');

const GB = 1024 * 1024 * 1024;
const MONTH_DAYS = 30;

const DEFAULT_PLANS = [
  { name: '100GB', priceKs: 4000, dataLimitGb: 100, deviceLimit: null, displayOrder: 1 },
  { name: '200GB', priceKs: 7000, dataLimitGb: 200, deviceLimit: null, displayOrder: 2 },
  { name: '500GB', priceKs: 17000, dataLimitGb: 500, deviceLimit: null, displayOrder: 3 },
  { name: 'Unlimited (1 device)', priceKs: 6000, dataLimitGb: null, deviceLimit: 1, displayOrder: 4 },
  { name: 'Unlimited (2 device)', priceKs: 10000, dataLimitGb: null, deviceLimit: 2, displayOrder: 5 },
];

// ── Pure helpers (unit-tested) ──────────────────────────────────────────────

function discountPctForMonths(months, cfg = {}) {
  if (months >= 12) return cfg.discount12MonthsPct ?? 15;
  if (months >= 6) return cfg.discount6MonthsPct ?? 10;
  if (months >= 3) return cfg.discount3MonthsPct ?? 5;
  return 0;
}

function priceForMonths(priceKsPerMonth, months, cfg = {}) {
  const m = Math.max(1, Math.floor(months) || 1);
  const pct = Math.min(90, Math.max(0, discountPctForMonths(m, cfg) || 0));
  const price = Math.max(0, Number(priceKsPerMonth) || 0);
  return Math.max(0, Math.round((price * m * (100 - pct)) / 100));
}

function trialEligibility(user, cfg) {
  if (!cfg || cfg.enabled === false) return { ok: false, reason: 'disabled' };
  if (user && user.vpnTrialClaimedAt) return { ok: false, reason: 'already_claimed' };
  return { ok: true, reason: '' };
}

function usageBar(usedBytes, dataLimitGb, width = 10) {
  if (!dataLimitGb) return '▓'.repeat(width);
  const ratio = Math.min(1, Math.max(0, (usedBytes || 0) / (dataLimitGb * GB)));
  const filled = Math.round(ratio * width);
  return '▓'.repeat(filled) + '░'.repeat(width - filled);
}

function daysLeft(expiresAt, now = new Date()) {
  if (!expiresAt) return null;
  return Math.ceil((new Date(expiresAt) - now) / 86400000);
}

function keyStatusFor(key, now = new Date()) {
  if (key.status === 'revoked' || key.isDisabled) return key.status === 'revoked' ? 'revoked' : 'expired';
  if (key.expiresAt && new Date(key.expiresAt) <= now) return 'expired';
  if (key.dataLimitGb && (key.usedBytes || 0) >= key.dataLimitGb * GB) return 'data_exhausted';
  return 'active';
}

// Which notifications are due for a key right now (pure; cron sends + flags).
function dueNotifications(key, now = new Date()) {
  const due = [];
  if (keyStatusFor(key, now) !== 'active') return due;
  const left = daysLeft(key.expiresAt, now);
  if (left !== null && left <= 3 && left > 1 && !key.notifiedExpiry3d) due.push('expiry3d');
  if (left !== null && left <= 1 && left >= 0 && !key.notifiedExpiry1d) due.push('expiry1d');
  if (key.dataLimitGb) {
    const ratio = (key.usedBytes || 0) / (key.dataLimitGb * GB);
    if (ratio >= 0.8 && ratio < 1 && !key.notifiedData80) due.push('data80');
    if (ratio >= 1 && !key.notifiedData100) due.push('data100');
  }
  return due;
}

/**
 * Data allowance left on a key, in GB (null = unlimited). Region change
 * must issue the new server key with THIS limit: Outline counts usage
 * from zero on the new server, so re-issuing the full original limit
 * would hand back data the customer already used.
 */
function remainingDataGb(dataLimitGb, usedBytes) {
  if (!dataLimitGb) return null;
  return Math.max(0, dataLimitGb - (usedBytes || 0) / GB);
}

/**
 * True when the Outline server key is gone (or deletion is in flight):
 * expired/revoked/exhausted keys have their server key deleted by cron
 * or revoke, so admin extend/reset must never flip them back to active —
 * the customer would see a live key that cannot connect.
 */
function isServerKeyGone(key) {
  return !key || key.status !== 'active' || Boolean(key.isDisabled) || Boolean(key.deletePending);
}

/**
 * Record a server-key deletion attempt on the DB doc. Terminal status is
 * set immediately (so the key can never be renewed/extended/resurrected),
 * but a failed delete keeps deletePending=true so cron retries the
 * Outline DELETE until it succeeds instead of forgetting a live key.
 */
function applyDeleteResult(key, res, terminalStatus) {
  key.status = terminalStatus;
  key.isDisabled = true;
  key.deleteLastAttemptAt = new Date();
  if (res && res.ok) {
    key.deletePending = false;
    key.deleteLastError = '';
  } else {
    key.deletePending = true;
    key.deleteAttempts = (key.deleteAttempts || 0) + 1;
    key.deleteLastError = String((res && res.error) || 'delete failed').slice(0, 300);
  }
  return key;
}

// ── DB helpers ──────────────────────────────────────────────────────────────

async function ensureDefaultPlans() {
  const count = await OutlinePlan.countDocuments({});
  if (count > 0) return;
  await OutlinePlan.insertMany(DEFAULT_PLANS.map((p) => ({ ...p, durationDays: MONTH_DAYS })));
}

function serverApi(server) {
  return { apiUrl: decryptSecret(server.apiUrl), certSha256: server.certSha256 };
}

async function pickServer(serverId) {
  if (serverId) return OutlineServer.findOne({ _id: serverId, isActive: true });
  const servers = await OutlineServer.getActive();
  if (!servers.length) return null;
  return servers.sort((a, b) => (a.loadPercent || 0) - (b.loadPercent || 0))[0];
}

async function issueKey({ user, server, plan = null, isFree = false, months = 1, pricePaidKs = 0, dataLimitGb, durationDays }) {
  const { apiUrl, certSha256 } = serverApi(server);
  const label = `MG ${isFree ? 'Trial' : plan ? plan.name : 'VPN'} ${user.telegramId}`;
  const res = await OutlineService.createKey(apiUrl, label, dataLimitGb, certSha256);
  if (!res.ok) throw new Error(`Outline server error: ${res.error}`);
  const accessUrl = OutlineService.applyBrand(res.key.accessUrl, 'Mental Gaming VPN');
  try {
    return await OutlineKey.create({
      serverId: server._id,
      keyId: String(res.key.id),
      name: label,
      telegramId: user.telegramId,
      userId: user._id,
      planId: plan ? plan._id : null,
      isFree,
      dataLimitGb: dataLimitGb ?? null,
      expiresAt: durationDays ? new Date(Date.now() + durationDays * 86400000) : null,
      accessUrl,
      status: 'active',
      months,
      pricePaidKs,
    });
  } catch (err) {
    await OutlineService.deleteKey(apiUrl, String(res.key.id), certSha256).catch(() => {});
    throw err;
  }
}

async function claimTrial(user, serverId) {
  const cfg = await OutlineFreeConfig.get();
  const elig = trialEligibility(user, cfg);
  if (!elig.ok) return { ok: false, reason: elig.reason };
  const server = await pickServer(serverId);
  if (!server) return { ok: false, reason: 'no_server' };
  // Claim first (atomic-ish guard) so double-taps cannot mint two trials.
  const claimed = await User.findOneAndUpdate(
    { _id: user._id, vpnTrialClaimedAt: null },
    { $set: { vpnTrialClaimedAt: new Date() } },
    { new: true }
  );
  if (!claimed) return { ok: false, reason: 'already_claimed' };
  try {
    const key = await issueKey({
      user, server, isFree: true,
      dataLimitGb: cfg.dataLimitGb, durationDays: cfg.durationDays,
    });
    return { ok: true, key, cfg };
  } catch (err) {
    await User.updateOne({ _id: user._id }, { $set: { vpnTrialClaimedAt: null } });
    throw err;
  }
}

async function purchase(user, { serverId, planId, months }) {
  const cfg = await OutlineFreeConfig.get();
  const plan = await OutlinePlan.findOne({ _id: planId, isActive: true });
  if (!plan) return { ok: false, reason: 'plan_not_found' };
  const server = await pickServer(serverId);
  if (!server) return { ok: false, reason: 'no_server' };
  const total = priceForMonths(plan.priceKs, months, cfg);
  if (total <= 0) return { ok: false, reason: 'invalid_price', total };
  if ((user.balanceKS || 0) < total) {
    return { ok: false, reason: 'insufficient', total, balance: user.balanceKS || 0, shortfall: total - (user.balanceKS || 0) };
  }
  await WalletService.debitKS(user._id, total, {
    type: 'Purchase',
    note: `Outline VPN ${plan.name} x${months}mo (${server.region || server.name})`,
  });
  try {
    const key = await issueKey({
      user, server, plan, months, pricePaidKs: total,
      dataLimitGb: plan.dataLimitGb ? plan.dataLimitGb * months : null,
      durationDays: MONTH_DAYS * months,
    });
    return { ok: true, key, total, plan, server };
  } catch (err) {
    await WalletService.creditKS(user._id, total, {
      type: 'Refund', note: 'Outline VPN purchase refund (server error)',
    }).catch(() => {});
    throw err;
  }
}

async function renew(user, keyId, months) {
  const cfg = await OutlineFreeConfig.get();
  const key = await OutlineKey.findOne({ _id: keyId, telegramId: user.telegramId }).populate('serverId').populate('planId');
  if (!key || !key.planId || isServerKeyGone(key)) return { ok: false, reason: 'not_renewable' };
  const total = priceForMonths(key.planId.priceKs, months, cfg);
  if (total <= 0) return { ok: false, reason: 'invalid_price', total };
  if ((user.balanceKS || 0) < total) {
    return { ok: false, reason: 'insufficient', total, balance: user.balanceKS || 0, shortfall: total - (user.balanceKS || 0) };
  }
  await WalletService.debitKS(user._id, total, {
    type: 'Purchase', note: `Outline VPN renew ${key.planId.name} x${months}mo`,
  });
  try {
    const base = key.expiresAt && new Date(key.expiresAt) > new Date() ? new Date(key.expiresAt) : new Date();
    key.expiresAt = new Date(base.getTime() + MONTH_DAYS * months * 86400000);
    if (key.planId.dataLimitGb) {
      key.dataLimitGb = (key.dataLimitGb || 0) + key.planId.dataLimitGb * months;
      const { apiUrl, certSha256 } = serverApi(key.serverId);
      await OutlineService.setDataLimit(apiUrl, key.keyId, key.dataLimitGb, certSha256);
    }
    key.status = 'active';
    key.isDisabled = false;
    key.months = (key.months || 1) + months;
    key.pricePaidKs = (key.pricePaidKs || 0) + total;
    key.notifiedExpiry3d = key.notifiedExpiry1d = false;
    key.notifiedData80 = key.notifiedData100 = false;
    await key.save();
    return { ok: true, key, total };
  } catch (err) {
    await WalletService.creditKS(user._id, total, {
      type: 'Refund', note: 'Outline VPN renew refund (server error)',
    }).catch(() => {});
    throw err;
  }
}

async function changeRegion(user, keyId, targetServerId) {
  const key = await OutlineKey.findOne({ _id: keyId, telegramId: user.telegramId }).populate('serverId').populate('planId');
  if (!key) return { ok: false, reason: 'key_not_found' };
  if (isServerKeyGone(key) || (key.expiresAt && new Date(key.expiresAt) <= new Date())) {
    return { ok: false, reason: 'key_not_active' };
  }
  const target = await OutlineServer.findOne({ _id: targetServerId, isActive: true });
  if (!target) return { ok: false, reason: 'server_not_found' };
  if (String(target._id) === String(key.serverId._id)) return { ok: false, reason: 'same_region' };
  // Carry over REMAINING data only. The new server counts usage from
  // zero, so issuing the original full limit would reset the allowance.
  // Best-effort fresh usage from the source server; never below the DB
  // figure, so a stale/failed fetch cannot grant extra data.
  let usedBytes = key.usedBytes || 0;
  if (key.dataLimitGb) {
    const src = serverApi(key.serverId);
    const usageRes = await OutlineService.getUsage(src.apiUrl, src.certSha256).catch(() => null);
    if (usageRes && usageRes.ok && usageRes.usage[key.keyId] !== undefined) {
      usedBytes = Math.max(usedBytes, usageRes.usage[key.keyId] || 0);
    }
  }
  const remainingGb = remainingDataGb(key.dataLimitGb, usedBytes);
  if (remainingGb !== null && remainingGb <= 0) return { ok: false, reason: 'data_exhausted' };
  const remainingDays = key.expiresAt
    ? Math.max(1, Math.ceil((new Date(key.expiresAt) - Date.now()) / 86400000))
    : null;
  const newKey = await issueKey({
    user, server: target, plan: key.planId, isFree: key.isFree,
    months: key.months, pricePaidKs: 0,
    // New key's limit IS the remaining allowance and its usedBytes starts
    // at 0, matching how the new server counts. Expiry unchanged below.
    dataLimitGb: remainingGb, durationDays: remainingDays,
  });
  newKey.expiresAt = key.expiresAt;
  newKey.usedBytes = 0;
  await newKey.save();
  const { apiUrl, certSha256 } = serverApi(key.serverId);
  const del = await OutlineService.deleteKey(apiUrl, key.keyId, certSha256)
    .catch((err) => ({ ok: false, error: OutlineService.redactOutlineError(err) }));
  // If the old server key could not be deleted it is still usable —
  // keep it deletePending so cron retries instead of leaving two live keys.
  applyDeleteResult(key, del, 'revoked');
  await key.save();
  return { ok: true, key: newKey };
}

async function revokeKey(key) {
  const server = key.serverId && key.serverId.apiUrl ? key.serverId : await OutlineServer.findById(key.serverId);
  let del = { ok: false, error: 'server_not_found' };
  if (server) {
    const { apiUrl, certSha256 } = serverApi(server);
    del = await OutlineService.deleteKey(apiUrl, key.keyId, certSha256)
      .catch((err) => ({ ok: false, error: OutlineService.redactOutlineError(err) }));
  }
  applyDeleteResult(key, del, 'revoked');
  await key.save();
  return key;
}

/**
 * Hourly cron body: sync usage, expire/exhaust keys, collect notifications.
 * Returns [{ telegramId, kind, key }] for the caller to send via Telegram.
 */
async function syncAllServers() {
  const notifications = [];
  const attemptedDeletes = new Set();
  const servers = await OutlineServer.find({ isActive: true });
  const serverById = new Map(servers.map((s) => [String(s._id), s]));
  for (const server of servers) {
    const { apiUrl, certSha256 } = serverApi(server);
    const usageRes = await OutlineService.getUsage(apiUrl, certSha256)
      .catch((err) => ({ ok: false, usage: {}, error: OutlineService.redactOutlineError(err) }));
    server.isOnline = usageRes.ok;
    server.lastCheckedAt = new Date();
    const activeCount = await OutlineKey.countDocuments({ serverId: server._id, status: 'active' });
    server.loadPercent = Math.min(100, Math.round((activeCount / (server.capacityKeys || 200)) * 100));
    await server.save().catch(() => {});

    // Expiry is enforced from expiresAt even when the usage fetch fails:
    // a broken metrics endpoint must not keep expired keys alive forever.
    // Only data-exhaustion detection needs fresh usage.
    const keys = await OutlineKey.find({ serverId: server._id, status: 'active' });
    for (const key of keys) {
      if (usageRes.ok && usageRes.usage[key.keyId] !== undefined) key.usedBytes = usageRes.usage[key.keyId];
      const status = keyStatusFor(key);
      if (status === 'expired' || status === 'data_exhausted') {
        attemptedDeletes.add(String(key._id));
        const del = await OutlineService.deleteKey(apiUrl, key.keyId, certSha256)
          .catch((err) => ({ ok: false, error: OutlineService.redactOutlineError(err) }));
        applyDeleteResult(key, del, status);
        notifications.push({ telegramId: key.telegramId, kind: status, key });
      } else {
        for (const kind of dueNotifications(key)) {
          // Data warnings need fresh usage; expiry warnings are date-based.
          if (!usageRes.ok && (kind === 'data80' || kind === 'data100')) continue;
          notifications.push({ telegramId: key.telegramId, kind, key });
          if (kind === 'expiry3d') key.notifiedExpiry3d = true;
          if (kind === 'expiry1d') key.notifiedExpiry1d = true;
          if (kind === 'data80') key.notifiedData80 = true;
          if (kind === 'data100') key.notifiedData100 = true;
        }
      }
      await key.save().catch(() => {});
    }
  }

  // Retry server-key deletions that failed earlier (expiry, revoke,
  // region change), including keys on now-inactive servers. Terminal
  // status is preserved — a pending key is never resurrected, only its
  // Outline DELETE is retried until it succeeds.
  const pending = await OutlineKey.find({ deletePending: true });
  for (const key of pending) {
    if (attemptedDeletes.has(String(key._id))) continue;
    let server = serverById.get(String(key.serverId && key.serverId._id ? key.serverId._id : key.serverId));
    if (!server) {
      server = await OutlineServer.findById(key.serverId).catch(() => null);
      if (server) serverById.set(String(server._id), server);
    }
    const terminal = key.status && key.status !== 'active' ? key.status : 'expired';
    if (!server) {
      applyDeleteResult(key, { ok: false, error: 'server_not_found' }, terminal);
    } else {
      const { apiUrl, certSha256 } = serverApi(server);
      const del = await OutlineService.deleteKey(apiUrl, key.keyId, certSha256)
        .catch((err) => ({ ok: false, error: OutlineService.redactOutlineError(err) }));
      applyDeleteResult(key, del, terminal);
    }
    await key.save().catch(() => {});
  }
  return notifications;
}

module.exports = {
  GB, MONTH_DAYS, DEFAULT_PLANS,
  discountPctForMonths, priceForMonths, trialEligibility,
  usageBar, daysLeft, keyStatusFor, dueNotifications,
  remainingDataGb, isServerKeyGone, applyDeleteResult,
  ensureDefaultPlans, serverApi, pickServer, issueKey,
  claimTrial, purchase, renew, changeRegion, revokeKey, syncAllServers,
};
