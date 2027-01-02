/**
 * Backup / restore hardening tests (no live MongoDB, no network).
 * Restore writes go to an in-memory fake writer; a real-Mongo restore
 * round-trip is NOT verified here — see docs/BACKUP_AND_RECOVERY.md.
 */
const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('fs');
const path = require('path');
const crypto = require('crypto');
const zlib = require('zlib');

const Backup = require('../src/services/BackupService');
const { classifyTopology } = require('../src/utils/mongoTopology');

const SECRET = 'test-backup-secret-at-least-32-characters-long';

function fixtureData() {
  return {
    User: [
      { _id: { _bsontype: 'ObjectId', toString: () => '507f1f77bcf86cd799439011' }, telegramId: 111, balanceKS: 5000, createdAt: new Date('2026-01-01T00:00:00Z') },
      { _id: { _bsontype: 'ObjectId', toString: () => '507f1f77bcf86cd799439012' }, telegramId: 222, balanceKS: 0, createdAt: new Date('2026-01-02T00:00:00Z') },
    ],
    GameCode: [{ _id: { _bsontype: 'ObjectId', toString: () => '507f1f77bcf86cd799439013' }, code: 'XXXX-YYYY', isUsed: false }],
    ScreenshotStore: [{ _id: { _bsontype: 'ObjectId', toString: () => '507f1f77bcf86cd799439014' }, txId: 'TX1', data: Buffer.from([1, 2, 3, 250]) }],
    OutlinePlan: [],
  };
}

async function makeBackupFile(data = fixtureData()) {
  const obj = Backup.buildBackupObject(data);
  const { file, fileSha256 } = await Backup.encryptBackup(obj, { secret: SECRET });
  return { obj, file, fileSha256 };
}

test('coverage: COLLECTIONS matches every model file on disk', () => {
  const modelsDir = path.join(__dirname, '..', 'src', 'models');
  const onDisk = fs.readdirSync(modelsDir).filter((f) => f.endsWith('.js')).map((f) => f.slice(0, -3)).sort();
  assert.deepEqual([...Backup.COLLECTIONS].sort(), onDisk);
  // Previously-missing collections called out by the audit:
  for (const name of ['GameConfig', 'GameCode', 'OutlinePlan', 'OutlineFreeConfig', 'AccountGiveaway', 'WebhookEvent', 'ScreenshotStore', 'OrderArchive']) {
    assert.ok(Backup.COLLECTIONS.includes(name), `${name} must be backed up`);
  }
});

test('round-trip: build -> encrypt (GCM) -> decrypt -> verify', async () => {
  const { file, fileSha256 } = await makeBackupFile();
  assert.equal(file.subarray(0, 6).toString(), 'MGSB2\n');
  const summary = await Backup.verifyBackup(file, { secret: SECRET });
  assert.equal(summary.ok, true);
  assert.equal(summary.formatVersion, 2);
  assert.equal(summary.totalDocs, 4);
  assert.equal(summary.fileSha256, fileSha256);
  assert.equal(summary.legacyUnauthenticated, false);
  assert.deepEqual(summary.counts, { GameCode: 1, OutlinePlan: 0, ScreenshotStore: 1, User: 2 });

  const { meta, data } = await Backup.decryptBackup(file, { secret: SECRET });
  assert.equal(meta.truncated, false);
  assert.equal(data.User[0].telegramId, 111);
  assert.deepEqual(data.User[0]._id, { $oid: '507f1f77bcf86cd799439011' });
  assert.deepEqual(data.User[0].createdAt, { $date: '2026-01-01T00:00:00.000Z' });
  assert.deepEqual(data.ScreenshotStore[0].data, { $binary: Buffer.from([1, 2, 3, 250]).toString('base64') });
});

test('tamper detection: flipped ciphertext byte fails GCM', async () => {
  const { file } = await makeBackupFile();
  const tampered = Buffer.from(file);
  tampered[tampered.length - 1] ^= 0xff;
  await assert.rejects(() => Backup.decryptBackup(tampered, { secret: SECRET }), /integrity check failed/);
});

test('tamper detection: flipped header/tag byte fails', async () => {
  const { file } = await makeBackupFile();
  const tampered = Buffer.from(file);
  tampered[10] ^= 0xff; // inside salt
  await assert.rejects(() => Backup.decryptBackup(tampered, { secret: SECRET }), /integrity check failed/);
});

test('wrong key fails; truncated file fails', async () => {
  const { file } = await makeBackupFile();
  await assert.rejects(
    () => Backup.decryptBackup(file, { secret: 'another-secret-that-is-also-32-chars-long!!' }),
    /integrity check failed/
  );
  await assert.rejects(() => Backup.decryptBackup(file.subarray(0, 20), { secret: SECRET }), /truncated|integrity/);
  await assert.rejects(() => Backup.decryptBackup(Buffer.alloc(0), { secret: SECRET }), /empty/);
});

test('fail-closed key: missing/short secret throws, no DB-URI fallback', async () => {
  const savedBackup = process.env.BACKUP_ENCRYPTION_KEY;
  const savedSession = process.env.SESSION_SECRET;
  const savedUri = process.env.MONGODB_URI;
  delete process.env.BACKUP_ENCRYPTION_KEY;
  delete process.env.SESSION_SECRET;
  process.env.MONGODB_URI = 'mongodb://user:pass@host:27017/db'; // must NOT be used as key
  try {
    assert.throws(() => Backup.resolveSecret(), /Refusing to fall back/);
    process.env.SESSION_SECRET = 'short';
    assert.throws(() => Backup.resolveSecret(), /too short/);
    await assert.rejects(() => Backup.encryptBackup(Backup.buildBackupObject({}), {}), /too short/);
  } finally {
    if (savedBackup === undefined) delete process.env.BACKUP_ENCRYPTION_KEY; else process.env.BACKUP_ENCRYPTION_KEY = savedBackup;
    if (savedSession === undefined) delete process.env.SESSION_SECRET; else process.env.SESSION_SECRET = savedSession;
    if (savedUri === undefined) delete process.env.MONGODB_URI; else process.env.MONGODB_URI = savedUri;
  }
});

test('count/hash mismatch inside payload is rejected', async () => {
  const obj = Backup.buildBackupObject(fixtureData());
  obj.meta.counts.User = 99;
  const { file } = await Backup.encryptBackup(obj, { secret: SECRET });
  await assert.rejects(() => Backup.decryptBackup(file, { secret: SECRET }), /count mismatch/);

  const obj2 = Backup.buildBackupObject(fixtureData());
  obj2.data.User[0].balanceKS = 999999; // altered after hashing
  const { file: file2 } = await Backup.encryptBackup(obj2, { secret: SECRET });
  await assert.rejects(() => Backup.decryptBackup(file2, { secret: SECRET }), /SHA-256 mismatch/);
});

test('dump failure aborts whole backup (error honesty)', async () => {
  const loadModel = (name) => ({
    find: () => ({
      lean: async () => {
        if (name === 'Transaction') throw new Error('connection lost');
        return [];
      },
    }),
  });
  await assert.rejects(
    () => Backup.dumpAllCollections({ collections: ['User', 'Transaction', 'Order'], loadModel }),
    (err) => {
      assert.match(err.message, /Backup aborted: 1\/3/);
      assert.deepEqual(err.failures, [{ collection: 'Transaction', error: 'connection lost' }]);
      return true;
    }
  );
});

test('restore dry-run validates and writes nothing', async () => {
  const { file } = await makeBackupFile();
  let writes = 0;
  const writer = { upsert: async () => { writes++; }, replace: async () => { writes++; } };
  const report = await Backup.restoreBackup(file, {
    secret: SECRET, targetDbName: 'restore_test', expectedDbName: 'restore_test',
    confirm: 'RESTORE:restore_test', dryRun: true, writer,
  });
  assert.equal(writes, 0);
  assert.equal(report.totalDocs, 4);
  assert.equal(report.dryRun, true);
});

test('restore guards: confirm / expected-db / production', async () => {
  const { file } = await makeBackupFile();
  const base = { secret: SECRET, targetDbName: 'restore_test', expectedDbName: 'restore_test', confirm: 'RESTORE:restore_test' };
  await assert.rejects(() => Backup.restoreBackup(file, { ...base, confirm: 'yes' }), /confirm must be exactly/);
  await assert.rejects(() => Backup.restoreBackup(file, { ...base, expectedDbName: 'prod' }), /does not match/);
  await assert.rejects(() => Backup.restoreBackup(file, { ...base, targetDbName: '' }), /targetDbName is required/);

  const savedEnv = process.env.NODE_ENV;
  process.env.NODE_ENV = 'production';
  try {
    await assert.rejects(
      () => Backup.restoreBackup(file, { ...base, dryRun: false, writer: { upsert: async () => 0 } }),
      /allowProduction/
    );
  } finally {
    if (savedEnv === undefined) delete process.env.NODE_ENV; else process.env.NODE_ENV = savedEnv;
  }
});

test('restore round-trip into in-memory writer revives types', async () => {
  const { file } = await makeBackupFile();
  const store = {};
  const writer = {
    upsert: async (collection, docs) => { store[collection] = docs; return docs.length; },
  };
  const report = await Backup.restoreBackup(file, {
    secret: SECRET, targetDbName: 'restore_test', expectedDbName: 'restore_test',
    confirm: 'RESTORE:restore_test', dryRun: false, mode: 'upsert', writer,
  });
  assert.equal(report.failures.length, 0);
  assert.equal(store.User.length, 2);
  assert.equal(store.User[0]._id.toString(), '507f1f77bcf86cd799439011'); // ObjectId revived
  assert.ok(store.User[0].createdAt instanceof Date);
  assert.ok(Buffer.isBuffer(store.ScreenshotStore[0].data));
  assert.deepEqual([...store.ScreenshotStore[0].data], [1, 2, 3, 250]);
  assert.equal(store.GameCode[0].code, 'XXXX-YYYY');
});

test('restore validation: duplicate _id / unknown collection refused before writes', async () => {
  const dup = fixtureData();
  dup.User.push({ ...dup.User[0] });
  const { file } = await makeBackupFile(dup);
  let writes = 0;
  await assert.rejects(
    () => Backup.restoreBackup(file, {
      secret: SECRET, targetDbName: 'restore_test', expectedDbName: 'restore_test',
      confirm: 'RESTORE:restore_test', dryRun: false,
      writer: { upsert: async () => { writes++; } },
    }),
    /duplicate _id/
  );
  assert.equal(writes, 0);

  const { file: file2 } = await makeBackupFile({ NotAModel: [{ _id: { $oid: '507f1f77bcf86cd799439099' } }] });
  await assert.rejects(
    () => Backup.restoreBackup(file2, {
      secret: SECRET, targetDbName: 'restore_test', expectedDbName: 'restore_test',
      confirm: 'RESTORE:restore_test', dryRun: true,
    }),
    /unknown collection/
  );
});

test('restore write failure is reported as failure, not success', async () => {
  const { file } = await makeBackupFile();
  const writer = {
    upsert: async (collection, docs) => {
      if (collection === 'GameCode') throw new Error('E11000 duplicate code');
      return docs.length;
    },
  };
  await assert.rejects(
    () => Backup.restoreBackup(file, {
      secret: SECRET, targetDbName: 'restore_test', expectedDbName: 'restore_test',
      confirm: 'RESTORE:restore_test', dryRun: false, writer,
    }),
    (err) => {
      assert.match(err.message, /Restore INCOMPLETE/);
      assert.equal(err.report.failures[0].collection, 'GameCode');
      assert.ok(err.report.written.length > 0);
      return true;
    }
  );
});

test('legacy v1 CBC backup still decrypts, flagged unauthenticated', async () => {
  const legacy = {
    meta: { store: 'Mental Gaming Store', generatedAt: '2026-01-01T00:00:00Z', totalDocs: 1, collections: ['User'] },
    data: { User: { count: 1, docs: [{ _id: '507f1f77bcf86cd799439011', telegramId: 111 }] } },
  };
  const gz = zlib.gzipSync(Buffer.from(JSON.stringify(legacy), 'utf8'));
  const key = crypto.createHash('sha256').update(SECRET).digest();
  const iv = crypto.randomBytes(16);
  const cipher = crypto.createCipheriv('aes-256-cbc', key, iv);
  const file = Buffer.concat([iv, cipher.update(gz), cipher.final()]);

  const summary = await Backup.verifyBackup(file, { secret: SECRET });
  assert.equal(summary.legacyUnauthenticated, true);
  assert.equal(summary.formatVersion, 1);
  assert.equal(summary.totalDocs, 1);

  const store = {};
  const report = await Backup.restoreBackup(file, {
    secret: SECRET, targetDbName: 'restore_test', expectedDbName: 'restore_test',
    confirm: 'RESTORE:restore_test', dryRun: false,
    writer: { upsert: async (c, docs) => { store[c] = docs; return docs.length; } },
  });
  assert.equal(report.legacyUnauthenticated, true);
  assert.equal(store.User[0].telegramId, 111);
});

test('mongo topology classification', () => {
  assert.deepEqual(classifyTopology({ setName: 'rs0', isWritablePrimary: true }),
    { topology: 'replicaSet', transactionsSupported: true, setName: 'rs0' });
  assert.deepEqual(classifyTopology({ msg: 'isdbgrid' }),
    { topology: 'sharded', transactionsSupported: true, setName: null });
  assert.equal(classifyTopology({ isWritablePrimary: true }).transactionsSupported, false);
  assert.equal(classifyTopology(null).topology, 'unknown');
});
