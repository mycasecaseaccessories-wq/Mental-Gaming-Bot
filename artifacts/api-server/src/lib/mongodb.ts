/**
 * MongoDB native driver client for the API server.
 *
 * Used exclusively for writing WebhookEvent documents — the bot (Mongoose)
 * owns the full schema; the API server only needs raw insert + minimal reads.
 *
 * Connection is lazy-initialized on first use and reused across requests.
 */

import { MongoClient, type Db, type Collection } from "mongodb";
import { logger } from "./logger";

let _client: MongoClient | null = null;
let _db: Db | null = null;

function getMongoUri(): string {
  const uri = process.env["MONGODB_URI"];
  if (!uri) throw new Error("MONGODB_URI environment variable is required");
  return uri;
}

export async function getDb(): Promise<Db> {
  if (_db) return _db;

  _client = new MongoClient(getMongoUri(), {
    serverSelectionTimeoutMS: 5000,
    connectTimeoutMS: 10000,
  });

  await _client.connect();
  _db = _client.db(); // uses the DB name from the URI
  logger.info("MongoDB native client connected (API server)");
  // Store checkout uses session.withTransaction(), which requires a
  // replica set / sharded cluster. Warn loudly on standalone instead of
  // failing a customer's checkout; REQUIRE_REPLICA_SET=true makes it fatal.
  // See docs/MONGODB_TRANSACTIONS.md.
  try {
    const hello = await _db.admin().command({ hello: 1 });
    const supported = Boolean(hello.setName) || hello.msg === "isdbgrid";
    if (!supported) {
      const msg =
        "MongoDB is standalone — multi-document transactions are NOT supported; " +
        "store checkout (withTransaction) will fail. Use a replica set (Atlas is one by default).";
      if (process.env["REQUIRE_REPLICA_SET"] === "true") throw new Error(msg);
      logger.warn(msg);
    }
  } catch (err) {
    if (process.env["REQUIRE_REPLICA_SET"] === "true") throw err;
    logger.warn({ err }, "Could not verify MongoDB topology (hello failed)");
  }
  return _db;
}

export async function getClient(): Promise<MongoClient> {
  if (!_client) await getDb();
  return _client as MongoClient;
}

export async function getCollection<T extends object>(
  name: string
): Promise<Collection<T>> {
  const db = await getDb();
  return db.collection<T>(name);
}

export async function closeDb(): Promise<void> {
  if (_client) {
    await _client.close();
    _client = null;
    _db = null;
  }
}
