/**
 * SessionStore — Mongo-backed Telegraf session store with TTL and a
 * bounded in-memory fallback.
 *
 * Why: Telegraf's default `session()` keeps every session in a process
 * Map with no expiry — wizard/scene state is lost on every restart and
 * the Map grows for the life of the process (one entry per user who ever
 * touched the bot). This store persists sessions in MongoDB (the bot's
 * existing database) so a restart/deploy no longer drops customers out
 * of half-finished flows, and a TTL index reaps idle sessions.
 *
 * TTL: 48h from last write. sessionExpiry middleware clears flow state
 * after 24h idle (with a customer notice); keeping the document a day
 * longer preserves that notice, after which the session simply starts
 * fresh.
 *
 * Fallback: if Mongo is unreachable (or a session is not JSON-safe /
 * oversized), reads/writes fall back to a bounded in-memory Map with the
 * same TTL and a hard entry cap, so a database blip degrades to the old
 * behaviour instead of failing every update. Fallback entries are
 * dropped once Mongo accepts a write for that key again. Note the
 * inherent limit: a session that only exists in Mongo cannot be read
 * while Mongo is down, so that one update starts from fallback/empty
 * state rather than erroring.
 *
 * Implements the Telegraf store interface: get(key) / set(key, value) /
 * delete(key), all async-safe.
 */

const DEFAULT_TTL_MS = 48 * 60 * 60 * 1000; // 48h idle
const DEFAULT_MAX_FALLBACK_ENTRIES = 5000;
const DEFAULT_MAX_SESSION_BYTES = 256 * 1024; // wizard state is tiny; bulk drafts fit
const LOG_THROTTLE_MS = 60_000;

class MongoSessionStore {
  constructor({
    model = null,
    ttlMs = DEFAULT_TTL_MS,
    maxFallbackEntries = DEFAULT_MAX_FALLBACK_ENTRIES,
    maxSessionBytes = DEFAULT_MAX_SESSION_BYTES,
    now = () => Date.now(),
    logger = console,
  } = {}) {
    this._model = model; // lazy-required in production so tests can inject a fake
    this.ttlMs = ttlMs;
    this.maxFallbackEntries = maxFallbackEntries;
    this.maxSessionBytes = maxSessionBytes;
    this._now = now;
    this._logger = logger;
    this._fallback = new Map(); // key -> { value, expiresAt }
    this._lastErrorLogAt = 0;
  }

  get model() {
    if (!this._model) this._model = require('../models/BotSession');
    return this._model;
  }

  /** True when the model's Mongoose connection is usable (fakes: always). */
  _mongoReady() {
    const readyState = this.model?.db?.readyState;
    return readyState === undefined || readyState === 1;
  }

  _logError(action, err) {
    const now = this._now();
    if (now - this._lastErrorLogAt < LOG_THROTTLE_MS) return;
    this._lastErrorLogAt = now;
    this._logger.error(
      `[SessionStore] Mongo ${action} failed, using in-memory fallback:`,
      err?.message || err,
    );
  }

  // ── Bounded fallback ──────────────────────────────────────────────────────

  _fallbackGet(key) {
    const entry = this._fallback.get(key);
    if (!entry) return undefined;
    if (entry.expiresAt <= this._now()) {
      this._fallback.delete(key);
      return undefined;
    }
    // Return a copy when possible so callers cannot mutate the stored ref.
    try { return JSON.parse(JSON.stringify(entry.value)); } catch { return entry.value; }
  }

  _fallbackSet(key, value) {
    this.pruneFallback();
    // Refresh insertion order so eviction drops the least-recently-written.
    this._fallback.delete(key);
    this._fallback.set(key, { value, expiresAt: this._now() + this.ttlMs });
    while (this._fallback.size > this.maxFallbackEntries) {
      const oldest = this._fallback.keys().next().value;
      if (oldest === undefined) break;
      this._fallback.delete(oldest);
    }
  }

  /** Drop expired fallback entries. Returns how many were removed. */
  pruneFallback(now = this._now()) {
    let removed = 0;
    for (const [key, entry] of this._fallback) {
      if (entry.expiresAt <= now) {
        this._fallback.delete(key);
        removed += 1;
      }
    }
    return removed;
  }

  get fallbackSize() {
    return this._fallback.size;
  }

  // ── Telegraf store interface ──────────────────────────────────────────────

  async get(key) {
    if (!this._mongoReady()) return this._fallbackGet(key);
    try {
      const doc = await this.model.findById(key).select('dataJson expiresAt').lean();
      if (!doc) return this._fallbackGet(key);
      if (doc.expiresAt && new Date(doc.expiresAt).getTime() <= this._now()) {
        // TTL index reaps eventually; treat as gone now and clean up.
        await this.delete(key).catch(() => {});
        return undefined;
      }
      try {
        return JSON.parse(doc.dataJson);
      } catch {
        this._logger.error('[SessionStore] Corrupt session JSON dropped for key', key);
        await this.delete(key).catch(() => {});
        return undefined;
      }
    } catch (err) {
      this._logError('read', err);
      return this._fallbackGet(key);
    }
  }

  async set(key, value) {
    let dataJson;
    try {
      dataJson = JSON.stringify(value ?? {});
    } catch {
      // Circular / BigInt state cannot persist; keep it in memory only
      // rather than failing the update.
      this._fallbackSet(key, value);
      return;
    }
    if (Buffer.byteLength(dataJson, 'utf8') > this.maxSessionBytes) {
      this._logger.warn(
        `[SessionStore] Session for ${key} exceeds ${this.maxSessionBytes} bytes; keeping in memory only`,
      );
      this._fallbackSet(key, JSON.parse(dataJson));
      return;
    }
    if (!this._mongoReady()) {
      this._fallbackSet(key, JSON.parse(dataJson));
      return;
    }
    try {
      await this.model.updateOne(
        { _id: key },
        { $set: { dataJson, expiresAt: new Date(this._now() + this.ttlMs) } },
        { upsert: true },
      );
      this._fallback.delete(key);
    } catch (err) {
      this._logError('write', err);
      this._fallbackSet(key, JSON.parse(dataJson));
    }
  }

  async delete(key) {
    this._fallback.delete(key);
    if (!this._mongoReady()) return;
    try {
      await this.model.deleteOne({ _id: key });
    } catch (err) {
      this._logError('delete', err);
    }
  }
}

function createSessionStore(options) {
  return new MongoSessionStore(options);
}

module.exports = {
  MongoSessionStore,
  createSessionStore,
  DEFAULT_TTL_MS,
  DEFAULT_MAX_FALLBACK_ENTRIES,
  DEFAULT_MAX_SESSION_BYTES,
};
