const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');

function mockModule(relPath, exports) {
  const abs = require.resolve(relPath);
  require.cache[abs] = { id: abs, filename: abs, loaded: true, exports };
}

const promo = {
  _id: 'PROMO-1', code: 'SAVE10', currentUses: 2,
  usedBy: [{ userId: 'USER-1' }, { userId: 'USER-2' }, { userId: 'USER-1' }],
};
mockModule('../src/models/Promo', {
  findOne: async () => promo,
  updateOne: async (filter, update) => {
    if (update.$set?.usedBy) promo.usedBy = update.$set.usedBy;
    if (update.$inc?.currentUses) promo.currentUses += update.$inc.currentUses;
    if (filter.currentUses?.$lt === 0 && promo.currentUses < 0) promo.currentUses = update.$set.currentUses;
    return { modifiedCount: 1 };
  },
});
mockModule('../src/models/User', {
  findByTelegramId: async () => ({ _id: 'USER-1', telegramId: 111 }),
});
mockModule('../src/models/Product', {});
mockModule('../src/services/logger', { auditLog: async () => {} });

const { releasePromo } = require('../src/services/PromoService');

test('releasePromo rolls back only the latest use of that user', async () => {
  const ok = await releasePromo('save10', 111);
  assert.equal(ok, true);
  assert.equal(promo.currentUses, 1);
  assert.deepEqual(promo.usedBy.map((u) => u.userId), ['USER-1', 'USER-2']);
});

// Source-level guards for the atomic order transitions (full integration
// needs live Mongo; these pin the claim patterns against regression).
const orderService = fs.readFileSync(
  path.join(__dirname, '..', 'src', 'services', 'OrderService.js'), 'utf8',
);

test('cancelAndRefund claims atomically and refunds with deterministic txId', () => {
  assert.match(orderService, /status: \{ \$in: \['Pending', 'Processing'\] \}/);
  assert.match(orderService, /txId: `REFUND-\$\{order\._id\}`/);
  assert.match(orderService, /reservationReleasedAt: null/);
});

test('createOrder writes Purchase ledger and guards stale price', () => {
  assert.match(orderService, /type: 'Purchase'/);
  assert.match(orderService, /PRICE_CHANGED/);
  assert.match(orderService, /amount > effectivePrice \* requestedQuantity/);
});
