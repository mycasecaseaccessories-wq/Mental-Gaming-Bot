// Admin-only supplier registry, product mappings, pricing rules and the
// Phase 7 supplier API integration framework.
// Mounted behind telegramAuth + adminAuth + MANAGER role (see admin.ts).
//
// Phase 7 safety rules (framework + mock only):
// - NO real supplier calls are made here. The only adapter that can succeed
//   is the clearly-labelled MOCK adapter (supplier.isMock, or code mock-*).
//   Every other supplier gets an explicit NOT_CONFIGURED / UNSUPPORTED
//   result — never a fake success, balance, catalog or order.
// - Secrets are never stored, accepted or returned: credentialRef only names
//   an env var and is never returned (hasCredentialRef + masked marker only).
// - apiBaseUrl is SSRF-checked at route level (https only, no credentials/
//   query, no localhost/private/reserved IPs) even though nothing fetches it.
// - Sync endpoints update mapping cost/availability/history only. They never
//   change a product selling price, auto-import, or auto-activate anything.
// - Order prep returns a PREPARED draft only; nothing is submitted anywhere.
import { Router, type IRouter, type Request, type Response } from "express";
import { ObjectId } from "mongodb";
import * as core from "../../../../lib/product-core/index.js";
import { getCollection } from "../lib/mongodb";
import { logger } from "../lib/logger";
import { writeAdminAudit } from "../lib/audit";

const router: IRouter = Router();
const toId = (v: string) => new ObjectId(v);
const paramId = (req: Request): ObjectId => {
  const v = String(req.params["id"] ?? "");
  if (!/^[a-f0-9]{24}$/i.test(v)) throw Object.assign(new Error("Invalid id"), { status: 400 });
  return new ObjectId(v);
};
const fail = (status: number, message: string): never => {
  throw Object.assign(new Error(message), { status });
};

// ── Optional product-core supplier module (Phase 7 core child) ─────────────
// lib/product-core/supplier.js may not exist in this copy yet, so it is loaded
// defensively: re-exports on the core index first, then a dynamic import that
// resolves to null when absent. Route-level fallbacks below mirror the core
// names (validateSupplierConfig, redactSecrets, maskSecret, withTimeout,
// MockSupplierAdapter) so integration is a drop-in swap. Only helpers whose
// semantics are unambiguous (redact/mask/mock adapter) are called from core;
// unknown-signature builders/validators are NOT guessed at.
let supplierCoreCache: any = undefined;
async function loadSupplierCore(): Promise<any> {
  if (supplierCoreCache !== undefined) return supplierCoreCache;
  const fromIndex = (core as any).supplierCore ?? (core as any).supplier ?? null;
  if (fromIndex && typeof fromIndex === "object") { supplierCoreCache = fromIndex; return supplierCoreCache; }
  try {
    const spec = "../../../../lib/product-core/supplier.js";
    supplierCoreCache = await import(/* @vite-ignore */ spec);
  } catch { supplierCoreCache = null; }
  return supplierCoreCache;
}

// ── Redaction (route-level fallback, mirrors core redactSecrets/maskSecret) ─
const SECRET_KEY = /(secret|password|passwd|token|api[-_]?key|authorization|private[-_]?key|credential)/i;
export function maskSecret(_v: unknown): string { return "••••"; }
export function redactSecrets(value: unknown, depth = 0): unknown {
  if (depth > 4) return "[TRUNCATED]";
  if (typeof value === "string") {
    return value
      .replace(/Bearer\s+[A-Za-z0-9._~+/=-]+/gi, "Bearer [REDACTED]")
      .replace(/((?:api[-_]?key|secret|password|token)\s*[:=]\s*)\S+/gi, "$1[REDACTED]")
      .slice(0, 500);
  }
  if (Array.isArray(value)) return value.slice(0, 50).map((v) => redactSecrets(v, depth + 1));
  if (value && typeof value === "object") {
    if (value instanceof Date) return value;
    const out: Record<string, unknown> = {};
    for (const [k, v] of Object.entries(value as Record<string, unknown>)) {
      out[k] = SECRET_KEY.test(k) ? "[REDACTED]" : redactSecrets(v, depth + 1);
    }
    return out;
  }
  return value;
}
const sanitizeError = (err: unknown): string =>
  String(redactSecrets(err instanceof Error ? err.message : String(err ?? "Unknown error"))).slice(0, 300);

function withTimeout<T>(p: Promise<T>, ms: number): Promise<T> {
  return Promise.race([
    p,
    new Promise<T>((_resolve, reject) =>
      setTimeout(() => reject(Object.assign(new Error(`Timed out after ${ms}ms`), { code: "TIMEOUT" })), ms)),
  ]);
}

// ── SSRF guard for apiBaseUrl (route level, in addition to product-core) ───
function isPrivateIpv4(host: string): boolean | null {
  const m = host.match(/^(\d{1,3})\.(\d{1,3})\.(\d{1,3})\.(\d{1,3})$/);
  if (!m) return null;
  const [a, b] = [Number(m[1]), Number(m[2])];
  if ([a, b, Number(m[3]), Number(m[4])].some((n) => n > 255)) return true; // malformed = reject
  return a === 0 || a === 10 || a === 127 || (a === 169 && b === 254) ||
    (a === 172 && b >= 16 && b <= 31) || (a === 192 && b === 168) ||
    (a === 100 && b >= 64 && b <= 127) || (a === 192 && b === 0) ||
    (a === 198 && (b === 18 || b === 19)) || a >= 240;
}
export function validateSupplierConfig(body: Record<string, unknown>): void {
  const raw = body["apiBaseUrl"];
  if (raw === undefined || raw === null || raw === "") return;
  let u: URL;
  try { u = new URL(String(raw)); } catch { return fail(400, "Invalid apiBaseUrl"); }
  if (u.protocol !== "https:") fail(400, "apiBaseUrl must use https");
  if (u.username || u.password || u.search || u.hash) fail(400, "apiBaseUrl must not contain credentials, query or fragment");
  const host = u.hostname.toLowerCase().replace(/^\[|\]$/g, "");
  if (host === "localhost" || host.endsWith(".local") || host.endsWith(".internal") || !host.includes(".")) {
    // Bare hostnames / mDNS / internal suffixes are never public supplier APIs.
    // (IPv6 literals contain ":" and no dot, handled below.)
    if (!host.includes(":")) fail(400, "apiBaseUrl host must be a public hostname");
  }
  const v4 = isPrivateIpv4(host);
  if (v4 === true) fail(400, "apiBaseUrl must not point to a private/reserved IP");
  if (host.includes(":")) {
    // URL normalises ::ffff:127.0.0.1 to ::ffff:7f00:1, so decode hex form too.
    const mappedHex = host.match(/::ffff:([0-9a-f]{1,4}):([0-9a-f]{1,4})$/);
    const mapped = host.match(/::ffff:(\d+\.\d+\.\d+\.\d+)$/) ??
      (mappedHex ? [null, `${parseInt(mappedHex[1]!, 16) >> 8}.${parseInt(mappedHex[1]!, 16) & 255}.${parseInt(mappedHex[2]!, 16) >> 8}.${parseInt(mappedHex[2]!, 16) & 255}`] : null);
    if (host === "::1" || host === "::" || host.startsWith("fe8") || host.startsWith("fe9") ||
        host.startsWith("fea") || host.startsWith("feb") || host.startsWith("fc") || host.startsWith("fd") ||
        (mapped && isPrivateIpv4(mapped[1]!) !== false)) {
      fail(400, "apiBaseUrl must not point to a private/reserved IP");
    }
  }
  // Note: DNS names are not resolved here (no outbound call is made); a future
  // real adapter must re-check resolved IPs at fetch time (rebinding guard).
}

// ── Decimal helpers (BigInt, 6dp — same convention as product-core) ────────
const SCALE = 1000000n;
function toUnits(value: unknown, label = "amount"): bigint {
  const s = typeof value === "number" ? String(value) : value;
  if (typeof s !== "string" || !/^\d{1,12}(\.\d{1,6})?$/.test(s.trim())) fail(400, `Invalid ${label}`);
  const [i, f = ""] = (s as string).trim().split(".");
  return BigInt(i!) * SCALE + BigInt(f.padEnd(6, "0"));
}
function fromUnits(u: bigint): string {
  const neg = u < 0n; const abs = neg ? -u : u;
  const f = String(abs % SCALE).padStart(6, "0").replace(/0+$/, "");
  return `${neg ? "-" : ""}${abs / SCALE}${f ? `.${f}` : ""}`;
}
const AVAILABILITY = ["AVAILABLE", "UNAVAILABLE", "UNKNOWN", "MAINTENANCE"] as const;
const normalizeAvailability = (v: unknown): string =>
  typeof v === "string" && (AVAILABILITY as readonly string[]).includes(v) ? v : "UNKNOWN"; // unknown-safe

// ── Indexes / repos / handler ───────────────────────────────────────────────
let indexes: Promise<unknown> | null = null;
function ensureIndexes(): Promise<unknown> {
  indexes ??= (async () => {
    const s = await getCollection("suppliers");
    await s.createIndex({ code: 1 }, { unique: true });
    const m = await getCollection("supplierproducts");
    await m.createIndex({ supplierId: 1, externalProductId: 1, externalSku: 1 }, { unique: true });
    await m.createIndex({ supplierId: 1, externalProductId: 1, externalVariantId: 1 });
    await m.createIndex({ productId: 1 });
    await (await getCollection("pricingrules")).createIndex({ productId: 1 }, { unique: true });
    const logs = await getCollection("supplierapilogs");
    await logs.createIndex({ supplierId: 1, createdAt: -1 });
    await logs.createIndex({ type: 1, createdAt: -1 });
    await logs.createIndex({ status: 1, createdAt: -1 });
  })().catch((err) => { indexes = null; throw err; });
  return indexes;
}
const repos = async () => ({
  products: await getCollection<any>("products"),
  suppliers: await getCollection<any>("suppliers"),
  mappings: await getCollection<any>("supplierproducts"),
  apiLogs: await getCollection<any>("supplierapilogs"),
});

function handle(fn: (req: Request) => Promise<unknown>) {
  return async (req: Request, res: Response): Promise<void> => {
    try {
      await ensureIndexes();
      res.json(await fn(req));
    } catch (err) {
      const status = (err as { status?: number }).status;
      if (status) { res.status(status).json({ error: sanitizeError(err) }); return; }
      logger.error({ err }, "supplier admin error");
      res.status(500).json({ error: "Internal error" });
    }
  };
}
const notFound = (what: string) => Object.assign(new Error(`${what} not found`), { status: 404 });

// ── Views (allow-listed; credentialRef value is never returned) ────────────
const isMockSupplier = (s: any): boolean =>
  s?.isMock === true || s?.supplierType === "MOCK" || /^mock($|[-_])/.test(String(s?.code ?? ""));
function balanceView(s: any) {
  const b = s?.balance ?? {};
  const updatedAt = b.updatedAt ? new Date(b.updatedAt) : null;
  const stale = Boolean(updatedAt && Date.now() - updatedAt.getTime() > 15 * 60 * 1000);
  return {
    amount: b.amount ?? null, currency: b.currency ?? null, updatedAt,
    status: b.status ?? "UNKNOWN", stale,
    effectiveStatus: stale && (b.status === "OK" || b.status === "MOCK") ? "STALE" : (b.status ?? "UNKNOWN"),
    mock: b.status === "MOCK",
  };
}
function supplierViewExt(s: any) {
  return {
    ...(core.supplierView(s) as Record<string, unknown>),
    isMock: isMockSupplier(s),
    adapter: isMockSupplier(s) ? "MOCK" : "NONE",
    credentialRefMasked: s.credentialRef ? maskSecret(s.credentialRef) : null,
    apiVersion: s.apiVersion ?? null,
    accountIdentifier: s.accountIdentifier ?? null,
    timeoutMs: s.timeoutMs ?? 10000,
    retry: {
      maxAttempts: s.retry?.maxAttempts ?? 2,
      baseDelayMs: s.retry?.baseDelayMs ?? 500,
      maxDelayMs: s.retry?.maxDelayMs ?? 5000,
    },
    balance: balanceView(s),
    lastConnectionAttemptAt: s.lastConnectionAttemptAt ?? null,
  };
}
function mappingViewExt(m: any) {
  return {
    ...(core.mappingView(m) as Record<string, unknown>),
    externalVariantId: m.externalVariantId ?? "",
    internalVariantId: m.internalVariantId ?? null,
    previousCost: m.previousCost ?? null,
    costChange: m.costChange ?? { amount: null, percent: null, changedAt: null },
    syncStatus: m.syncStatus ?? "NEVER_SYNCED",
    costHistory: Array.isArray(m.costHistory) ? m.costHistory.slice(-10) : [],
  };
}
async function supplierWithCount(supplier: any) {
  const { mappings } = await repos();
  const [mappedCount, activeMappingCount] = await Promise.all([
    mappings.countDocuments({ supplierId: supplier._id }),
    mappings.countDocuments({ supplierId: supplier._id, status: "ACTIVE" }),
  ]);
  return { ...supplierViewExt(supplier), mappedCount, activeMappingCount };
}

// ── Sanitized API log (best-effort; never fails the operation) ─────────────
async function writeApiLog(entry: Record<string, unknown>): Promise<void> {
  try {
    const { apiLogs } = await repos();
    await apiLogs.insertOne({
      supplierCode: null, httpStatus: null, attempt: 1, errorCode: null, actorId: null,
      isMock: false, durationMs: null,
      ...entry,
      requestSummary: redactSecrets(entry["requestSummary"] ?? {}),
      responseSummary: redactSecrets(entry["responseSummary"] ?? {}),
      errorMessage: entry["errorMessage"] ? sanitizeError(entry["errorMessage"]) : null,
      createdAt: new Date(), updatedAt: new Date(),
    });
  } catch (err) { logger.error({ err }, "supplier api log write failed"); }
}

// ── In-memory rate limit for adapter actions (per supplier+actor+action) ───
// Per-instance only; a multi-instance deployment needs a shared limiter.
const rateBuckets = new Map<string, number[]>();
function checkRateLimit(key: string, max: number, windowMs: number, minIntervalMs = 0): void {
  const now = Date.now();
  const hits = (rateBuckets.get(key) ?? []).filter((t) => now - t < windowMs);
  const last = hits[hits.length - 1];
  if ((minIntervalMs && last && now - last < minIntervalMs) || hits.length >= max) {
    const retryAfterSec = Math.max(1, Math.ceil(((minIntervalMs && last ? last + minIntervalMs : (hits[0] ?? now) + windowMs) - now) / 1000));
    fail(429, `Rate limited — retry in ${retryAfterSec}s`);
  }
  hits.push(now);
  rateBuckets.set(key, hits);
  if (rateBuckets.size > 1000) rateBuckets.clear();
}

// ── Mock adapter (local fallback; core MockSupplierAdapter preferred) ──────
const MOCK_PRODUCTS = [
  { externalProductId: "MOCK-001", externalSku: "MOCK-001-A", externalVariantId: "", name: "[MOCK] Sample Top-Up 100", cost: "9500", currency: "MMK", availability: "AVAILABLE" },
  { externalProductId: "MOCK-002", externalSku: "MOCK-002-A", externalVariantId: "v1", name: "[MOCK] Sample Digital Code", cost: "12.50", currency: "USD", availability: "AVAILABLE" },
  { externalProductId: "MOCK-003", externalSku: "", externalVariantId: "", name: "[MOCK] Sample Maintenance Item", cost: "5000", currency: "MMK", availability: "MAINTENANCE" },
];
async function mockCall(supplier: any, method: "testConnection" | "getBalance" | "listProducts"): Promise<{ data: any; source: string }> {
  const sc = await loadSupplierCore();
  const Adapter = sc?.MockSupplierAdapter;
  if (typeof Adapter === "function") {
    try {
      let adapter: any;
      try { adapter = new Adapter(supplier); } catch { adapter = new Adapter(); }
      const fn = adapter[method] ?? (method === "listProducts" ? adapter.fetchProducts ?? adapter.getProducts : undefined);
      if (typeof fn === "function") {
        const data = await withTimeout(Promise.resolve(fn.call(adapter, supplier)), supplier.timeoutMs ?? 10000);
        return { data, source: "product-core-mock" };
      }
    } catch (err) {
      logger.warn({ err }, "core MockSupplierAdapter failed; using local mock fallback");
    }
  }
  // Local deterministic mock — clearly labelled, never real data.
  if (method === "testConnection") {
    return { source: "local-mock", data: { ok: true, capabilities: supplier.supportedCapabilities?.length ? supplier.supportedCapabilities : ["BALANCE", "PRICE_SYNC", "STOCK_SYNC"] } };
  }
  if (method === "getBalance") {
    return { source: "local-mock", data: { amount: "100000", currency: (supplier.supportedCurrencies ?? ["MMK"])[0] ?? "MMK" } };
  }
  return { source: "local-mock", data: MOCK_PRODUCTS.map((p) => ({ ...p })) };
}

// Why a non-mock supplier cannot be called. Returns null only for mock.
function notCallable(supplier: any): { status: string; errorCode: string; message: string } | null {
  if (isMockSupplier(supplier)) return null;
  if (supplier.supplierType === "MANUAL") {
    return { status: "UNSUPPORTED", errorCode: "MANUAL_SUPPLIER", message: "Manual supplier — no API to call. Update mappings manually." };
  }
  if (!supplier.apiBaseUrl || (supplier.authType && supplier.authType !== "NONE" && !supplier.credentialRef)) {
    return { status: "NOT_CONFIGURED", errorCode: "NOT_CONFIGURED", message: "Supplier API is not configured (apiBaseUrl and/or credentialRef missing). No call was made." };
  }
  return { status: "UNSUPPORTED", errorCode: "NO_ADAPTER", message: "No real supplier adapter is installed yet (framework + mock only). No call was made." };
}
async function getSupplierOr404(id: ObjectId) {
  const { suppliers } = await repos();
  const supplier = await suppliers.findOne({ _id: id });
  if (!supplier) throw notFound("Supplier");
  return { suppliers, supplier };
}

// ── Supplier config: extra Phase 7 fields (core owns the base fields) ──────
const SERVER_OWNED = ["balance", "connectionStatus", "lastError", "lastSuccessfulConnectionAt", "lastConnectionAttemptAt", "mappedCount", "activeMappingCount"];
function parseExtraSupplierFields(body: Record<string, unknown>): Record<string, unknown> {
  for (const k of SERVER_OWNED) if (body[k] !== undefined) fail(400, `${k} is server-owned and cannot be set`);
  validateSupplierConfig(body);
  const out: Record<string, unknown> = {};
  if (body["isMock"] !== undefined) {
    if (typeof body["isMock"] !== "boolean") fail(400, "isMock must be a boolean");
    out["isMock"] = body["isMock"];
  }
  if (body["apiVersion"] !== undefined) {
    const v = body["apiVersion"];
    if (v !== null && v !== "" && (typeof v !== "string" || !/^[A-Za-z0-9._-]{1,32}$/.test(v))) fail(400, "Invalid apiVersion");
    out["apiVersion"] = v ? String(v) : null;
  }
  if (body["accountIdentifier"] !== undefined) {
    const v = body["accountIdentifier"];
    if (v !== null && v !== "" && (typeof v !== "string" || v.trim().length > 120 || /\s/.test(v.trim()))) {
      fail(400, "Invalid accountIdentifier (non-secret id, no spaces, max 120 chars)");
    }
    out["accountIdentifier"] = v ? String(v).trim() : null;
  }
  if (body["timeoutMs"] !== undefined) {
    const v = Number(body["timeoutMs"]);
    if (!Number.isInteger(v) || v < 1000 || v > 60000) fail(400, "timeoutMs must be an integer 1000–60000");
    out["timeoutMs"] = v;
  }
  if (body["retry"] !== undefined) {
    const r = (body["retry"] ?? {}) as Record<string, unknown>;
    if (typeof r !== "object" || Array.isArray(r)) fail(400, "Invalid retry config");
    const retry = {
      maxAttempts: r["maxAttempts"] === undefined ? 2 : Number(r["maxAttempts"]),
      baseDelayMs: r["baseDelayMs"] === undefined ? 500 : Number(r["baseDelayMs"]),
      maxDelayMs: r["maxDelayMs"] === undefined ? 5000 : Number(r["maxDelayMs"]),
    };
    if (!Number.isInteger(retry.maxAttempts) || retry.maxAttempts < 0 || retry.maxAttempts > 5) fail(400, "retry.maxAttempts must be 0–5");
    if (!Number.isInteger(retry.baseDelayMs) || retry.baseDelayMs < 0 || retry.baseDelayMs > 10000) fail(400, "retry.baseDelayMs must be 0–10000");
    if (!Number.isInteger(retry.maxDelayMs) || retry.maxDelayMs < retry.baseDelayMs || retry.maxDelayMs > 30000) fail(400, "retry.maxDelayMs must be >= baseDelayMs and <= 30000");
    out["retry"] = retry;
  }
  return out;
}
const CORE_SUPPLIER_FIELDS = ["name", "status", "supportedCurrencies", "supportedCapabilities", "apiBaseUrl", "authType", "credentialRef"];

router.get("/suppliers", handle(async () => {
  const { suppliers } = await repos();
  const docs = await suppliers.find({}).sort({ name: 1 }).limit(200).toArray();
  return { items: await Promise.all(docs.map(supplierWithCount)) };
}));
router.get("/suppliers/:id", handle(async (req) => {
  const { supplier } = await getSupplierOr404(paramId(req));
  return supplierWithCount(supplier);
}));
router.post("/suppliers", handle(async (req) => {
  const body = (req.body ?? {}) as Record<string, unknown>;
  const extra = parseExtraSupplierFields(body);
  const created: any = await core.createSupplier((await repos()).suppliers, body);
  const { suppliers } = await repos();
  if (Object.keys(extra).length) {
    await suppliers.updateOne({ _id: toId(created.supplierId) }, { $set: { ...extra, updatedAt: new Date() } });
  }
  const doc = await suppliers.findOne({ _id: toId(created.supplierId) });
  await writeAdminAudit(req.tgUser!.id, "CREATE_SUPPLIER", created.supplierId, "Supplier",
    { code: created.code, supplierType: created.supplierType, isMock: isMockSupplier(doc) });
  return supplierViewExt(doc);
}));
router.patch("/suppliers/:id", handle(async (req) => {
  const id = paramId(req);
  const body = (req.body ?? {}) as Record<string, unknown>;
  const extra = parseExtraSupplierFields(body);
  const { suppliers } = await repos();
  if (CORE_SUPPLIER_FIELDS.some((k) => body[k] !== undefined)) {
    await core.updateSupplier(suppliers, id, body);
  } else if (!Object.keys(extra).length) {
    fail(400, "No fields to update");
  } else if (!(await suppliers.findOne({ _id: id }))) {
    throw notFound("Supplier");
  }
  if (Object.keys(extra).length) {
    await suppliers.updateOne({ _id: id }, { $set: { ...extra, updatedAt: new Date() } });
  }
  await writeAdminAudit(req.tgUser!.id, "UPDATE_SUPPLIER", String(id), "Supplier", { fields: Object.keys(body) });
  return supplierViewExt(await suppliers.findOne({ _id: id }));
}));
for (const [path, status, action] of [["activate", "ACTIVE", "ACTIVATE_SUPPLIER"], ["disable", "DISABLED", "DISABLE_SUPPLIER"]] as const) {
  router.post(`/suppliers/:id/${path}`, handle(async (req) => {
    const id = paramId(req);
    const { suppliers } = await repos();
    await core.updateSupplier(suppliers, id, { status });
    await writeAdminAudit(req.tgUser!.id, action, String(id), "Supplier", { status });
    return supplierViewExt(await suppliers.findOne({ _id: id }));
  }));
}

// ── Test connection (mock only can succeed; rate-limited, logged) ──────────
router.post("/suppliers/:id/test-connection", handle(async (req) => {
  const id = paramId(req);
  const { suppliers, supplier } = await getSupplierOr404(id);
  if (supplier.status === "DISABLED") fail(409, "Supplier is disabled");
  checkRateLimit(`test:${id}:${req.tgUser!.id}`, 5, 60_000, 5_000);
  const started = Date.now();
  const blocked = notCallable(supplier);
  const now = new Date();
  if (blocked) {
    await suppliers.updateOne({ _id: id }, { $set: {
      connectionStatus: blocked.status, lastError: blocked.message,
      lastConnectionAttemptAt: now, updatedAt: now,
    } });
    await writeApiLog({ supplierId: id, supplierCode: supplier.code, type: "TEST_CONNECTION",
      status: blocked.status, errorCode: blocked.errorCode, errorMessage: blocked.message,
      durationMs: Date.now() - started, actorId: req.tgUser!.id });
    await writeAdminAudit(req.tgUser!.id, "SUPPLIER_TEST_CONNECTION", String(id), "Supplier", { result: blocked.status });
    return { ok: false, mock: false, status: blocked.status, errorCode: blocked.errorCode,
      message: blocked.message, capabilities: supplier.supportedCapabilities ?? [],
      lastSuccessfulConnectionAt: supplier.lastSuccessfulConnectionAt ?? null, checkedAt: now };
  }
  try {
    const { data, source } = await mockCall(supplier, "testConnection");
    await suppliers.updateOne({ _id: id }, { $set: {
      connectionStatus: "CONNECTED_MOCK", lastError: null,
      lastSuccessfulConnectionAt: now, lastConnectionAttemptAt: now, updatedAt: now,
    } });
    await writeApiLog({ supplierId: id, supplierCode: supplier.code, type: "TEST_CONNECTION",
      status: "MOCK_SUCCESS", isMock: true, durationMs: Date.now() - started,
      actorId: req.tgUser!.id, responseSummary: { source, capabilities: data?.capabilities ?? [] } });
    await writeAdminAudit(req.tgUser!.id, "SUPPLIER_TEST_CONNECTION", String(id), "Supplier", { result: "MOCK_SUCCESS" });
    return { ok: true, mock: true, status: "CONNECTED_MOCK", source,
      message: "Mock adapter responded. This is NOT a real supplier connection.",
      capabilities: data?.capabilities ?? supplier.supportedCapabilities ?? [],
      lastSuccessfulConnectionAt: now, checkedAt: now };
  } catch (err) {
    const message = sanitizeError(err);
    const timedOut = (err as { code?: string }).code === "TIMEOUT";
    await suppliers.updateOne({ _id: id }, { $set: {
      connectionStatus: "ERROR", lastError: message, lastConnectionAttemptAt: now, updatedAt: now } });
    await writeApiLog({ supplierId: id, supplierCode: supplier.code, type: "TEST_CONNECTION",
      status: timedOut ? "TIMEOUT" : "ERROR", isMock: true, errorCode: timedOut ? "TIMEOUT" : "MOCK_ERROR",
      errorMessage: message, durationMs: Date.now() - started, actorId: req.tgUser!.id });
    return { ok: false, mock: true, status: "ERROR", message,
      capabilities: supplier.supportedCapabilities ?? [],
      lastSuccessfulConnectionAt: supplier.lastSuccessfulConnectionAt ?? null, checkedAt: now };
  }
}));

// ── Balance (stored value + refresh; unsupported/stale are explicit) ───────
router.get("/suppliers/:id/balance", handle(async (req) => {
  const { supplier } = await getSupplierOr404(paramId(req));
  const blocked = notCallable(supplier);
  return { supplierId: String(supplier._id), mock: isMockSupplier(supplier),
    adapterStatus: blocked ? blocked.status : "MOCK", balance: balanceView(supplier) };
}));
router.post("/suppliers/:id/balance/refresh", handle(async (req) => {
  const id = paramId(req);
  const { suppliers, supplier } = await getSupplierOr404(id);
  if (supplier.status === "DISABLED") fail(409, "Supplier is disabled");
  checkRateLimit(`balance:${id}:${req.tgUser!.id}`, 10, 60_000, 2_000);
  const started = Date.now();
  const blocked = notCallable(supplier);
  if (blocked) {
    const balance = { ...(supplier.balance ?? {}), status: blocked.status === "NOT_CONFIGURED" ? "UNKNOWN" : "UNSUPPORTED" };
    await suppliers.updateOne({ _id: id }, { $set: { balance, updatedAt: new Date() } });
    await writeApiLog({ supplierId: id, supplierCode: supplier.code, type: "BALANCE",
      status: blocked.status, errorCode: blocked.errorCode, errorMessage: blocked.message,
      durationMs: Date.now() - started, actorId: req.tgUser!.id });
    return { ok: false, mock: false, status: blocked.status, message: blocked.message,
      balance: balanceView({ ...supplier, balance }) };
  }
  const { data, source } = await mockCall(supplier, "getBalance");
  const amount = fromUnits(toUnits(data?.amount, "balance amount"));
  const currency = String(data?.currency ?? "MMK");
  const balance = { amount, currency, updatedAt: new Date(), status: "MOCK" };
  await suppliers.updateOne({ _id: id }, { $set: { balance, updatedAt: new Date() } });
  await writeApiLog({ supplierId: id, supplierCode: supplier.code, type: "BALANCE",
    status: "MOCK_SUCCESS", isMock: true, durationMs: Date.now() - started,
    actorId: req.tgUser!.id, responseSummary: { source, amount, currency } });
  await writeAdminAudit(req.tgUser!.id, "SUPPLIER_BALANCE_REFRESH", String(id), "Supplier", { result: "MOCK", currency });
  return { ok: true, mock: true, status: "MOCK", source,
    message: "Mock balance — not real money.", balance: balanceView({ balance }) };
}));

// ── External product list validation (shared by preview + syncs) ───────────
interface ExternalItem {
  externalProductId: string; externalSku: string; externalVariantId: string;
  name: string; cost: string | null; currency: string | null; availability: string;
}
function parseExternalItems(raw: unknown, supplier: any, opts: { requireCost: boolean }): { items: ExternalItem[]; errors: { index: number; error: string }[] } {
  if (!Array.isArray(raw)) return fail(400, "externalProducts/items must be an array");
  if (raw.length > 200) fail(400, "At most 200 items per request");
  const items: ExternalItem[] = []; const errors: { index: number; error: string }[] = [];
  (raw as any[]).forEach((r, index) => {
    try {
      if (!r || typeof r !== "object") fail(400, "Item must be an object");
      core.assertNoSecrets(r);
      const externalProductId = String(r.externalProductId ?? "").trim();
      if (!externalProductId || externalProductId.length > 120) fail(400, "externalProductId is required (max 120 chars)");
      const costRaw = r.cost ?? r.supplierCost;
      let cost: string | null = null;
      if (costRaw !== undefined && costRaw !== null && costRaw !== "") cost = fromUnits(toUnits(costRaw, "cost"));
      else if (opts.requireCost) fail(400, "cost is required");
      const currency = r.currency ?? r.supplierCurrency ?? null;
      if (currency !== null && !(supplier.supportedCurrencies ?? []).includes(currency)) {
        fail(400, `currency ${String(currency)} is not in supplier supportedCurrencies`);
      }
      if (cost !== null && !currency) fail(400, "currency is required with cost");
      items.push({
        externalProductId,
        externalSku: String(r.externalSku ?? "").trim().slice(0, 120),
        externalVariantId: String(r.externalVariantId ?? "").trim().slice(0, 120),
        name: String(r.name ?? r.supplierProductName ?? "").trim().slice(0, 200),
        cost, currency: currency ? String(currency) : null,
        availability: normalizeAvailability(r.availability),
      });
    } catch (err) { errors.push({ index, error: sanitizeError(err) }); }
  });
  return { items, errors };
}
const itemKey = (i: { externalProductId: string; externalSku?: string; externalVariantId?: string }) =>
  `${i.externalProductId}|${i.externalSku ?? ""}|${i.externalVariantId ?? ""}`;
async function externalItemsFor(req: Request, supplier: any, requireCost: boolean) {
  const body = (req.body ?? {}) as Record<string, unknown>;
  const posted = body["externalProducts"] ?? body["items"];
  if (posted !== undefined) return { ...parseExternalItems(posted, supplier, { requireCost }), source: "posted" as const, mock: false, blocked: null };
  const blocked = notCallable(supplier);
  if (blocked) return { blocked, items: [] as ExternalItem[], errors: [] as { index: number; error: string }[], source: "none" as const, mock: false };
  const { data, source } = await mockCall(supplier, "listProducts");
  const list = Array.isArray(data) ? data : data?.items ?? data?.products ?? [];
  return { ...parseExternalItems(list, supplier, { requireCost }), source, mock: true, blocked: null };
}

// ── Product sync PREVIEW (read-only: no import/activate/price change) ──────
router.post("/suppliers/:id/sync/preview", handle(async (req) => {
  const id = paramId(req);
  const { supplier } = await getSupplierOr404(id);
  checkRateLimit(`preview:${id}:${req.tgUser!.id}`, 10, 60_000);
  const started = Date.now();
  const got = await externalItemsFor(req, supplier, false);
  if (got.blocked) {
    await writeApiLog({ supplierId: id, supplierCode: supplier.code, type: "PRODUCT_SYNC_PREVIEW",
      status: got.blocked.status, errorCode: got.blocked.errorCode, errorMessage: got.blocked.message,
      durationMs: Date.now() - started, actorId: req.tgUser!.id });
    return { ok: false, mock: false, status: got.blocked.status, message: got.blocked.message,
      summary: { total: 0, new: 0, unchanged: 0, changed: 0, duplicate: 0, invalid: 0 }, items: [], errors: [] };
  }
  const { mappings } = await repos();
  const existing = await mappings.find({ supplierId: id }).limit(1000).toArray();
  const byKey = new Map(existing.map((m) => [itemKey(m), m]));
  const seen = new Set<string>();
  const rows = got.items.map((item) => {
    const key = itemKey(item);
    if (seen.has(key)) return { ...item, action: "DUPLICATE_IN_LIST", mappingId: null, changes: [] as string[] };
    seen.add(key);
    const m = byKey.get(key);
    if (!m) return { ...item, action: "NEW", mappingId: null, changes: [] as string[] };
    const changes: string[] = [];
    if (item.cost !== null && item.cost !== m.supplierCost) changes.push(`cost ${m.supplierCost} → ${item.cost}`);
    if (item.currency && item.currency !== m.supplierCurrency) changes.push(`currency ${m.supplierCurrency} → ${item.currency}`);
    if (item.availability !== m.availability) changes.push(`availability ${m.availability} → ${item.availability}`);
    if (item.name && item.name !== m.supplierProductName) changes.push("name changed");
    return { ...item, action: changes.length ? "CHANGED" : "UNCHANGED", mappingId: String(m._id), changes };
  });
  const summary = {
    total: rows.length + got.errors.length,
    new: rows.filter((r) => r.action === "NEW").length,
    unchanged: rows.filter((r) => r.action === "UNCHANGED").length,
    changed: rows.filter((r) => r.action === "CHANGED").length,
    duplicate: rows.filter((r) => r.action === "DUPLICATE_IN_LIST").length,
    invalid: got.errors.length,
  };
  await writeApiLog({ supplierId: id, supplierCode: supplier.code, type: "PRODUCT_SYNC_PREVIEW",
    status: got.mock ? "MOCK_SUCCESS" : "SUCCESS", isMock: got.mock,
    durationMs: Date.now() - started, actorId: req.tgUser!.id,
    responseSummary: { source: got.source, ...summary } });
  await writeAdminAudit(req.tgUser!.id, "SUPPLIER_SYNC_PREVIEW", String(id), "Supplier", { ...summary, mock: got.mock });
  return { ok: true, mock: got.mock, status: got.mock ? "MOCK" : "PREVIEW", source: got.source,
    message: "Preview only — nothing was imported, activated or repriced.",
    summary, items: rows, errors: got.errors };
}));

// ── Cost / availability sync (mapping fields + history only) ───────────────
async function syncMappings(req: Request, kind: "cost" | "availability") {
  const id = paramId(req);
  const { supplier } = await getSupplierOr404(id);
  if (supplier.status === "DISABLED") fail(409, "Supplier is disabled");
  checkRateLimit(`sync-${kind}:${id}:${req.tgUser!.id}`, 10, 60_000);
  const started = Date.now();
  const got = await externalItemsFor(req, supplier, kind === "cost");
  const type = kind === "cost" ? "COST_SYNC" : "AVAILABILITY_SYNC";
  if (got.blocked) {
    await writeApiLog({ supplierId: id, supplierCode: supplier.code, type,
      status: got.blocked.status, errorCode: got.blocked.errorCode, errorMessage: got.blocked.message,
      durationMs: Date.now() - started, actorId: req.tgUser!.id });
    return { ok: false, mock: false, status: got.blocked.status, message: got.blocked.message, results: [], errors: [] };
  }
  const { mappings } = await repos();
  const results: Record<string, unknown>[] = [];
  for (const item of got.items) {
    const candidates = await mappings.find({ supplierId: id, externalProductId: item.externalProductId }).limit(20).toArray();
    const m = candidates.find((c) =>
      (item.externalSku ? c.externalSku === item.externalSku : true) &&
      (item.externalVariantId ? (c.externalVariantId ?? "") === item.externalVariantId : true) &&
      (!item.externalSku && !item.externalVariantId ? candidates.length === 1 : true));
    if (!m) { results.push({ externalProductId: item.externalProductId, result: candidates.length ? "AMBIGUOUS" : "NOT_MAPPED" }); continue; }
    const now = new Date();
    if (kind === "availability") {
      // Unknown-safe: unrecognised availability was normalised to UNKNOWN;
      // mappings/products are never deactivated by a sync.
      await mappings.updateOne({ _id: m._id }, { $set: {
        availability: item.availability, lastSyncedAt: now,
        syncStatus: got.mock ? "MOCK" : "OK", updatedAt: now } });
      results.push({ externalProductId: item.externalProductId, mappingId: String(m._id),
        result: item.availability === m.availability ? "UNCHANGED" : "UPDATED",
        availability: item.availability });
      continue;
    }
    if (item.currency !== m.supplierCurrency) {
      results.push({ externalProductId: item.externalProductId, mappingId: String(m._id),
        result: "INVALID", error: `currency ${item.currency} != mapping currency ${m.supplierCurrency}; no FX conversion guessed` });
      continue;
    }
    if (item.cost === m.supplierCost) {
      await mappings.updateOne({ _id: m._id }, { $set: { lastSyncedAt: now, syncStatus: got.mock ? "MOCK" : "OK", updatedAt: now } });
      results.push({ externalProductId: item.externalProductId, mappingId: String(m._id), result: "UNCHANGED", cost: item.cost });
      continue;
    }
    const prev = toUnits(m.supplierCost, "supplierCost");
    const next = toUnits(item.cost!, "cost");
    const percent = prev === 0n ? null : fromUnits(((next - prev) * 100n * SCALE) / prev);
    await mappings.updateOne({ _id: m._id }, {
      $set: {
        supplierCost: item.cost, previousCost: m.supplierCost,
        costChange: { amount: fromUnits(next - prev), percent, changedAt: now },
        lastSyncedAt: now, syncStatus: got.mock ? "MOCK" : "OK", updatedAt: now,
      },
      $push: { costHistory: { $each: [{
        cost: item.cost, currency: item.currency, previousCost: m.supplierCost,
        source: got.mock ? "MOCK_SYNC" : "COST_SYNC", changedBy: req.tgUser!.id, changedAt: now,
      }], $slice: -50 } },
    } as any);
    results.push({ externalProductId: item.externalProductId, mappingId: String(m._id),
      result: "UPDATED", previousCost: m.supplierCost, cost: item.cost, currency: item.currency });
  }
  const updated = results.filter((r) => r["result"] === "UPDATED").length;
  await writeApiLog({ supplierId: id, supplierCode: supplier.code, type,
    status: got.mock ? "MOCK_SUCCESS" : "SUCCESS", isMock: got.mock,
    durationMs: Date.now() - started, actorId: req.tgUser!.id,
    responseSummary: { source: got.source, total: results.length, updated, invalid: got.errors.length } });
  await writeAdminAudit(req.tgUser!.id, kind === "cost" ? "SUPPLIER_COST_SYNC" : "SUPPLIER_AVAILABILITY_SYNC",
    String(id), "Supplier", { total: results.length, updated, mock: got.mock });
  return { ok: true, mock: got.mock, status: got.mock ? "MOCK" : "SYNCED", source: got.source,
    message: kind === "cost"
      ? "Mapping costs/history updated only — selling prices were not changed."
      : "Mapping availability updated only — nothing was deactivated.",
    results, errors: got.errors };
}
router.post("/suppliers/:id/sync/costs", handle((req) => syncMappings(req, "cost")));
router.post("/suppliers/:id/sync/availability", handle((req) => syncMappings(req, "availability")));

// ── Order prep: PREPARED draft only, explicitly NOT submitted ──────────────
router.post("/suppliers/:id/order-prep", handle(async (req) => {
  const id = paramId(req);
  const { supplier } = await getSupplierOr404(id);
  if (supplier.status === "DISABLED") fail(409, "Supplier is disabled");
  checkRateLimit(`order-prep:${id}:${req.tgUser!.id}`, 20, 60_000);
  const body = (req.body ?? {}) as Record<string, unknown>;
  core.assertNoSecrets(body);
  const quantity = Number(body["quantity"] ?? 1);
  if (!Number.isInteger(quantity) || quantity < 1 || quantity > 100) fail(400, "quantity must be an integer 1–100");
  const accountIdentifier = body["accountIdentifier"] ?? body["playerId"] ?? supplier.accountIdentifier ?? null;
  if (accountIdentifier !== null && (typeof accountIdentifier !== "string" || accountIdentifier.trim().length > 120)) {
    fail(400, "Invalid accountIdentifier/playerId");
  }
  const { mappings } = await repos();
  let mapping: any = null;
  if (typeof body["mappingId"] === "string" && /^[a-f0-9]{24}$/i.test(body["mappingId"])) {
    mapping = await mappings.findOne({ _id: toId(body["mappingId"]), supplierId: id });
  } else if (typeof body["externalProductId"] === "string" && body["externalProductId"].trim()) {
    mapping = await mappings.findOne({ supplierId: id, externalProductId: body["externalProductId"].trim(),
      ...(body["externalVariantId"] ? { externalVariantId: String(body["externalVariantId"]) } : {}) });
  } else fail(400, "mappingId or externalProductId is required");
  if (!mapping) throw notFound("Mapping for this supplier");
  if (mapping.status !== "ACTIVE") fail(409, "Mapping is not ACTIVE");
  const warnings = ["Draft only — NOT submitted to any supplier. No order was created."];
  if (isMockSupplier(supplier)) warnings.push("Mock supplier — this draft can never be submitted.");
  if (mapping.availability !== "AVAILABLE") warnings.push(`Mapping availability is ${mapping.availability}.`);
  if (supplier.status !== "ACTIVE") warnings.push(`Supplier status is ${supplier.status}.`);
  const estimatedCost = fromUnits(toUnits(mapping.supplierCost, "supplierCost") * BigInt(quantity));
  const draft = {
    status: "PREPARED", submitted: false, mock: isMockSupplier(supplier),
    supplierId: String(id), supplierCode: supplier.code, adapter: isMockSupplier(supplier) ? "MOCK" : "NONE",
    mappingId: String(mapping._id), productId: String(mapping.productId),
    externalProductId: mapping.externalProductId, externalSku: mapping.externalSku ?? "",
    externalVariantId: mapping.externalVariantId ?? "", internalVariantId: mapping.internalVariantId ?? null,
    quantity, unitCost: mapping.supplierCost, currency: mapping.supplierCurrency,
    estimatedCost, accountIdentifier: accountIdentifier ? String(accountIdentifier).trim() : null,
    preparedAt: new Date(), preparedBy: req.tgUser!.id, warnings,
  };
  await writeApiLog({ supplierId: id, supplierCode: supplier.code, type: "ORDER_PREP",
    status: draft.mock ? "MOCK_SUCCESS" : "SUCCESS", isMock: draft.mock, actorId: req.tgUser!.id,
    requestSummary: { mappingId: draft.mappingId, quantity },
    responseSummary: { status: "PREPARED", submitted: false, estimatedCost, currency: draft.currency } });
  await writeAdminAudit(req.tgUser!.id, "SUPPLIER_ORDER_PREP", String(id), "Supplier",
    { mappingId: draft.mappingId, quantity, submitted: false, mock: draft.mock });
  return { draft };
}));

// ── API logs (filters + pagination; sanitized at write time) ───────────────
router.get("/supplier-api-logs", handle(async (req) => {
  const { apiLogs } = await repos();
  const filter: Record<string, unknown> = {};
  const q = (k: string) => String(req.query[k] ?? "").trim();
  if (q("supplierId")) {
    if (!/^[a-f0-9]{24}$/i.test(q("supplierId"))) fail(400, "Invalid supplierId");
    filter["supplierId"] = toId(q("supplierId"));
  }
  const TYPES = ["TEST_CONNECTION", "BALANCE", "PRODUCT_SYNC_PREVIEW", "COST_SYNC", "AVAILABILITY_SYNC", "ORDER_PREP", "MAPPING"];
  const STATUSES = ["SUCCESS", "MOCK_SUCCESS", "ERROR", "NOT_CONFIGURED", "UNSUPPORTED", "RATE_LIMITED", "TIMEOUT"];
  if (q("type")) { if (!TYPES.includes(q("type"))) fail(400, "Invalid type"); filter["type"] = q("type"); }
  if (q("status")) { if (!STATUSES.includes(q("status"))) fail(400, "Invalid status"); filter["status"] = q("status"); }
  if (q("errorCode")) filter["errorCode"] = q("errorCode").slice(0, 64);
  if (q("error")) {
    const escaped = q("error").slice(0, 100).replace(/[.*+?^${}()|[\]\\]/g, "\\$&");
    filter["errorMessage"] = { $regex: escaped, $options: "i" };
  }
  const from = q("from") ? new Date(q("from")) : null;
  const to = q("to") ? new Date(q("to")) : null;
  if ((from && isNaN(from.getTime())) || (to && isNaN(to.getTime()))) fail(400, "Invalid from/to date");
  if (from || to) filter["createdAt"] = { ...(from ? { $gte: from } : {}), ...(to ? { $lte: to } : {}) };
  const pageRaw = Number(req.query["page"] ?? 1);
  const page = Number.isSafeInteger(pageRaw) && pageRaw > 0 ? pageRaw : 1;
  const limitRaw = Number(req.query["limit"] ?? 50);
  const limit = Number.isSafeInteger(limitRaw) && limitRaw > 0 ? Math.min(limitRaw, 100) : 50;
  const [docs, total] = await Promise.all([
    apiLogs.find(filter).sort({ createdAt: -1 }).skip((page - 1) * limit).limit(limit).toArray(),
    apiLogs.countDocuments(filter),
  ]);
  return {
    items: docs.map((d: any) => ({
      id: String(d._id), supplierId: String(d.supplierId), supplierCode: d.supplierCode ?? null,
      type: d.type, status: d.status, isMock: Boolean(d.isMock),
      httpStatus: d.httpStatus ?? null, durationMs: d.durationMs ?? null,
      errorCode: d.errorCode ?? null, errorMessage: d.errorMessage ?? null,
      requestSummary: redactSecrets(d.requestSummary ?? {}),
      responseSummary: redactSecrets(d.responseSummary ?? {}),
      actorId: d.actorId ?? null, createdAt: d.createdAt ?? null,
    })),
    total, page, pages: Math.max(1, Math.ceil(total / limit)), limit,
  };
}));

// ── Mappings (variant-aware extension over product-core) ───────────────────
function parseVariantFields(body: Record<string, unknown>): Record<string, unknown> {
  const out: Record<string, unknown> = {};
  if (body["externalVariantId"] !== undefined) {
    const v = String(body["externalVariantId"] ?? "").trim();
    if (v.length > 120) fail(400, "externalVariantId too long");
    out["externalVariantId"] = v;
  }
  if (body["internalVariantId"] !== undefined) {
    const v = body["internalVariantId"];
    if (v !== null && v !== "" && (typeof v !== "string" || v.trim().length > 120)) fail(400, "Invalid internalVariantId");
    out["internalVariantId"] = v ? String(v).trim() : null;
  }
  return out;
}
router.get("/products/:id/mappings", handle(async (req) => {
  const { mappings } = await repos();
  return { items: (await mappings.find({ productId: paramId(req) }).limit(100).toArray()).map(mappingViewExt) };
}));
router.get("/supplier-mappings", handle(async (req) => {
  const { mappings } = await repos();
  const filter: Record<string, unknown> = {};
  const supplierId = String(req.query["supplierId"] ?? "");
  const productId = String(req.query["productId"] ?? "");
  const status = String(req.query["status"] ?? "");
  const availability = String(req.query["availability"] ?? "");
  if (supplierId) { if (!/^[a-f0-9]{24}$/i.test(supplierId)) fail(400, "Invalid supplierId"); filter["supplierId"] = toId(supplierId); }
  if (productId) { if (!/^[a-f0-9]{24}$/i.test(productId)) fail(400, "Invalid productId"); filter["productId"] = toId(productId); }
  if (status) { if (!["ACTIVE", "INACTIVE"].includes(status)) fail(400, "Invalid status"); filter["status"] = status; }
  if (availability) { if (!(AVAILABILITY as readonly string[]).includes(availability)) fail(400, "Invalid availability"); filter["availability"] = availability; }
  const pageRaw = Number(req.query["page"] ?? 1);
  const page = Number.isSafeInteger(pageRaw) && pageRaw > 0 ? pageRaw : 1;
  const limit = 50;
  const [docs, total] = await Promise.all([
    mappings.find(filter).sort({ createdAt: -1 }).skip((page - 1) * limit).limit(limit).toArray(),
    mappings.countDocuments(filter),
  ]);
  return { items: docs.map(mappingViewExt), total, page, pages: Math.max(1, Math.ceil(total / limit)) };
}));
// Duplicate check before create: supplier + external id + sku (+ variant).
router.get("/supplier-mappings/check-duplicate", handle(async (req) => {
  const supplierId = String(req.query["supplierId"] ?? "");
  const externalProductId = String(req.query["externalProductId"] ?? "").trim();
  const externalSku = String(req.query["externalSku"] ?? "").trim();
  const externalVariantId = String(req.query["externalVariantId"] ?? "").trim();
  if (!/^[a-f0-9]{24}$/i.test(supplierId) || !externalProductId) {
    fail(400, "supplierId and externalProductId are required");
  }
  const { mappings } = await repos();
  const existing = await mappings.findOne({ supplierId: toId(supplierId), externalProductId, externalSku });
  const exactVariant = existing && (existing.externalVariantId ?? "") === externalVariantId;
  return {
    duplicate: Boolean(existing),
    duplicateReason: !existing ? null : exactVariant ? "EXACT" : "LEGACY_KEY_EXISTS_DIFFERENT_VARIANT",
    mapping: existing ? mappingViewExt(existing) : null,
  };
}));
router.get("/supplier-mappings/:id", handle(async (req) => {
  const { mappings } = await repos();
  const mapping = await mappings.findOne({ _id: paramId(req) });
  if (!mapping) throw notFound("Mapping");
  return mappingViewExt(mapping);
}));
router.get("/supplier-mappings/:id/history", handle(async (req) => {
  const id = paramId(req);
  const { mappings } = await repos();
  const mapping = await mappings.findOne({ _id: id });
  if (!mapping) throw notFound("Mapping");
  const audit = await (await getCollection<any>("auditlogs"))
    .find({ targetId: String(id) }).sort({ timestamp: -1 }).limit(50).toArray();
  return {
    mappingId: String(id),
    costHistory: Array.isArray(mapping.costHistory) ? [...mapping.costHistory].reverse() : [],
    activity: audit.map((a: any) => ({
      id: String(a._id), action: a.action, adminId: a.adminId ?? null,
      details: redactSecrets(a.details ?? {}), timestamp: a.timestamp ?? null,
    })),
  };
}));
router.post("/supplier-mappings", handle(async (req) => {
  const body = { ...((req.body ?? {}) as Record<string, unknown>) };
  const variant = parseVariantFields(body);
  // MAINTENANCE is a Phase 7 availability core does not know yet; apply it at
  // route level after core creates the mapping with a core-valid value.
  const maintenance = body["availability"] === "MAINTENANCE";
  if (maintenance) body["availability"] = "UNKNOWN";
  const r = await repos();
  if (variant["internalVariantId"] && typeof body["productId"] === "string" && typeof body["supplierId"] === "string" &&
      /^[a-f0-9]{24}$/i.test(body["productId"]) && /^[a-f0-9]{24}$/i.test(body["supplierId"])) {
    const dupVariant = await r.mappings.findOne({
      productId: toId(body["productId"]), supplierId: toId(body["supplierId"]),
      internalVariantId: variant["internalVariantId"], status: "ACTIVE",
    });
    if (dupVariant) fail(409, "This internal variant already has an active mapping for this supplier");
  }
  const created: any = await core.createMapping(r, body, toId);
  const set: Record<string, unknown> = { ...variant, syncStatus: "NEVER_SYNCED", updatedAt: new Date() };
  if (maintenance) set["availability"] = "MAINTENANCE";
  await r.mappings.updateOne({ _id: toId(created.id) }, { $set: set });
  await writeAdminAudit(req.tgUser!.id, "CREATE_SUPPLIER_MAPPING", created.id, "SupplierMapping",
    { productId: created.productId, supplierId: created.supplierId, externalProductId: created.externalProductId,
      externalVariantId: variant["externalVariantId"] ?? "", internalVariantId: variant["internalVariantId"] ?? null });
  return mappingViewExt(await r.mappings.findOne({ _id: toId(created.id) }));
}));
// Changing supplier cost here never changes the product selling price;
// price changes require the explicit apply-price endpoint.
router.patch("/supplier-mappings/:id", handle(async (req) => {
  const id = paramId(req);
  const body = { ...((req.body ?? {}) as Record<string, unknown>) };
  const variant = parseVariantFields(body);
  const maintenance = body["availability"] === "MAINTENANCE";
  if (maintenance) delete body["availability"];
  const r = await repos();
  const current = await r.mappings.findOne({ _id: id });
  if (!current) throw notFound("Mapping");
  if (variant["internalVariantId"]) {
    const dupVariant = await r.mappings.findOne({
      _id: { $ne: id }, productId: current.productId, supplierId: current.supplierId,
      internalVariantId: variant["internalVariantId"], status: "ACTIVE",
    });
    if (dupVariant) fail(409, "This internal variant already has an active mapping for this supplier");
  }
  const coreFields = ["supplierProductName", "supplierCost", "supplierCurrency", "availability", "status", "metadata"];
  if (coreFields.some((k) => body[k] !== undefined)) {
    await core.updateMapping(r, id, body);
  } else if (!Object.keys(variant).length && !maintenance) {
    fail(400, "No fields to update");
  }
  const set: Record<string, unknown> = { ...variant, updatedAt: new Date() };
  if (maintenance) set["availability"] = "MAINTENANCE";
  if (Object.keys(set).length > 1) await r.mappings.updateOne({ _id: id }, { $set: set });
  await writeAdminAudit(req.tgUser!.id, "UPDATE_SUPPLIER_MAPPING", String(id), "SupplierMapping", { fields: Object.keys(req.body ?? {}) });
  return mappingViewExt(await r.mappings.findOne({ _id: id }));
}));
router.post("/supplier-mappings/:id/disable", handle(async (req) => {
  const id = paramId(req);
  const r = await repos();
  await core.updateMapping(r, id, { status: "INACTIVE" });
  await writeAdminAudit(req.tgUser!.id, "DISABLE_SUPPLIER_MAPPING", String(id), "SupplierMapping", {});
  return mappingViewExt(await r.mappings.findOne({ _id: id }));
}));

router.get("/products/:id/availability", handle(async (req) => {
  const r = await repos();
  const product = await r.products.findOne({ _id: paramId(req) });
  if (!product) throw notFound("Product");
  const maps = await r.mappings.find({ productId: product._id }).toArray();
  const sup = await r.suppliers.find({ _id: { $in: maps.map((m) => m.supplierId) } }).toArray();
  return core.resolveAvailability(product, maps, new Map(sup.map((s) => [String(s._id), s])));
}));

// Saves a rule. It never changes the product's selling price.
router.put("/products/:id/pricing-rule", handle(async (req) => {
  const productId = paramId(req);
  const { products } = await repos();
  if (!(await products.findOne({ _id: productId }))) throw notFound("Product");
  const rule = core.parsePricingRule(req.body);
  await (await getCollection("pricingrules")).replaceOne(
    { productId },
    { productId, ...rule, updatedBy: req.tgUser!.id, updatedAt: new Date() },
    { upsert: true },
  );
  await writeAdminAudit(req.tgUser!.id, "UPDATE_PRICING_RULE", String(productId), "PricingRule", { mode: rule.mode });
  return { rule };
}));

// Preview from the saved rule and one mapping's cost. Read-only.
router.get("/products/:id/price-preview", handle(async (req) => {
  const productId = paramId(req);
  const rule = await (await getCollection<any>("pricingrules")).findOne({ productId });
  if (!rule) throw notFound("Pricing rule");
  if (rule.mode === "FIXED") return { price: core.calculatePrice(rule) };
  const mappingId = String(req.query["mappingId"] ?? "");
  if (!/^[a-f0-9]{24}$/i.test(mappingId)) fail(400, "mappingId is required");
  const { mappings } = await repos();
  const m = await mappings.findOne({ _id: toId(mappingId), productId });
  if (!m) throw notFound("Mapping");
  const rate = m.supplierCurrency === "MMK" ? null
    : await (await getCollection<any>("currencies")).findOne({ currencyCode: m.supplierCurrency });
  return { price: core.calculatePrice(rule, { cost: m.supplierCost, currency: m.supplierCurrency, rateToMMK: rate?.rateToMMK }) };
}));

export default router;
