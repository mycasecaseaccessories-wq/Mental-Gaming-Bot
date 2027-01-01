const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');

const giveaway = require('../src/commands/accountGiveaway');
const { assertGiveawayCouponQuantity } = require('../src/services/OrderService');
const AccountGiveawayClaim = require('../src/models/AccountGiveawayClaim');

const read = (rel) => fs.readFileSync(path.join(__dirname, '..', rel), 'utf8');
const orderService = read('src/services/OrderService.js');
const giveawaySrc = read('src/commands/accountGiveaway.js');
const credentialSrc = read('src/models/AccountCredential.js');

// ── 1. Shop giveaway 100% coupon multi-qty exploit ───────────────────────────

test('giveaway coupon quantity guard: only quantity 1 may redeem', () => {
  assert.doesNotThrow(() => assertGiveawayCouponQuantity(null, 5)); // normal promo
  assert.doesNotThrow(() => assertGiveawayCouponQuantity({ _id: 'c1' }, 1));
  assert.throws(
    () => assertGiveawayCouponQuantity({ _id: 'c1' }, 2),
    /quantity 1/,
  );
  assert.throws(() => assertGiveawayCouponQuantity({ _id: 'c1' }, 0), /quantity 1/);
});

test('createOrder checks giveaway-coupon quantity before consuming reservation', () => {
  const guardAt = orderService.indexOf('assertGiveawayCouponQuantity(giveawayClaim, requestedQuantity)');
  const consumeAt = orderService.indexOf('shopStockConsumed: true');
  assert.ok(guardAt > -1 && consumeAt > guardAt, 'qty guard must run before reservation consumption');
  assert.match(orderService, /AccountGiveawayClaim\.findOne\(\{ couponId: promo\._id \}\)/);
});

test('cancelAndRefund refunds coinCost for amount-0 reward orders, idempotently', () => {
  assert.match(orderService, /order\.amount === 0 && order\.coinCost > 0/);
  assert.match(orderService, /creditCoin\(order\.userId\._id, order\.coinCost/);
  assert.match(orderService, /txId: coinTxId/);
  assert.match(orderService, /`REFUND-COIN-\$\{order\._id\}`/);
});

// ── 2. clearGiveawayClaims: coupon deactivation + atomic stock return ───────

function clearStubs() {
  const claims = [
    { _id: 'a', couponId: 'cpn-a', shopStockReserved: true, shopStockConsumed: false },
    { _id: 'b', couponId: 'cpn-b', shopStockReserved: true, shopStockConsumed: false },
    { _id: 'c', couponId: 'cpn-c', shopStockReserved: true, shopStockConsumed: true }, // redeemed
    { _id: 'd', couponId: null, shopStockReserved: false, shopStockConsumed: false },
  ];
  const calls = { promoUpdate: null, stockInc: 0, deleted: false };
  const deps = {
    Claim: {
      find: () => ({ select: () => ({ lean: async () => claims.map((c) => ({ ...c })) }) }),
      // Atomic transition stub: check-and-set with no await in between.
      findOneAndUpdate: async (filter, update) => {
        const claim = claims.find((c) => c._id === filter._id);
        if (!claim || claim.shopStockReserved !== true || claim.shopStockConsumed !== false) return null;
        claim.shopStockReserved = update.$set.shopStockReserved;
        return { ...claim };
      },
      deleteMany: async () => { calls.deleted = true; return { deletedCount: claims.length }; },
    },
    Promo: {
      updateMany: async (filter, update) => {
        calls.promoUpdate = { filter, update };
        return { modifiedCount: 2 };
      },
    },
    Product: {
      updateOne: async (filter, update) => {
        calls.stockInc += update.$inc.stockCount;
        return { modifiedCount: 1 };
      },
    },
  };
  return { claims, calls, deps };
}

test('clearGiveawayClaims deactivates unconsumed coupons and returns reserved stock once', async () => {
  const { calls, deps } = clearStubs();
  const ga = { _id: 'ga1', kind: 'shop', shopProductId: 'prod1' };
  const res = await giveaway.clearGiveawayClaims(ga, deps);
  // Only a+b return stock; c was consumed by an order, d never reserved.
  assert.equal(res.returnedStock, 2);
  assert.equal(calls.stockInc, 2);
  assert.equal(calls.deleted, true);
  // Unconsumed coupons only: currentUses 0 filter, deactivated.
  assert.deepEqual(calls.promoUpdate.filter.currentUses, 0);
  assert.deepEqual(calls.promoUpdate.filter._id.$in, ['cpn-a', 'cpn-b', 'cpn-c']);
  assert.equal(calls.promoUpdate.update.$set.isActive, false);
});

test('clearGiveawayClaims double-tap cannot double-return stock', async () => {
  const { calls, deps } = clearStubs();
  const ga = { _id: 'ga1', kind: 'shop', shopProductId: 'prod1' };
  const [r1, r2] = await Promise.all([
    giveaway.clearGiveawayClaims(ga, deps),
    giveaway.clearGiveawayClaims(ga, deps),
  ]);
  assert.equal(r1.returnedStock + r2.returnedStock, 2);
  assert.equal(calls.stockInc, 2);
});

// ── 3. Fresh atomic quota guard ──────────────────────────────────────────────

test('quotaFilter guards active + endAt null-or-future + maxClaims atomically', () => {
  const now = new Date('2027-01-02T00:00:00Z');
  const f = giveaway.quotaFilter('ga1', now);
  assert.equal(f._id, 'ga1');
  assert.equal(f.isActive, true);
  assert.deepEqual(f.$or, [{ endAt: null }, { endAt: { $gt: now } }]);
  assert.deepEqual(f.$expr, {
    $or: [
      { $lte: [{ $ifNull: ['$maxClaims', 0] }, 0] },
      { $lt: ['$claimedCount', '$maxClaims'] },
    ],
  });
  // Claim path uses the fresh filter and records quotaSeq from the increment.
  assert.match(giveawaySrc, /findOneAndUpdate\(\s*quotaFilter\(ga\._id\)/);
  assert.match(giveawaySrc, /const quotaSeq = updated\.claimedCount/);
  // releaseQuota can never drive claimedCount negative.
  assert.match(giveawaySrc, /\{ _id: ga\._id, claimedCount: \{ \$gt: 0 \} \}/);
});

// ── 4. Claim lifecycle fields ────────────────────────────────────────────────

test('AccountGiveawayClaim has status/quotaSeq/snapshot fields, unique index kept', () => {
  const schema = AccountGiveawayClaim.schema;
  assert.deepEqual(schema.path('status').enumValues, ['pending', 'delivered', 'failed']);
  assert.equal(schema.path('status').defaultValue, 'pending');
  for (const field of ['deliveredAt', 'quotaSeq', 'productTitle', 'kind', 'username']) {
    assert.ok(schema.path(field), `missing ${field}`);
  }
  const unique = schema.indexes().find(([, opts]) => opts.unique);
  assert.deepEqual(unique[0], { giveawayId: 1, telegramId: 1 });
  // Delivered marking on all three delivery paths; rollback deletes.
  assert.equal((giveawaySrc.match(/await markDelivered\(/g) || []).length, 3);
  assert.match(giveawaySrc, /status: 'delivered', deliveredAt: new Date\(\)/);
  assert.match(giveawaySrc, /rollbackClaim = \(\) => AccountGiveawayClaim\.deleteOne/);
});

// ── 5/6. Eligibility ─────────────────────────────────────────────────────────

test('requirePurchase checks live + archived paid orders only', () => {
  assert.match(giveawaySrc, /status: 'Success', amount: \{ \$gt: 0 \}/);
  assert.match(giveawaySrc, /OrderArchive\.exists\(filter\)/);
});

test('channel eligibility accepts restricted members', () => {
  assert.equal(giveaway.isChannelMember({ status: 'member' }), true);
  assert.equal(giveaway.isChannelMember({ status: 'administrator' }), true);
  assert.equal(giveaway.isChannelMember({ status: 'creator' }), true);
  assert.equal(giveaway.isChannelMember({ status: 'restricted', is_member: true }), true);
  assert.equal(giveaway.isChannelMember({ status: 'restricted', is_member: false }), false);
  assert.equal(giveaway.isChannelMember({ status: 'left' }), false);
  assert.equal(giveaway.isChannelMember(null), false);
});

// ── 7. claimSlots payment-pending hygiene ────────────────────────────────────

test('claimSlots only sets paymentPendingUnits for payment-pending claims', () => {
  assert.match(credentialSrc, /saleFields\?\.paymentPending === true/);
  assert.match(credentialSrc, /\.\.\.\(paymentPending \? \{ paymentPendingUnits: n \} : \{\}\)/);
  // In-flight payment credentials are excluded from new claims (and peek).
  assert.equal((credentialSrc.match(/paymentPending: \{ \$ne: true \}/g) || []).length, 2);
});

// ── 8. Admin transitions / wizard parsing ────────────────────────────────────

test('admin end/toggle are conditional; duplicate-key races reply friendly', () => {
  assert.match(giveawaySrc, /accga_end[\s\S]*?\$or: \[\{ isActive: true \}, \{ endAt: null \}, \{ endAt: \{ \$gt: now \} \}\]/);
  assert.match(giveawaySrc, /isActive: false,\s*\n\s*\$or: \[\{ endAt: null \}, \{ endAt: \{ \$gt: new Date\(\) \} \}\]/);
  assert.ok((giveawaySrc.match(/err\?\.code === 11000/g) || []).length >= 4, 'create/clone/repick 11000 catches');
});

test('wizard strict integer parsing', () => {
  assert.equal(giveaway.parseStrictInt('50'), 50);
  assert.equal(giveaway.parseStrictInt(' 0 '), 0);
  assert.equal(giveaway.parseStrictInt('5.5'), null);
  assert.equal(giveaway.parseStrictInt('-3'), null);
  assert.equal(giveaway.parseStrictInt('50abc'), null);
  assert.equal(giveaway.parseStrictInt('1e3'), null);
  assert.equal(giveaway.parseStrictInt(''), null);
});

// ── 9. CSV formula injection ─────────────────────────────────────────────────

test('csvCell prefixes formula-leading cells and quotes safely', () => {
  assert.equal(giveaway.csvCell('=SUM(A1:A9)'), `"'=SUM(A1:A9)"`);
  assert.equal(giveaway.csvCell('+2+2'), "\"'+2+2\"");
  assert.equal(giveaway.csvCell('-2+2'), "\"'-2+2\"");
  assert.equal(giveaway.csvCell('@SUM(1)'), `"'@SUM(1)"`);
  assert.equal(giveaway.csvCell('  =cmd'), `"'  =cmd"`);
  assert.equal(giveaway.csvCell('normal'), '"normal"');
  assert.equal(giveaway.csvCell('a"b'), '"a""b"');
  assert.equal(giveaway.csvCell(12345), '"12345"');
  assert.equal(giveaway.csvCell(null), '""');
});
