# MongoDB Transactions & Unique-Index Prerequisites

## Where transactions are used

Multi-document transactions are load-bearing for money/stock correctness.
Do **not** replace them with sequential non-atomic writes.

| Location | What must commit atomically |
|---|---|
| `artifacts/bot/src/services/OrderService.js` (checkout) | balance debit + order + stock/promo consumption |
| `artifacts/bot/src/services/OrderService.js` (`expirePendingOrders`) | reservation cancel + stock release + refund credit |
| `artifacts/bot/src/commands/joinReward.js` | claim counter + claim record + coin credit |
| `artifacts/api-server/src/routes/store.ts` (mini-app checkout, `session.withTransaction`) | promo consume + order + wallet debit/credit |

Wallet credits inside these flows pass the session through
(`WalletService` `creditKS`/`creditCoin` with deterministic `txId`
idempotency keys).

## Prerequisite: replica set (or sharded cluster)

MongoDB multi-document transactions **do not work on a standalone mongod**
— `startTransaction`/`commitTransaction` fail at runtime, i.e. checkout
breaks only when a customer tries to buy.

- **Atlas**: every cluster (incl. M0 free) is a replica set. ✔ Nothing to do.
- **Self-hosted single VPS mongod**: must run as a single-node replica set:
  start with `--replSet rs0`, then once: `rs.initiate()`, and include
  `?replicaSet=rs0` in `MONGODB_URI`. A single-node replica set supports
  transactions (no HA, but correct semantics).
- Both services now check topology at startup (`hello` command):
  bot `src/utils/mongoTopology.js`, API `src/lib/mongodb.ts`. Standalone ⇒
  loud warning in logs; set **`REQUIRE_REPLICA_SET=true`** in production
  to refuse startup instead (recommended once the replica set is confirmed,
  so a future misconfiguration cannot silently break checkout).

## Safe validation procedure (no production writes)

1. Check topology read-only:
   ```js
   // mongosh, read-only
   db.hello()            // expect setName: "rs0" (or msg: "isdbgrid")
   rs.status()           // replica set only; expect a PRIMARY
   ```
2. Confirm app logs at startup: `[DB] MongoDB topology: replicaSet (...) —
   transactions supported` (bot) and no standalone warning (API).
3. Exercise transactions only against a **scratch database** on the same
   replica set (e.g. restore a backup there per
   `docs/BACKUP_AND_RECOVERY.md`, point a local bot/API instance at it,
   place a test order + join-reward claim, verify balance/order/claim all
   committed, then force a failure mid-checkout and verify nothing
   committed). Never rehearse aborts against production data.
4. Only then set `REQUIRE_REPLICA_SET=true` in production env and restart.

## Unique-index duplicate pre-checks

Creating a unique index on existing data **fails while duplicates exist**
(and some flows, e.g. `GameCode.insertMany`, reject duplicates). Before
deploying index changes — or after restoring an old backup — run these
read-only aggregations and resolve duplicates (merge/delete the stale row;
never blindly delete financial records):

```js
// GameCode.code — same credential must never be stocked/sold twice
db.gamecodes.aggregate([
  { $group: { _id: "$code", n: { $sum: 1 }, ids: { $push: "$_id" } } },
  { $match: { n: { $gt: 1 } } },
])

// Transaction.txId — idempotency key (sparse unique; ignore missing/null)
db.transactions.aggregate([
  { $match: { txId: { $type: "string" } } },
  { $group: { _id: "$txId", n: { $sum: 1 }, ids: { $push: "$_id" } } },
  { $match: { n: { $gt: 1 } } },
])

// Order idempotency — unique { userId, idempotencyKey } where string
db.orders.aggregate([
  { $match: { idempotencyKey: { $type: "string" } } },
  { $group: { _id: { userId: "$userId", k: "$idempotencyKey" }, n: { $sum: 1 } } },
  { $match: { n: { $gt: 1 } } },
])

// WebhookEvent provider idempotency — unique { source, eventType, externalRef }
db.webhookevents.aggregate([
  { $match: { externalRef: { $type: "string" } } },
  { $group: { _id: { s: "$source", t: "$eventType", r: "$externalRef" }, n: { $sum: 1 } } },
  { $match: { n: { $gt: 1 } } },
])

// ScreenshotStore.txId — one stored screenshot per transaction
db.screenshotstores.aggregate([
  { $group: { _id: "$txId", n: { $sum: 1 } } },
  { $match: { n: { $gt: 1 } } },
])

// Screenshot hashes on Transaction are NON-unique indexes (duplicate
// detection is application-level); duplicates here are a fraud-review
// signal, not an index blocker:
db.transactions.aggregate([
  { $match: { screenshotContentHash: { $type: "string" } } },
  { $group: { _id: "$screenshotContentHash", n: { $sum: 1 } } },
  { $match: { n: { $gt: 1 } } },
])

// Other unique indexes to pre-check the same way before first deploy on
// existing data: users.telegramId, users.referralCode (partial),
// admins.telegramId, promos.code, redeemcodes.code, catalogs.name,
// currencies.currencyCode, faqs.faqId, referrals.refereeId,
// supporttickets.ticketId, reviews.orderId, outlinekeys {serverId,keyId},
// accountgiveawayclaims {giveawayId,telegramId},
// joinrewardclaims {rewardId,telegramId}, checkins {userId,date},
// refcampaignentries {campaignId,telegramId},
// announcementdeliveries {chatId,messageId}, gamenews {chatId,messageId},
// livefeeddeliveries {eventKey,channelId},
// transactions uniq_pending_topup_per_user (partial: one Pending Topup/user).
```

Collection names above are Mongoose defaults (lowercase plural); confirm
with `db.getCollectionNames()` on the target database first.

Notes:

- `Transaction.txId` unique+sparse: documents with explicit `txId: null`
  still collide under sparse in some shapes — prefer omitting the field.
  The partial-index pattern used for `uniq_pending_topup_per_user` /
  `uniq_provider_event_reference` / `uniq_order_idempotency_per_user`
  (`partialFilterExpression: { field: { $type: "string" } }`) is the safe
  pattern for new idempotency keys.
- Index builds on a replica set should be done during low traffic;
  `syncIndexes()` calls already in `database.js` (AccountGiveaway,
  RefCampaign, User) drop stale index shapes — verify no duplicate-key
  failures in startup logs after deploy.
