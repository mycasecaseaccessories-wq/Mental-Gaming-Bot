/**
 * BackupService — encrypted database backup + verified restore.
 *
 * Format v2 (current):
 *   [magic "MGSB2\n" 6B][salt 16B][iv 12B][GCM tag 16B][ciphertext]
 *   plaintext = gzip(JSON { meta, data })
 *   key = scrypt(secret, salt, 32) — AES-256-GCM (AEAD: tampering or a
 *   wrong key fails decryption; there is no unauthenticated mode).
 *   meta.dataSha256 = SHA-256 of the canonical JSON of `data`, verified
 *   after decryption; meta also carries per-collection counts, format
 *   version, generatedAt and the coverage list.
 *
 * Key handling is FAIL-CLOSED: BACKUP_ENCRYPTION_KEY (preferred, dedicated)
 * or SESSION_SECRET must be set and >= 32 chars. There is deliberately NO
 * fallback to the MongoDB URI or any other config value — a backup
 * encrypted under a guessable/derivable key is worse than no backup
 * because it looks safe. If the key is missing/short, runBackup throws
 * and the failure is recorded; nothing is sent.
 *
 * Coverage: EVERY Mongoose model in src/models (see COLLECTIONS; a test
 * asserts this list matches the models directory so a new model cannot
 * silently fall out of backups). No collection is time-truncated: the old
 * 90-day window on Order/Transaction/AuditLog silently dropped financial
 * history, so backups are now full. If a dump of any collection fails,
 * the whole backup fails — a partial backup is never reported as success.
 *
 * Legacy v1 files ([16B IV][AES-256-CBC ciphertext], key =
 * sha256(SESSION_SECRET)) can still be decrypted by decryptBackup() for
 * disaster recovery of old backups, flagged `legacyUnauthenticated: true`
 * because CBC has no integrity protection. New backups are never v1.
 *
 * Restore: restoreBackup() below + scripts/restore-backup.js. See
 * docs/BACKUP_AND_RECOVERY.md. NEVER restore against production without
 * the explicit guards documented there.
 */

const crypto = require('crypto');
const zlib = require('zlib');
const { promisify } = require('util');
const gzip = promisify(zlib.gzip);
const gunzip = promisify(zlib.gunzip);
const { config } = require('../../config/settings');

const MAGIC = Buffer.from('MGSB2\n', 'utf8');
const FORMAT_VERSION = 2;
const MIN_SECRET_LENGTH = 32;
// Telegram bot sendDocument limit is 50 MB; fail honestly instead of
// truncating collections to fit.
const MAX_TELEGRAM_BYTES = 49 * 1024 * 1024;

// Every model in src/models — keep in sync (test enforces this).
const COLLECTIONS = [
  'AccountCredential',
  'AccountGiveaway',
  'AccountGiveawayClaim',
  'AccountProduct',
  'AccountSlot',
  'AddressBook',
  'Admin',
  'AnnouncementDelivery',
  'AnnouncementRun',
  'AnnouncementSchedule',
  'AuditLog',
  'Banner',
  'BotSession',
  'Catalog',
  'ChannelAutoPost',
  'CheckIn',
  'Currency',
  'CustomerFeedback',
  'FAQ',
  'FraudFlag',
  'GameCode',
  'GameConfig',
  'GameNews',
  'JoinReward',
  'JoinRewardClaim',
  'LiveFeedDelivery',
  'Notification',
  'Order',
  'OrderArchive',
  'OutlineFreeConfig',
  'OutlineKey',
  'OutlinePlan',
  'OutlineServer',
  'PaymentMethod',
  'PriceHistory',
  'PricingRule',
  'Product',
  'Promo',
  'ProviderLog',
  'RedeemCode',
  'RefCampaign',
  'RefCampaignEntry',
  'Referral',
  'Review',
  'RewardItem',
  'ScreenshotStore',
  'SupportTicket',
  'Supplier',
  'SupplierApiLog',
  'SupplierProduct',
  'SystemStatus',
  'Template',
  'Transaction',
  'User',
  'WebhookEvent',
];

// Retention policy for backup FILES (operator-enforced; delivery is via
// Telegram so the bot cannot delete old copies): keep daily backups for
// 30 days, one weekly for 12 weeks, one monthly for 12 months. See
// docs/BACKUP_AND_RECOVERY.md. This never truncates backup contents.
const RETENTION_POLICY = Object.freeze({
  dailyDays: 30,
  weeklyWeeks: 12,
  monthlyMonths: 12,
});

// ── In-memory metadata for /sysinfo ──────────────────────────────────────────
let lastBackupAt = null;
let lastBackupSize = null;
let lastBackupFile = null;

function getLastBackupInfo() {
  return { lastBackupAt, lastBackupSize, lastBackupFile };
}

// ── Key handling (fail-closed) ───────────────────────────────────────────────

function resolveSecret(explicit) {
  const secret = explicit || process.env.BACKUP_ENCRYPTION_KEY || process.env.SESSION_SECRET;
  if (!secret) {
    throw new Error(
      'Backup encryption key missing: set BACKUP_ENCRYPTION_KEY (preferred) or SESSION_SECRET. ' +
      'Refusing to fall back to the database URI or any other value.'
    );
  }
  if (String(secret).length < MIN_SECRET_LENGTH) {
    throw new Error(
      `Backup encryption key too short (${String(secret).length} chars, need >= ${MIN_SECRET_LENGTH}). ` +
      'Set a long random BACKUP_ENCRYPTION_KEY.'
    );
  }
  return String(secret);
}

function deriveKeyV2(secret, salt) {
  return crypto.scryptSync(secret, salt, 32, { N: 16384, r: 8, p: 1 });
}

// ── Value (de)serialisation ──────────────────────────────────────────────────
// lean() docs contain ObjectId/Date/Buffer/Decimal128. Plain JSON would
// lossy-convert them (Buffer -> {type:'Buffer',data:[...]} etc.), so tag
// them explicitly and revive real types on restore.

function serializeValue(v) {
  if (v === null || v === undefined) return v === undefined ? null : v;
  if (v instanceof Date) return { $date: v.toISOString() };
  if (Buffer.isBuffer(v)) return { $binary: v.toString('base64') };
  if (typeof v === 'object') {
    // BSON types without importing mongoose here (pure/testable):
    const t = v._bsontype;
    if (t === 'ObjectId' || t === 'ObjectID') return { $oid: v.toString() };
    if (t === 'Decimal128') return { $decimal: v.toString() };
    if (t === 'Long') return { $long: v.toString() };
    if (Array.isArray(v)) return v.map(serializeValue);
    const out = {};
    for (const [k, val] of Object.entries(v)) out[k] = serializeValue(val);
    return out;
  }
  return v;
}

function reviveValue(v) {
  if (v === null || typeof v !== 'object') return v;
  if (Array.isArray(v)) return v.map(reviveValue);
  const keys = Object.keys(v);
  if (keys.length === 1) {
    if (keys[0] === '$date') return new Date(v.$date);
    if (keys[0] === '$binary') return Buffer.from(v.$binary, 'base64');
    if (keys[0] === '$oid') {
      // Lazy require so pure crypto tests need no mongoose install path.
      const mongoose = require('mongoose');
      return new mongoose.Types.ObjectId(v.$oid);
    }
    if (keys[0] === '$decimal') {
      const mongoose = require('mongoose');
      return mongoose.Types.Decimal128.fromString(v.$decimal);
    }
    if (keys[0] === '$long') return BigInt(v.$long);
    // Legacy Buffer shape from v1 backups: {type:'Buffer',data:[...]} has
    // 2 keys, handled below.
  }
  if (keys.length === 2 && v.type === 'Buffer' && Array.isArray(v.data)) {
    return Buffer.from(v.data);
  }
  const out = {};
  for (const [k, val] of Object.entries(v)) out[k] = reviveValue(val);
  return out;
}

// ── Build / encrypt / decrypt ────────────────────────────────────────────────

function sha256Hex(buf) {
  return crypto.createHash('sha256').update(buf).digest('hex');
}

/**
 * Build the plaintext backup object from { ModelName: docs[] }.
 * Pure (no DB) so round-trip tests can use fixtures.
 */
function buildBackupObject(dataByCollection, { generatedAt = new Date() } = {}) {
  const data = {};
  const counts = {};
  let totalDocs = 0;
  for (const name of Object.keys(dataByCollection).sort()) {
    const docs = dataByCollection[name];
    if (!Array.isArray(docs)) throw new Error(`Backup data for ${name} is not an array`);
    data[name] = docs.map(serializeValue);
    counts[name] = docs.length;
    totalDocs += docs.length;
  }
  const dataSha256 = sha256Hex(Buffer.from(JSON.stringify(data), 'utf8'));
  return {
    meta: {
      store: 'Mental Gaming Store',
      formatVersion: FORMAT_VERSION,
      generatedAt: generatedAt.toISOString(),
      totalDocs,
      counts,
      collections: Object.keys(data),
      dataSha256,
      truncated: false,
      retentionPolicy: RETENTION_POLICY,
    },
    data,
  };
}

async function encryptBackup(backupObject, { secret } = {}) {
  const keySecret = resolveSecret(secret);
  const jsonBuf = Buffer.from(JSON.stringify(backupObject), 'utf8');
  const compressed = await gzip(jsonBuf);
  const salt = crypto.randomBytes(16);
  const iv = crypto.randomBytes(12);
  const key = deriveKeyV2(keySecret, salt);
  const cipher = crypto.createCipheriv('aes-256-gcm', key, iv);
  cipher.setAAD(MAGIC);
  const ciphertext = Buffer.concat([cipher.update(compressed), cipher.final()]);
  const tag = cipher.getAuthTag();
  const file = Buffer.concat([MAGIC, salt, iv, tag, ciphertext]);
  return {
    file,
    fileSha256: sha256Hex(file),
    rawBytes: jsonBuf.length,
    encryptedBytes: file.length,
  };
}

/**
 * Decrypt + integrity-verify a backup file. Throws on tampering, wrong
 * key, truncation, count/hash mismatch. Returns { meta, data,
 * legacyUnauthenticated } where data docs are still in serialised form
 * (restore revives them).
 */
async function decryptBackup(fileBuffer, { secret } = {}) {
  if (!Buffer.isBuffer(fileBuffer) || fileBuffer.length === 0) {
    throw new Error('Backup file is empty or not a Buffer');
  }
  const keySecret = resolveSecret(secret);
  let jsonBuf;
  let legacyUnauthenticated = false;

  if (fileBuffer.subarray(0, MAGIC.length).equals(MAGIC)) {
    const headerLen = MAGIC.length + 16 + 12 + 16;
    if (fileBuffer.length <= headerLen) throw new Error('Backup file truncated (header incomplete)');
    const salt = fileBuffer.subarray(MAGIC.length, MAGIC.length + 16);
    const iv = fileBuffer.subarray(MAGIC.length + 16, MAGIC.length + 28);
    const tag = fileBuffer.subarray(MAGIC.length + 28, headerLen);
    const ciphertext = fileBuffer.subarray(headerLen);
    const key = deriveKeyV2(keySecret, salt);
    const decipher = crypto.createDecipheriv('aes-256-gcm', key, iv);
    decipher.setAAD(MAGIC);
    decipher.setAuthTag(tag);
    let compressed;
    try {
      compressed = Buffer.concat([decipher.update(ciphertext), decipher.final()]);
    } catch {
      throw new Error('Backup decryption/integrity check failed (tampered file or wrong key)');
    }
    jsonBuf = await gunzip(compressed);
  } else {
    // Legacy v1: [16B IV][AES-256-CBC], key = sha256(secret). No MAC —
    // only for recovering old backups; result is flagged.
    legacyUnauthenticated = true;
    if (fileBuffer.length <= 16) throw new Error('Legacy backup file truncated');
    const key = crypto.createHash('sha256').update(keySecret).digest();
    const iv = fileBuffer.subarray(0, 16);
    const decipher = crypto.createDecipheriv('aes-256-cbc', key, iv);
    let compressed;
    try {
      compressed = Buffer.concat([decipher.update(fileBuffer.subarray(16)), decipher.final()]);
    } catch {
      throw new Error('Legacy backup decryption failed (wrong key or corrupt file)');
    }
    jsonBuf = await gunzip(compressed);
  }

  let parsed;
  try {
    parsed = JSON.parse(jsonBuf.toString('utf8'));
  } catch {
    throw new Error('Backup payload is not valid JSON (corrupt file)');
  }
  if (!parsed || typeof parsed !== 'object' || !parsed.meta || !parsed.data) {
    throw new Error('Backup payload missing meta/data');
  }
  verifyBackupObject(parsed);
  return { meta: parsed.meta, data: parsed.data, legacyUnauthenticated };
}

/** Verify counts + data hash inside a decrypted backup object. Throws. */
function verifyBackupObject(backupObject) {
  const { meta, data } = backupObject;
  let total = 0;
  for (const [name, entry] of Object.entries(data)) {
    // v2: data[name] is docs array. v1: {count, docs}.
    const docs = Array.isArray(entry) ? entry : entry && entry.docs;
    if (!Array.isArray(docs)) throw new Error(`Backup collection ${name} has no docs array`);
    const declared = meta.counts ? meta.counts[name] : entry && entry.count;
    if (declared !== undefined && declared !== docs.length) {
      throw new Error(`Backup count mismatch for ${name}: meta=${declared} actual=${docs.length}`);
    }
    total += docs.length;
  }
  if (meta.totalDocs !== undefined && meta.totalDocs !== total) {
    throw new Error(`Backup totalDocs mismatch: meta=${meta.totalDocs} actual=${total}`);
  }
  if (meta.dataSha256) {
    const actual = sha256Hex(Buffer.from(JSON.stringify(data), 'utf8'));
    if (actual !== meta.dataSha256) {
      throw new Error('Backup data SHA-256 mismatch (payload altered)');
    }
  }
  return { totalDocs: total, collections: Object.keys(data) };
}

/** Verify a file without restoring. Returns metadata summary. */
async function verifyBackup(fileBuffer, opts = {}) {
  const { meta, legacyUnauthenticated } = await decryptBackup(fileBuffer, opts);
  return {
    ok: true,
    formatVersion: meta.formatVersion || 1,
    generatedAt: meta.generatedAt || null,
    totalDocs: meta.totalDocs,
    collections: meta.collections || Object.keys(meta.counts || {}),
    counts: meta.counts || null,
    dataSha256: meta.dataSha256 || null,
    fileSha256: sha256Hex(fileBuffer),
    legacyUnauthenticated,
  };
}

// ── Collection dumper ────────────────────────────────────────────────────────

async function dumpCollection(modelName, loadModel) {
  const Model = loadModel ? loadModel(modelName) : require(`../models/${modelName}`);
  const docs = await Model.find({}).lean();
  if (!Array.isArray(docs)) throw new Error(`${modelName}: find() did not return an array`);
  return { model: modelName, count: docs.length, docs };
}

/**
 * Dump every collection. Any failure aborts the backup (throws with the
 * per-collection errors attached) — never a silent partial success.
 * `loadModel` is injectable for tests.
 */
async function dumpAllCollections({ collections = COLLECTIONS, loadModel } = {}) {
  const settled = await Promise.allSettled(collections.map((n) => dumpCollection(n, loadModel)));
  const failures = [];
  const dataByCollection = {};
  settled.forEach((r, i) => {
    if (r.status === 'fulfilled') dataByCollection[collections[i]] = r.value.docs;
    else failures.push({ collection: collections[i], error: r.reason && r.reason.message });
  });
  if (failures.length > 0) {
    const err = new Error(
      `Backup aborted: ${failures.length}/${collections.length} collection(s) failed to dump: ` +
      failures.map((f) => `${f.collection} (${f.error})`).join('; ')
    );
    err.failures = failures;
    throw err;
  }
  return dataByCollection;
}

// ── Restore ──────────────────────────────────────────────────────────────────

/**
 * Restore a decrypted backup through an injected writer.
 *
 * Safety guards (all required for a real write):
 *  - confirm must be exactly `RESTORE:<targetDbName>`
 *  - expectedDbName must equal targetDbName (operator states both, so a
 *    copy-pasted prod name cannot slip through one field alone)
 *  - NODE_ENV=production requires allowProduction === true explicitly
 *  - dryRun (default true) validates and reports, writes nothing
 * Validation of the WHOLE backup (known collections, counts, duplicate
 * _id within a collection) happens before any write. Write failures are
 * collected and thrown at the end with a partial report — never success.
 *
 * writer: { upsert(collection, docs), replace(collection, docs) }
 * mode: 'upsert' (default, by _id, keeps newer docs not in backup) or
 *       'replace' (delete all then insert — full DR into an empty DB).
 */
async function restoreBackup(fileBuffer, {
  secret,
  targetDbName,
  expectedDbName,
  confirm,
  dryRun = true,
  mode = 'upsert',
  allowProduction = false,
  allowUnknownCollections = false,
  knownCollections = COLLECTIONS,
  writer,
} = {}) {
  if (!targetDbName || typeof targetDbName !== 'string') {
    throw new Error('Restore refused: targetDbName is required');
  }
  if (expectedDbName !== targetDbName) {
    throw new Error(
      `Restore refused: expectedDbName (${expectedDbName}) does not match targetDbName (${targetDbName})`
    );
  }
  if (confirm !== `RESTORE:${targetDbName}`) {
    throw new Error(`Restore refused: confirm must be exactly "RESTORE:${targetDbName}"`);
  }
  if (!dryRun && process.env.NODE_ENV === 'production' && !allowProduction) {
    throw new Error('Restore refused: NODE_ENV=production and allowProduction not set');
  }
  if (!['upsert', 'replace'].includes(mode)) throw new Error(`Unknown restore mode: ${mode}`);
  if (!dryRun && (!writer || typeof writer[mode] !== 'function')) {
    throw new Error(`Restore refused: writer.${mode} is required for a real restore`);
  }

  const { meta, data, legacyUnauthenticated } = await decryptBackup(fileBuffer, { secret });

  // Normalise v1 {count,docs} entries to arrays.
  const normalized = {};
  for (const [name, entry] of Object.entries(data)) {
    normalized[name] = Array.isArray(entry) ? entry : entry.docs;
  }

  const unknown = Object.keys(normalized).filter((n) => !knownCollections.includes(n));
  if (unknown.length > 0 && !allowUnknownCollections) {
    throw new Error(`Restore refused: unknown collection(s) in backup: ${unknown.join(', ')}`);
  }
  const skippedUnknown = allowUnknownCollections ? unknown : [];

  // Validate everything before writing anything.
  const plan = [];
  for (const name of Object.keys(normalized).sort()) {
    if (skippedUnknown.includes(name)) continue;
    const docs = normalized[name];
    const seen = new Set();
    for (const doc of docs) {
      const id = doc && doc._id;
      const idKey = id && typeof id === 'object' ? (id.$oid || JSON.stringify(id)) : String(id);
      if (id === undefined || id === null) {
        throw new Error(`Restore validation failed: ${name} contains a doc without _id`);
      }
      if (seen.has(idKey)) {
        throw new Error(`Restore validation failed: duplicate _id ${idKey} in ${name}`);
      }
      seen.add(idKey);
    }
    plan.push({ collection: name, count: docs.length });
  }

  const report = {
    dryRun,
    mode,
    targetDbName,
    generatedAt: meta.generatedAt || null,
    legacyUnauthenticated,
    totalDocs: plan.reduce((s, p) => s + p.count, 0),
    collections: plan,
    skippedUnknown,
    written: [],
    failures: [],
  };
  if (dryRun) return report;

  for (const { collection } of plan) {
    const docs = normalized[collection].map(reviveValue);
    try {
      const n = await writer[mode](collection, docs);
      report.written.push({ collection, count: typeof n === 'number' ? n : docs.length });
    } catch (err) {
      report.failures.push({ collection, error: err.message });
    }
  }
  if (report.failures.length > 0) {
    const err = new Error(
      `Restore INCOMPLETE: ${report.failures.length} collection(s) failed: ` +
      report.failures.map((f) => `${f.collection} (${f.error})`).join('; ')
    );
    err.report = report;
    throw err;
  }
  return report;
}

// ── Main backup runner ───────────────────────────────────────────────────────

async function recordStatus(fields) {
  try {
    const SystemStatus = require('../models/SystemStatus');
    await SystemStatus.set(fields);
  } catch (err) {
    console.warn('[BackupService] status update failed:', err.message);
  }
}

async function runBackup(telegram, { loadModel, secret } = {}) {
  const startedAt = new Date();
  console.log('[BackupService] 🗄 Starting backup…');
  try {
    // Fail fast on a missing/short key before dumping anything.
    resolveSecret(secret);

    const dataByCollection = await dumpAllCollections({ loadModel });
    const backupObject = buildBackupObject(dataByCollection, { generatedAt: startedAt });
    const { file: encrypted, fileSha256, rawBytes } = await encryptBackup(backupObject, { secret });

    if (encrypted.length > MAX_TELEGRAM_BYTES) {
      throw new Error(
        `Backup is ${(encrypted.length / 1024 / 1024).toFixed(1)} MB, over Telegram's 50 MB ` +
        'sendDocument limit. Not truncating collections to fit — move backup delivery ' +
        'to object storage (see docs/BACKUP_AND_RECOVERY.md).'
      );
    }

    const now = new Date();
    const datePart = now.toISOString().replace(/[:T]/g, '-').slice(0, 19).replace(/:/g, '');
    const filename = `MGS_Backup_${datePart}.json.gz.enc`;
    const sizeMB = (encrypted.length / 1024 / 1024).toFixed(2);
    const origMB = (rawBytes / 1024 / 1024).toFixed(2);
    const duration = ((Date.now() - startedAt.getTime()) / 1000).toFixed(1);
    const { totalDocs } = backupObject.meta;

    const SystemStatus = require('../models/SystemStatus');
    const status = await SystemStatus.get();
    await recordStatus({
      backupLastStatus: 'running',
      backupLastError: null,
      backupLastFile: filename,
      backupLastSize: `${sizeMB} MB`,
    });

    const targetId = status.backupChannelId || config.bot.adminId;
    const caption =
      `🗄 *Database Backup Complete*\n\n` +
      `📅 ${now.toLocaleString('en-GB', { timeZone: 'Asia/Rangoon' })} MMT\n` +
      `📦 Records: *${totalDocs.toLocaleString()}* across ${COLLECTIONS.length} collections (full, no truncation)\n` +
      `📄 Raw JSON: *${origMB} MB*\n` +
      `📦 Encrypted: *${sizeMB} MB* (gzip + AES-256-GCM)\n` +
      `🔎 SHA-256: \`${fileSha256}\`\n` +
      `⏱ Duration: ${duration}s\n\n` +
      `🔐 _AES-256-GCM (authenticated). Restore: docs/BACKUP_AND_RECOVERY.md_`;

    try {
      await telegram.sendDocument(
        targetId,
        { source: encrypted, filename },
        { caption, parse_mode: 'Markdown' }
      );
    } catch (sendErr) {
      // Fallback to owner DM; success only if the fallback actually lands.
      if (String(targetId) === String(config.bot.adminId)) throw sendErr;
      await telegram.sendDocument(
        config.bot.adminId,
        { source: encrypted, filename },
        { caption: caption + '\n\n⚠️ _Backup channel unavailable — sent to owner._', parse_mode: 'Markdown' }
      );
    }

    lastBackupAt = now;
    lastBackupSize = `${sizeMB} MB`;
    lastBackupFile = filename;
    await recordStatus({
      backupLastAt: now,
      backupLastSize: `${sizeMB} MB`,
      backupLastFile: filename,
      backupLastStatus: 'success',
      backupLastError: null,
    });
    console.log(`[BackupService] ✅ Backup sent (${sizeMB} MB, ${totalDocs} docs, ${duration}s)`);
    return { filename, sizeMB, totalDocs, duration, fileSha256, collections: COLLECTIONS.length };
  } catch (err) {
    await recordStatus({
      backupLastStatus: 'failed',
      backupLastError: String(err.message).slice(0, 500),
    });
    console.error('[BackupService] ❌ Backup failed:', err.message);
    throw err;
  }
}

module.exports = {
  runBackup,
  getLastBackupInfo,
  // Exported for restore tooling + tests:
  COLLECTIONS,
  RETENTION_POLICY,
  FORMAT_VERSION,
  resolveSecret,
  buildBackupObject,
  encryptBackup,
  decryptBackup,
  verifyBackup,
  verifyBackupObject,
  dumpAllCollections,
  restoreBackup,
  serializeValue,
  reviveValue,
};
