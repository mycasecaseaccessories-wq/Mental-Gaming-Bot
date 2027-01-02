/**
 * MongoDB topology classification for transaction safety.
 *
 * Multi-document transactions (OrderService checkout/expiry, joinReward
 * claim, api-server store checkout) REQUIRE a replica set (or sharded
 * cluster). On a standalone mongod, startTransaction/commit fails at
 * runtime — i.e. checkout breaks only when a customer tries to buy.
 * Classify the `hello`/`isMaster` response at startup and warn loudly
 * (or fail if REQUIRE_REPLICA_SET=true). See docs/MONGODB_TRANSACTIONS.md.
 *
 * Pure function — unit-testable without a live MongoDB.
 */
function classifyTopology(hello) {
  if (!hello || typeof hello !== 'object') {
    return { topology: 'unknown', transactionsSupported: false, setName: null };
  }
  if (hello.msg === 'isdbgrid') {
    return { topology: 'sharded', transactionsSupported: true, setName: null };
  }
  if (hello.setName) {
    return { topology: 'replicaSet', transactionsSupported: true, setName: hello.setName };
  }
  return { topology: 'standalone', transactionsSupported: false, setName: null };
}

/**
 * Check the connected mongoose instance. Never throws unless
 * REQUIRE_REPLICA_SET=true and transactions are unsupported.
 * Returns the classification (or null if the check itself failed).
 */
async function checkTransactionSupport(mongoose, logger = console) {
  let hello;
  try {
    hello = await mongoose.connection.db.admin().command({ hello: 1 });
  } catch (err) {
    logger.warn(`[DB] ⚠ Could not verify MongoDB topology (hello failed): ${err.message}`);
    return null;
  }
  const info = classifyTopology(hello);
  if (info.transactionsSupported) {
    logger.log(`[DB] MongoDB topology: ${info.topology}${info.setName ? ` (${info.setName})` : ''} — transactions supported`);
    return info;
  }
  const msg =
    `[DB] ⚠⚠ MongoDB topology is "${info.topology}" — multi-document TRANSACTIONS ARE NOT SUPPORTED. ` +
    'Checkout / reservation-expiry / join-reward claims will fail at runtime. ' +
    'Use a replica set (Atlas M0+ is one by default; self-hosted needs --replSet + rs.initiate()). ' +
    'See docs/MONGODB_TRANSACTIONS.md.';
  if (process.env.REQUIRE_REPLICA_SET === 'true') {
    throw new Error(msg + ' REQUIRE_REPLICA_SET=true, refusing to start.');
  }
  logger.warn(msg);
  return info;
}

module.exports = { classifyTopology, checkTransactionSupport };
