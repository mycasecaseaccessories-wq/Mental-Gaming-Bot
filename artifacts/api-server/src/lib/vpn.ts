/**
 * Outline VPN helpers for the Mini App API.
 * Mirrors artifacts/bot/src/services/VpnService.js against the same
 * MongoDB collections (outlineservers / outlineplans / outlinekeys /
 * outlinefreeconfigs). Keep pricing + trial rules in sync with the bot.
 *
 * Server API URLs are AES-256-GCM encrypted at rest; the api-server must
 * share OUTLINE_ENCRYPTION_KEY (or SESSION_SECRET) with the bot.
 */
import crypto from "node:crypto";
import https from "node:https";
import { ObjectId } from "mongodb";
import { getCollection } from "./mongodb";

export const GB = 1024 * 1024 * 1024;
export const MONTH_DAYS = 30;

export interface VpnConfigDoc {
  _id: ObjectId;
  _singleton: string;
  enabled: boolean;
  dataLimitGb: number;
  durationDays: number;
  discount3MonthsPct?: number;
  discount6MonthsPct?: number;
  discount12MonthsPct?: number;
}

export interface ServerDoc {
  _id: ObjectId;
  name: string;
  region?: string;
  flag?: string;
  apiUrl: string;
  certSha256: string;
  isActive: boolean;
  isOnline?: boolean;
  loadPercent?: number;
}

export interface PlanDoc {
  _id: ObjectId;
  name: string;
  priceKs: number;
  dataLimitGb: number | null;
  deviceLimit?: number | null;
  isActive: boolean;
  displayOrder?: number;
}

export interface KeyDoc {
  _id: ObjectId;
  serverId: ObjectId;
  keyId: string;
  telegramId: number;
  userId?: ObjectId;
  planId: ObjectId | null;
  isFree: boolean;
  dataLimitGb: number | null;
  expiresAt: Date | null;
  accessUrl: string;
  status: string;
  isDisabled?: boolean;
  // Server-key deletion retry state (bot cron retries the Outline DELETE).
  deletePending?: boolean;
  deleteAttempts?: number;
  deleteLastError?: string;
  deleteLastAttemptAt?: Date;
  usedBytes?: number;
  months?: number;
  pricePaidKs?: number;
  createdAt?: Date;
}

export function discountPctForMonths(months: number, cfg: Partial<VpnConfigDoc> = {}): number {
  if (months >= 12) return cfg.discount12MonthsPct ?? 15;
  if (months >= 6) return cfg.discount6MonthsPct ?? 10;
  if (months >= 3) return cfg.discount3MonthsPct ?? 5;
  return 0;
}

export function priceForMonths(priceKsPerMonth: number, months: number, cfg: Partial<VpnConfigDoc> = {}): number {
  const m = Math.max(1, Math.floor(months) || 1);
  const price = Math.max(0, Number(priceKsPerMonth) || 0);
  const discount = Math.min(90, Math.max(0, discountPctForMonths(m, cfg) || 0));
  return Math.max(0, Math.round((price * m * (100 - discount)) / 100));
}

/**
 * Data allowance left on a key, in GB (null = unlimited). Region change
 * must issue the new server key with THIS limit: Outline counts usage
 * from zero on the new server, so re-issuing the full original limit
 * would hand back data the customer already used. Mirrors the bot.
 */
export function remainingDataGb(dataLimitGb: number | null, usedBytes?: number): number | null {
  if (!dataLimitGb) return null;
  return Math.max(0, dataLimitGb - (usedBytes || 0) / GB);
}

function secretKey(): Buffer {
  const secret = process.env["OUTLINE_ENCRYPTION_KEY"] || process.env["SESSION_SECRET"];
  if (!secret) {
    // Fail closed: a hardcoded fallback key is public in this repo, so
    // "encrypted" server URLs would be trivially decryptable.
    throw new Error("OUTLINE_ENCRYPTION_KEY or SESSION_SECRET must be configured");
  }
  return crypto.createHash("sha256").update(secret).digest();
}

export function decryptSecret(stored: string): string {
  if (!stored || !stored.startsWith("enc:v1:")) return stored;
  const [, , ivB64, tagB64, ctB64] = stored.split(":");
  const decipher = crypto.createDecipheriv("aes-256-gcm", secretKey(), Buffer.from(ivB64, "base64"));
  decipher.setAuthTag(Buffer.from(tagB64, "base64"));
  return Buffer.concat([
    decipher.update(Buffer.from(ctB64, "base64")),
    decipher.final(),
  ]).toString("utf8");
}

function normFingerprint(fp: string): string {
  return String(fp || "").replace(/[^0-9a-fA-F]/g, "").toUpperCase();
}

/**
 * Strip credentials from Outline error text before it reaches logs:
 * management URLs carry the secret in the path, access keys are ss://.
 */
export function redactVpnError(value: unknown): string {
  const text = value instanceof Error ? value.message : String(value ?? "");
  return text
    .replace(/ss:\/\/[^\s"'`]+/gi, "ss://[redacted]")
    .replace(/(https?:\/\/[^\s"'`/]+)\/[^\s"'`]+/gi, "$1/[redacted]");
}

/** Minimal Outline Management API client with cert-fingerprint pinning. */
export function outlineRequest<T = unknown>(
  server: ServerDoc,
  method: string,
  path: string,
  body?: unknown
): Promise<T> {
  const base = decryptSecret(server.apiUrl).replace(/\/$/, "");
  const url = new URL(base + path);
  const want = normFingerprint(server.certSha256);
  if (!want) {
    // Fail closed: without a pinned fingerprint any MITM cert is accepted
    // while the request URL contains the Outline management secret.
    return Promise.reject(new Error("Outline server certSha256 is not configured"));
  }
  const payload = body === undefined ? null : JSON.stringify(body);
  return new Promise((resolve, reject) => {
    const req = https.request(
      {
        hostname: url.hostname,
        port: url.port,
        path: url.pathname + url.search,
        method,
        rejectUnauthorized: false, // self-signed; pinned below
        checkServerIdentity: (_host, cert) => {
          if (normFingerprint(cert.fingerprint256 || "") !== want) {
            return new Error("Outline cert fingerprint mismatch");
          }
          return undefined;
        },
        headers: payload
          ? { "Content-Type": "application/json", "Content-Length": Buffer.byteLength(payload) }
          : {},
        timeout: 15000,
      },
      (res) => {
        const chunks: Buffer[] = [];
        res.on("data", (c) => chunks.push(c as Buffer));
        res.on("end", () => {
          const text = Buffer.concat(chunks).toString("utf8");
          if ((res.statusCode || 500) >= 400) {
            reject(new Error(redactVpnError(`Outline API ${res.statusCode}: ${text.slice(0, 200)}`)));
            return;
          }
          try { resolve(text ? (JSON.parse(text) as T) : ({} as T)); }
          catch { resolve({} as T); }
        });
      }
    );
    req.on("timeout", () => req.destroy(new Error("Outline API timeout")));
    req.on("error", (err) => reject(new Error(redactVpnError(err))));
    if (payload) req.write(payload);
    req.end();
  });
}

export async function getVpnConfig(): Promise<VpnConfigDoc> {
  const col = await getCollection<VpnConfigDoc>("outlinefreeconfigs");
  let cfg = await col.findOne({ _singleton: "free_config" });
  if (!cfg) {
    cfg = {
      _id: new ObjectId(), _singleton: "free_config", enabled: true,
      dataLimitGb: 5, durationDays: 5,
      discount3MonthsPct: 5, discount6MonthsPct: 10, discount12MonthsPct: 15,
    };
    await col.insertOne(cfg);
  }
  return cfg;
}

const DEFAULT_PLANS = [
  { name: "100GB", priceKs: 4000, dataLimitGb: 100, deviceLimit: null, displayOrder: 1 },
  { name: "200GB", priceKs: 7000, dataLimitGb: 200, deviceLimit: null, displayOrder: 2 },
  { name: "500GB", priceKs: 17000, dataLimitGb: 500, deviceLimit: null, displayOrder: 3 },
  { name: "Unlimited (1 device)", priceKs: 6000, dataLimitGb: null, deviceLimit: 1, displayOrder: 4 },
  { name: "Unlimited (2 device)", priceKs: 10000, dataLimitGb: null, deviceLimit: 2, displayOrder: 5 },
];

export async function ensureDefaultPlans(): Promise<void> {
  const col = await getCollection<PlanDoc & { durationDays: number }>("outlineplans");
  if ((await col.countDocuments({})) > 0) return;
  const now = new Date();
  await col.insertMany(DEFAULT_PLANS.map((p) => ({
    _id: new ObjectId(), ...p, durationDays: MONTH_DAYS, isActive: true,
    createdAt: now, updatedAt: now,
  })) as never[]);
}

export async function issueKey(opts: {
  userId: ObjectId;
  telegramId: number;
  server: ServerDoc;
  plan: PlanDoc | null;
  isFree: boolean;
  months: number;
  pricePaidKs: number;
  dataLimitGb: number | null;
  durationDays: number | null;
}): Promise<KeyDoc> {
  const label = `MG ${opts.isFree ? "Trial" : opts.plan ? opts.plan.name : "VPN"} ${opts.telegramId}`;
  const created = await outlineRequest<{ id: string | number; accessUrl: string }>(
    opts.server, "POST", "/access-keys", {}
  );
  const keyId = String(created.id);
  try {
    await outlineRequest(opts.server, "PUT", `/access-keys/${keyId}/name`, { name: label }).catch(() => {});
    if (opts.dataLimitGb) {
      // Not swallowed: a key saved as limited but unlimited on the server
      // is a silent giveaway. Failure deletes the key via the catch below.
      await outlineRequest(opts.server, "PUT", `/access-keys/${keyId}/data-limit`, {
        limit: { bytes: Math.round(opts.dataLimitGb * GB) },
      });
    }
    const base = (created.accessUrl || "").split("#")[0];
    const doc: KeyDoc & Record<string, unknown> = {
      _id: new ObjectId(),
      serverId: opts.server._id,
      keyId,
      name: label,
      telegramId: opts.telegramId,
      userId: opts.userId,
      planId: opts.plan ? opts.plan._id : null,
      isFree: opts.isFree,
      dataLimitGb: opts.dataLimitGb,
      expiresAt: opts.durationDays ? new Date(Date.now() + opts.durationDays * 86400000) : null,
      isDisabled: false,
      accessUrl: `${base}#${encodeURIComponent("Mental Gaming VPN")}`,
      status: "active",
      usedBytes: 0,
      months: opts.months,
      pricePaidKs: opts.pricePaidKs,
      notifiedExpiry3d: false, notifiedExpiry1d: false,
      notifiedData80: false, notifiedData100: false,
      createdAt: new Date(), updatedAt: new Date(),
    };
    const col = await getCollection<KeyDoc>("outlinekeys");
    await col.insertOne(doc as KeyDoc);
    return doc;
  } catch (err) {
    await outlineRequest(opts.server, "DELETE", `/access-keys/${keyId}`).catch(() => {});
    throw err;
  }
}
