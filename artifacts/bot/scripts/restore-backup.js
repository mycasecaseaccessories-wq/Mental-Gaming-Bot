#!/usr/bin/env node
/**
 * Restore / verify a Mental Gaming Store backup file.
 *
 * SAFETY: dry-run by default (validates + reports, writes nothing).
 * A real restore requires ALL of:
 *   --execute
 *   --target-db <name>          database the URI actually points at
 *   --expected-db <name>        same name, typed again independently
 *   --confirm RESTORE:<name>    exact confirmation string
 *   RESTORE_MONGODB_URI env     separate from MONGODB_URI on purpose, so
 *                               the production URI is never picked up
 *                               implicitly. The connected DB name is
 *                               checked against --target-db before writing.
 *   --allow-production          additionally required if NODE_ENV=production
 *
 * Usage:
 *   BACKUP_ENCRYPTION_KEY=... node scripts/restore-backup.js --file backup.enc
 *   BACKUP_ENCRYPTION_KEY=... RESTORE_MONGODB_URI=mongodb://.../restore_test \
 *     node scripts/restore-backup.js --file backup.enc --execute \
 *     --target-db restore_test --expected-db restore_test \
 *     --confirm RESTORE:restore_test [--mode upsert|replace]
 *
 * NEVER point this at production to "test" it. Restore into a scratch
 * database first, verify counts, then follow docs/BACKUP_AND_RECOVERY.md.
 */
require('dotenv').config();
const fs = require('fs');
const path = require('path');

function parseArgs(argv) {
  const args = {};
  for (let i = 2; i < argv.length; i++) {
    const a = argv[i];
    if (a === '--execute') args.execute = true;
    else if (a === '--allow-production') args.allowProduction = true;
    else if (a.startsWith('--')) args[a.slice(2).replace(/-([a-z])/g, (_, c) => c.toUpperCase())] = argv[++i];
    else throw new Error(`Unexpected argument: ${a}`);
  }
  return args;
}

async function main() {
  const args = parseArgs(process.argv);
  if (!args.file) {
    console.error('Usage: restore-backup.js --file <backup.enc> [--execute --target-db X --expected-db X --confirm RESTORE:X]');
    process.exit(2);
  }
  const { verifyBackup, restoreBackup, COLLECTIONS } = require('../src/services/BackupService');
  const fileBuffer = fs.readFileSync(path.resolve(args.file));

  const summary = await verifyBackup(fileBuffer);
  console.log('Backup verified:', JSON.stringify(summary, null, 2));
  if (summary.legacyUnauthenticated) {
    console.warn('⚠ Legacy v1 backup: AES-CBC, NO integrity protection. Contents cannot be authenticated.');
  }

  if (!args.execute) {
    // Dry-run still exercises full restore validation (guards need names;
    // use placeholders only for validation, nothing is written).
    const report = await restoreBackup(fileBuffer, {
      targetDbName: args.targetDb || 'dry-run',
      expectedDbName: args.expectedDb || args.targetDb || 'dry-run',
      confirm: args.confirm || `RESTORE:${args.targetDb || 'dry-run'}`,
      dryRun: true,
      mode: args.mode || 'upsert',
    });
    console.log('DRY-RUN restore plan (nothing written):', JSON.stringify(report, null, 2));
    console.log('Re-run with --execute + guards to write. See docs/BACKUP_AND_RECOVERY.md.');
    return;
  }

  const uri = process.env.RESTORE_MONGODB_URI;
  if (!uri) {
    console.error('Refusing: RESTORE_MONGODB_URI is not set (MONGODB_URI is deliberately not used).');
    process.exit(2);
  }
  const mongoose = require('mongoose');
  await mongoose.connect(uri, { serverSelectionTimeoutMS: 8000 });
  try {
    const actualDb = mongoose.connection.name;
    if (actualDb !== args.targetDb) {
      console.error(`Refusing: connected database is "${actualDb}", not --target-db "${args.targetDb}".`);
      process.exit(2);
    }
    // Load every model so writes go through the real schemas/collections.
    const models = {};
    for (const name of COLLECTIONS) models[name] = require(`../src/models/${name}`);

    const writer = {
      async upsert(collection, docs) {
        if (docs.length === 0) return 0;
        const ops = docs.map((doc) => ({
          replaceOne: { filter: { _id: doc._id }, replacement: doc, upsert: true },
        }));
        const res = await models[collection].bulkWrite(ops, { ordered: false });
        return (res.upsertedCount || 0) + (res.modifiedCount || 0) + (res.matchedCount || 0);
      },
      async replace(collection, docs) {
        await models[collection].deleteMany({});
        if (docs.length === 0) return 0;
        const inserted = await models[collection].insertMany(docs, { ordered: false });
        return inserted.length;
      },
    };

    const report = await restoreBackup(fileBuffer, {
      targetDbName: args.targetDb,
      expectedDbName: args.expectedDb,
      confirm: args.confirm,
      dryRun: false,
      mode: args.mode || 'upsert',
      allowProduction: Boolean(args.allowProduction),
      writer,
    });
    console.log('Restore complete:', JSON.stringify(report, null, 2));
  } finally {
    await mongoose.disconnect().catch(() => {});
  }
}

main().catch((err) => {
  console.error('Restore FAILED:', err.message);
  if (err.report) console.error(JSON.stringify(err.report, null, 2));
  process.exit(1);
});
