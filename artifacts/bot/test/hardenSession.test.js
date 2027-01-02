const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');
const { test } = require('node:test');

const { MongoSessionStore } = require('../src/services/SessionStore');
const { createShutdown } = require('../src/utils/gracefulShutdown');
const { redactSecrets, pruneUserErrorMap, _lastUserErrorAt } = require('../src/middlewares/errorHandler');
const { redactOutlineError } = require('../src/services/OutlineService');

// ── Fake BotSession model ─────────────────────────────────────────────────────
function fakeSessionModel() {
  const docs = new Map();
  const model = {
    docs,
    db: { readyState: 1 },
    failNext: null,
    findById(key) {
      return {
        select: () => ({
          lean: async () => {
            if (model.failNext) { const e = model.failNext; model.failNext = null; throw e; }
            const doc = docs.get(key);
            return doc ? { ...doc } : null;
          },
        }),
      };
    },
    async updateOne(filter, update) {
      if (model.failNext) { const e = model.failNext; model.failNext = null; throw e; }
      docs.set(filter._id, { _id: filter._id, ...update.$set });
    },
    async deleteOne(filter) { docs.delete(filter._id); },
  };
  return model;
}
const silent = { log() {}, warn() {}, error() {} };

test('session persists across store instances (restart) via Mongo', async () => {
  const model = fakeSessionModel();
  const before = new MongoSessionStore({ model, logger: silent });
  await before.set('111:111', { __scenes: { current: 'order_scene' }, awaitingPromoCode: true });

  // A brand-new store instance = process restart with empty memory.
  const after = new MongoSessionStore({ model, logger: silent });
  assert.equal(after.fallbackSize, 0);
  assert.deepEqual(await after.get('111:111'), {
    __scenes: { current: 'order_scene' }, awaitingPromoCode: true,
  });
});

test('session write sets a future expiresAt (TTL reaping)', async () => {
  const model = fakeSessionModel();
  let now = 1_700_000_000_000;
  const store = new MongoSessionStore({ model, ttlMs: 60_000, now: () => now, logger: silent });
  await store.set('1:1', { a: 1 });
  assert.equal(model.docs.get('1:1').expiresAt.getTime(), now + 60_000);

  // Past expiry: treated as gone and cleaned up even before TTL index runs.
  now += 61_000;
  assert.equal(await store.get('1:1'), undefined);
  assert.equal(model.docs.has('1:1'), false);
});

test('session delete removes persisted state', async () => {
  const model = fakeSessionModel();
  const store = new MongoSessionStore({ model, logger: silent });
  await store.set('2:2', { x: 1 });
  await store.delete('2:2');
  assert.equal(await store.get('2:2'), undefined);
});

test('Mongo failure falls back to bounded memory instead of throwing', async () => {
  const model = fakeSessionModel();
  const store = new MongoSessionStore({ model, logger: silent });
  model.failNext = new Error('mongo down');
  await store.set('3:3', { step: 'price' }); // must not throw
  assert.equal(store.fallbackSize, 1);
  assert.deepEqual(await store.get('3:3'), { step: 'price' });

  // Once Mongo accepts a write again the fallback entry is dropped.
  await store.set('3:3', { step: 'done' });
  assert.equal(store.fallbackSize, 0);
  assert.deepEqual(await store.get('3:3'), { step: 'done' });
});

test('disconnected Mongo uses fallback for read and write', async () => {
  const model = fakeSessionModel();
  model.db.readyState = 0;
  const store = new MongoSessionStore({ model, logger: silent });
  await store.set('4:4', { ok: true });
  assert.equal(model.docs.size, 0);
  assert.deepEqual(await store.get('4:4'), { ok: true });
});

test('fallback is TTL-pruned and hard-capped (no unbounded growth)', async () => {
  const model = fakeSessionModel();
  model.db.readyState = 0;
  let now = 1_000_000;
  const store = new MongoSessionStore({
    model, ttlMs: 1000, maxFallbackEntries: 3, now: () => now, logger: silent,
  });
  for (let i = 0; i < 10; i += 1) await store.set(`u${i}:u${i}`, { i });
  assert.equal(store.fallbackSize, 3);
  assert.equal(await store.get('u0:u0'), undefined); // oldest evicted
  assert.deepEqual(await store.get('u9:u9'), { i: 9 });

  now += 1001;
  assert.equal(store.pruneFallback(), 3);
  assert.equal(store.fallbackSize, 0);
});

test('oversized / non-JSON sessions stay in memory, never throw', async () => {
  const model = fakeSessionModel();
  const store = new MongoSessionStore({ model, maxSessionBytes: 64, logger: silent });
  await store.set('5:5', { blob: 'x'.repeat(500) });
  assert.equal(model.docs.size, 0);
  assert.equal((await store.get('5:5')).blob.length, 500);

  const circular = { a: 1 };
  circular.self = circular;
  await store.set('6:6', circular);
  assert.equal((await store.get('6:6')).a, 1);
});

test('corrupt persisted session JSON is dropped, not fatal', async () => {
  const model = fakeSessionModel();
  model.docs.set('7:7', { _id: '7:7', dataJson: '{broken', expiresAt: new Date(Date.now() + 60_000) });
  const store = new MongoSessionStore({ model, logger: silent });
  assert.equal(await store.get('7:7'), undefined);
  assert.equal(model.docs.has('7:7'), false);
});

// ── Graceful shutdown ─────────────────────────────────────────────────────────
test('shutdown runs steps in order, isolates failures, exits 0, idempotent', async () => {
  const order = [];
  let exitCode = null;
  const { shutdown } = createShutdown({
    steps: [
      { name: 'a', fn: async () => { order.push('a'); } },
      { name: 'boom', fn: async () => { order.push('boom'); throw new Error('nope'); } },
      { name: 'c', fn: async () => { order.push('c'); } },
    ],
    exit: (code) => { exitCode = code; },
    logger: silent,
  });
  assert.equal(await shutdown('SIGTERM'), true);
  assert.deepEqual(order, ['a', 'boom', 'c']);
  assert.equal(exitCode, 0);
  assert.equal(await shutdown('SIGINT'), false); // second signal ignored
  assert.deepEqual(order, ['a', 'boom', 'c']);
});

test('shutdown deadline forces exit 1 when a step hangs', async () => {
  let exitCode = null;
  const { shutdown } = createShutdown({
    steps: [{ name: 'hang', fn: () => new Promise(() => {}) }],
    timeoutMs: 20,
    exit: (code) => { exitCode = code; },
    logger: silent,
  });
  await shutdown('SIGTERM');
  assert.equal(exitCode, 1);
});

// ── Secret redaction ──────────────────────────────────────────────────────────
test('redactSecrets strips VPN keys, management URLs, mongo URIs, bot tokens', () => {
  const dirty = 'key ss://YWVz@1.2.3.4:8388#MG via https://vpn.example.com:8080/S3CR3Tpath/access-keys '
    + 'db mongodb+srv://user:pw@cluster.example.net/db token 123456789:AAEabcdefghijklmnopqrstuvwxyz0123456789';
  const clean = redactSecrets(dirty);
  assert.ok(!clean.includes('YWVz'));
  assert.ok(!clean.includes('S3CR3Tpath'));
  assert.ok(!clean.includes('user:pw'));
  assert.ok(!clean.includes('AAEabcdefghijklmnopqrstuvwxyz'));
});

test('redactOutlineError strips ss:// keys and secret URL paths', () => {
  const clean = redactOutlineError(new Error('POST https://host:8080/SECRET/access-keys failed ss://abc@h:1'));
  assert.ok(!clean.includes('SECRET'));
  assert.ok(!clean.includes('abc@h'));
});

test('no source file logs an Outline accessUrl / apiUrl directly', () => {
  const roots = [
    path.join(__dirname, '..', 'src'),
    path.join(__dirname, '..', '..', 'api-server', 'src'),
  ];
  const offenders = [];
  for (const root of roots) {
    const walk = (dir) => {
      for (const entry of fs.readdirSync(dir, { withFileTypes: true })) {
        const full = path.join(dir, entry.name);
        if (entry.isDirectory()) walk(full);
        else if (/\.(js|ts)$/.test(entry.name)) {
          for (const line of fs.readFileSync(full, 'utf8').split('\n')) {
            if (/(console\.|logger\.)/.test(line) && /(accessUrl|apiUrl)/.test(line)) {
              offenders.push(`${full}: ${line.trim()}`);
            }
          }
        }
      }
    };
    walk(root);
  }
  assert.deepEqual(offenders, []);
});

test('per-user error map is pruned and capped', () => {
  _lastUserErrorAt.clear();
  const now = Date.now();
  _lastUserErrorAt.set(1, now - 60_000); // past cooldown
  _lastUserErrorAt.set(2, now);
  pruneUserErrorMap(now);
  assert.equal(_lastUserErrorAt.has(1), false);
  assert.equal(_lastUserErrorAt.has(2), true);
  _lastUserErrorAt.clear();
});

// ── Scheduler duplicate prevention ────────────────────────────────────────────
test('announcement claim: only one of two racing ticks wins the lease', async () => {
  const AnnouncementSchedule = require('../src/models/AnnouncementSchedule');
  const { claimSchedule } = require('../src/services/AnnouncementAutomationService');
  const original = AnnouncementSchedule.findOneAndUpdate;
  let claimed = false;
  // Simulate Mongo atomicity: first matching update wins, second matches none
  // because claimedAt is now fresh.
  AnnouncementSchedule.findOneAndUpdate = async (filter, update) => {
    if (claimed) return null;
    claimed = true;
    return { _id: filter._id, ...update.$set };
  };
  try {
    const schedule = { _id: 'sched1' };
    const first = await claimSchedule(schedule);
    const second = await claimSchedule(schedule);
    assert.ok(first?.token);
    assert.equal(second, null);
  } finally {
    AnnouncementSchedule.findOneAndUpdate = original;
  }
});

test('channel auto-post claim: second tick cannot re-claim same day', async () => {
  const ChannelAutoPost = require('../src/models/ChannelAutoPost');
  const { claimPost } = require('../src/services/ChannelAutoPostService');
  const original = ChannelAutoPost.findOneAndUpdate;
  let claimed = false;
  ChannelAutoPost.findOneAndUpdate = (filter, update) => ({
    lean: async () => {
      if (claimed) return null;
      claimed = true;
      return { _id: filter._id, ...update.$set };
    },
  });
  try {
    assert.ok((await claimPost('post1', '2027-01-02'))?.token);
    assert.equal(await claimPost('post1', '2027-01-02'), null);
  } finally {
    ChannelAutoPost.findOneAndUpdate = original;
  }
});

test('flash-sale watcher announces once; claim released on send failure', async () => {
  const Product = require('../src/models/Product');
  const FlashSale = require('../src/services/FlashSaleService');
  const origFind = Product.find;
  const origClaim = Product.findOneAndUpdate;
  const origUpdate = Product.updateOne;
  const origUpdateMany = Product.updateMany;
  const product = {
    _id: 'p1', name: 'Widget', finalPrice: 10000, flashSaleNotified: false,
    getEffectivePrice: () => ({ price: 5000, msLeft: 3600_000 }),
  };
  Product.find = async () => (product.flashSaleNotified ? [] : [product]);
  Product.findOneAndUpdate = async (filter) => {
    if (product.flashSaleNotified) return null;
    product.flashSaleNotified = true;
    return product;
  };
  Product.updateOne = async () => { product.flashSaleNotified = false; };
  Product.updateMany = async () => {};
  try {
    let sends = 0;
    const telegram = { sendMessage: async () => { sends += 1; } };
    await FlashSale.notifyNewFlashSales(telegram);
    await FlashSale.notifyNewFlashSales(telegram); // restart / next tick
    assert.equal(sends, 1);

    // Send failure releases the claim so a later tick can retry.
    product.flashSaleNotified = false;
    const failing = { sendMessage: async () => { throw new Error('telegram down'); } };
    await FlashSale.notifyNewFlashSales(failing);
    assert.equal(product.flashSaleNotified, false);
  } finally {
    Product.find = origFind;
    Product.findOneAndUpdate = origClaim;
    Product.updateOne = origUpdate;
    Product.updateMany = origUpdateMany;
  }
});

test('feedback watcher: duplicate-claim race skips one order, continues cycle', async () => {
  const Order = require('../src/models/Order');
  const Review = require('../src/models/Review');
  const Feedback = require('../src/services/FeedbackService');
  const origOrderFind = Order.find;
  const origReviewFindOne = Review.findOne;
  const origReviewCreate = Review.create;
  const mkOrder = (id) => ({
    _id: id,
    userId: { _id: `u${id}`, telegramId: 1000 + id },
    productId: { name: 'Widget', category: 'Game' },
  });
  Order.find = () => ({
    populate: () => ({ populate: () => ({ limit: async () => [mkOrder(1), mkOrder(2)] }) }),
  });
  Review.findOne = async () => null;
  let creates = 0;
  Review.create = async () => {
    creates += 1;
    if (creates === 1) { const e = new Error('dup'); e.code = 11000; throw e; }
    return {};
  };
  try {
    let sends = 0;
    await Feedback.checkAndSendFeedback({ sendMessage: async () => { sends += 1; } });
    assert.equal(sends, 1); // second order still processed
  } finally {
    Order.find = origOrderFind;
    Review.findOne = origReviewFindOne;
    Review.create = origReviewCreate;
  }
});

// ── VPN device-limit wording ──────────────────────────────────────────────────
test('device fair-use notice only for device plans, states no enforcement', () => {
  const { deviceFairUseNotice } = require('../src/commands/outlineUser');
  assert.equal(deviceFairUseNotice({ deviceLimit: null }), '');
  assert.equal(deviceFairUseNotice(null), '');
  const notice = deviceFairUseNotice({ deviceLimit: 2 });
  assert.ok(notice.includes('2'));
  assert.ok(notice.includes('fair-use'));
  assert.ok(notice.includes('မကန့်သတ်နိုင်ပါ')); // cannot limit automatically
});
