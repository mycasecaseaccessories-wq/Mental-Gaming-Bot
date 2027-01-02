# Backup & Disaster Recovery

## What is backed up

Daily at 06:00 MMT (CronService) and on demand via `/runbackup`, the bot
dumps **every Mongoose model in `artifacts/bot/src/models`** (50 collections
at time of writing, incl. `GameConfig`, `GameCode`, `OutlinePlan`,
`OutlineFreeConfig`, `AccountGiveaway`, `WebhookEvent`, `ScreenshotStore`,
`OrderArchive`, `Giveaway`-family claims, etc.) to one encrypted file sent
to the backup Telegram channel (or owner DM).

- **Full, never truncated.** The old 90-day window on
  `Order`/`Transaction`/`AuditLog` silently dropped financial history and
  has been removed. If the encrypted file exceeds Telegram's 50 MB
  `sendDocument` limit, the backup **fails loudly** instead of truncating —
  at that point move delivery to object storage (S3/R2) before backups
  stop entirely. Watch the size in the backup caption.
- **All-or-nothing.** If any collection fails to dump, no file is sent and
  `SystemStatus.backupLastStatus = 'failed'` with the error. A partial
  backup is never reported as success.
- A regression test asserts the backup collection list matches the models
  directory, so adding a model without adding it to backups fails CI/tests.

## Encryption & integrity (format v2)

```
[magic "MGSB2\n"][salt 16B][iv 12B][GCM tag 16B][ciphertext]
plaintext = gzip(JSON { meta, data })
key = scrypt(secret, salt, 32), AES-256-GCM (AEAD)
```

- Tampering, truncation or a wrong key **fails decryption** (GCM tag).
- `meta` carries format version, `generatedAt`, per-collection counts,
  total docs, coverage list, and `dataSha256` (SHA-256 of the data JSON),
  all verified after decryption. The caption also carries the SHA-256 of
  the encrypted file so the received file can be checked before decrypting.
- ObjectId/Date/Buffer/Decimal128 values are type-tagged (`$oid`, `$date`,
  `$binary`, `$decimal`) and revived to real types on restore.

### Key handling — fail-closed

Set **`BACKUP_ENCRYPTION_KEY`** (preferred, dedicated, long random,
≥ 32 chars). `SESSION_SECRET` (≥ 32 chars) is accepted as a fallback for
continuity. There is **no fallback to the MongoDB URI** or any other value;
missing/short key ⇒ backup fails and is recorded as failed.

⚠️ **Before deploying:** confirm the production `SESSION_SECRET` is ≥ 32
chars, or set `BACKUP_ENCRYPTION_KEY`. Otherwise daily backups will start
failing (honestly, in `/checkhealth`) until fixed. Keep a copy of the key
**outside** the VPS and outside Telegram — a backup whose key is lost is
unrecoverable, and a key stored next to the backup defeats encryption.
Rotating the key: old files stay decryptable only with the old key, so
retain retired keys until their backups age out of retention.

### Legacy v1 files

Pre-v2 files (`[16B IV][AES-256-CBC]`, key = `sha256(SESSION_SECRET)`,
only 23 collections, 90-day truncation) can still be decrypted/restored by
the tooling, flagged `legacyUnauthenticated: true` — CBC has no integrity
protection, so treat their contents as unverified and prefer the newest
v2 backup.

## Retention policy (operator-enforced)

Delivery is via Telegram, so the bot cannot delete old copies. Keep:

| Tier    | Keep                |
|---------|---------------------|
| Daily   | 30 days             |
| Weekly  | 12 weeks (1/week)   |
| Monthly | 12 months (1/month) |

Also keep at least one copy **outside Telegram** (downloaded to the
operator's machine / object storage): Telegram channel loss = backup loss.
This policy governs backup *files* only; it never truncates contents.

## Verify a backup (no writes)

```bash
cd artifacts/bot
BACKUP_ENCRYPTION_KEY=... node scripts/restore-backup.js --file MGS_Backup_....enc
```

Prints metadata, counts, hashes and a dry-run restore plan. Do this
**monthly** on the latest backup, and after any key rotation.

## Restore procedure

**Never restore against production to test.** Always restore into a
scratch database first, verify, then decide.

1. Provision a scratch DB (e.g. `restore_test` on Atlas/local replica set).
2. Dry-run (above) — check `generatedAt`, counts, no legacy flag.
3. Real restore into scratch:

   ```bash
   cd artifacts/bot
   BACKUP_ENCRYPTION_KEY=... \
   RESTORE_MONGODB_URI='mongodb://.../restore_test' \
   node scripts/restore-backup.js --file MGS_Backup_....enc --execute \
     --target-db restore_test --expected-db restore_test \
     --confirm RESTORE:restore_test --mode replace
   ```

   Guards: `--execute` required; connected DB name must equal
   `--target-db`; `--expected-db` must match; `--confirm` must be exactly
   `RESTORE:<db>`; `RESTORE_MONGODB_URI` is separate from `MONGODB_URI` so
   production is never picked up implicitly; `NODE_ENV=production`
   additionally requires `--allow-production`. Whole-backup validation
   (known collections, counts, duplicate `_id`) runs **before any write**;
   write failures throw with a partial report, never a false success.
4. Verify the scratch DB: collection counts vs `meta.counts`, spot-check
   `User` balances, `Transaction` totals, `GameCode` unused count,
   `OutlineKey` count. Check unique indexes build (see
   `docs/MONGODB_TRANSACTIONS.md` duplicate pre-checks).
5. Production restore (only in a real disaster, bot + API stopped):
   take a fresh backup of the current (broken) state first if possible,
   then repeat step 3 against production with `--allow-production`,
   `--mode replace` for a clean rebuild or `--mode upsert` (default;
   by `_id`, keeps newer docs not in the backup) for a partial repair.
   Restart services, run `/checkhealth`, verify balances/orders manually
   before reopening sales.

## What is NOT covered

- Telegram file_ids / channel media (screenshots in `ScreenshotStore` *are*
  included as bytes; other Telegram-hosted media is not).
- VPS files, `.env`/secrets, Outline server state (keys are in
  `OutlineKey`; the Outline servers themselves must be re-provisioned and
  keys re-issued if a server is lost).
- Point-in-time recovery: backups are daily snapshots; up to ~24 h of
  data can be lost. For PITR, enable Atlas continuous backup / oplog
  archiving — recommended before real money volume grows.
