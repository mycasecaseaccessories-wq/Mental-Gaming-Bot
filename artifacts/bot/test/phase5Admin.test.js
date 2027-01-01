const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');

const read = (rel) => fs.readFileSync(path.join(__dirname, '..', rel), 'utf8');
const readRepo = (rel) => fs.readFileSync(path.join(__dirname, '..', '..', '..', rel), 'utf8');

function mockModule(relPath, exports) {
  const abs = require.resolve(relPath);
  require.cache[abs] = { id: abs, filename: abs, loaded: true, exports };
}

// ── AuditLog targetType enum must cover every caller ─────────────────────────

test('audit: AuditLog enum includes RBAC/Outline/Banner target types', () => {
  const AuditLog = require('../src/models/AuditLog');
  const enumValues = AuditLog.schema.path('targetType').enumValues;
  for (const t of ['Admin', 'OutlineServer', 'OutlineKey', 'OutlinePlan',
    'OutlineFreeConfig', 'Banner', 'WebhookEvent', 'FraudFlag']) {
    assert.ok(enumValues.includes(t), `missing targetType ${t} (writes would silently fail)`);
  }
  // Every literal targetType passed to auditLog() in src must be in the enum.
  const srcDir = path.join(__dirname, '..', 'src');
  const files = [];
  (function walk(dir) {
    for (const e of fs.readdirSync(dir, { withFileTypes: true })) {
      if (e.isDirectory()) walk(path.join(dir, e.name));
      else if (e.name.endsWith('.js')) files.push(path.join(dir, e.name));
    }
  })(srcDir);
  const known = new Set(enumValues);
  for (const file of files) {
    const src = fs.readFileSync(file, 'utf8');
    for (const m of src.matchAll(/auditLog\([^;]*?,\s*'([A-Z][A-Za-z]+)'\s*,\s*\{/gs)) {
      assert.ok(known.has(m[1]), `${path.basename(file)} uses unknown audit targetType ${m[1]}`);
    }
  }
});

// ── Paid spin cost 150 MC everywhere (user decision 2027-01-02) ─────────────

test('spin: paid cost default is 150 MC in bot + API, weights unchanged', () => {
  assert.match(read('src/models/GameConfig.js'), /spinCostCoins: \{ type: Number, default: 150 \}/);
  assert.match(read('src/services/GameService.js'), /const SPIN_COST_COINS = 150;/);
  assert.match(readRepo('artifacts/api-server/src/routes/gamification.ts'),
    /const SPIN_COST_COINS_DEFAULT = 150;/);
  assert.match(readRepo('artifacts/api-server/src/routes/admin.ts'),
    /typeof game\?\.spinCostCoins === "number" \? game\.spinCostCoins : 150/);
  // Prize weights untouched (EV ~137.5 MC < 150 cost).
  const cfg = read('src/models/GameConfig.js');
  assert.match(cfg, /spinWeightThanks:\s+\{ type: Number, default: 55 \}/);
  assert.match(cfg, /spinWeightCoins50:\s+\{ type: Number, default: 25 \}/);
  assert.match(cfg, /spinWeightKS5000:\s+\{ type: Number, default: 1\s+\}/);
});

// ── Wizard completions re-check MANAGER (not env-owner-only, not any-admin) ──

test('admin: wizard completions use hasManagerRole, no owner-only dead ends', () => {
  const files = [
    'src/commands/admin.js', 'src/commands/promoPerks.js', 'src/commands/adminRewards.js',
    'src/commands/joinReward.js', 'src/commands/promo.js', 'src/commands/refCampaign.js',
    'src/commands/topup.js', 'src/commands/userManagement.js', 'src/commands/adminGameConfig.js',
    'src/commands/channelAutoPost.js', 'src/commands/financialExport.js',
    'src/commands/catalogAdmin.js', 'src/commands/outlineAdmin.js',
    'src/commands/accountGiveaway.js', 'src/commands/channelManager.js',
    'src/scenes/broadcastScene.js', 'src/scenes/rateManagerScene.js',
  ];
  for (const rel of files) {
    const src = read(rel);
    assert.ok(src.includes('hasManagerRole'), `${rel} missing hasManagerRole completion guard`);
    assert.ok(!/ctx\.from\.id !== config\.bot\.adminId/.test(src),
      `${rel} still has env-owner-only completion check`);
  }
});

test('admin: order cancel/refund is MANAGER, tpl_cancel is guarded', () => {
  assert.match(read('src/commands/adminOrders.js'),
    /admin_cancel_refund:\(\.\+\)\$\/, requireRole\('MANAGER'\)/);
  assert.match(read('src/commands/systemManagement.js'),
    /tpl_cancel:[^,]+, requireRole\('STAFF'\)/);
});

// ── API role enforcement mirrors bot permissions ─────────────────────────────

test('api: admin routes require MANAGER except orders list/process; gateways/export OWNER', () => {
  const api = readRepo('artifacts/api-server/src/routes/admin.ts');
  for (const route of ['"/admin/summary"', '"/admin/topups"', '"/admin/topups/:id/approve"',
    '"/admin/topups/:id/reject"', '"/admin/users"', '"/admin/users/:id"',
    '"/admin/analytics"', '"/admin/config"']) {
    const line = api.split('\n').find((l) => l.includes(`router.`) && l.includes(route));
    assert.ok(line && line.includes('requireManager'), `${route} not MANAGER-gated: ${line}`);
  }
  // Crown-jewel routes are OWNER-only (final-audit fix), stricter than MANAGER.
  for (const route of ['"/admin/gateways"', '"/admin/export"']) {
    const lines = api.split('\n').filter((l) => l.includes(`router.`) && l.includes(route));
    assert.ok(lines.length > 0 && lines.every((l) => l.includes('requireOwner')),
      `${route} not OWNER-gated: ${lines.join(' | ')}`);
  }
  assert.match(api, /status === "Cancelled" \|\| status === "Refunded"\) && !isManagerRole/);
  assert.match(api, /Cannot modify the owner account/);
  assert.match(api, /Cannot credit your own wallet/);
});

// ── UserManagementService owner/self protection ──────────────────────────────

test('users: owner cannot be banned/warned/restricted/debited, no self-credit', async () => {
  const users = new Map([
    [9001, { telegramId: 9001, warningsCount: 0, isBlocked: false, restrictedRights: [], save: async () => {} }],
    [111, { telegramId: 111, warningsCount: 0, isBlocked: false, restrictedRights: [], save: async () => {} }],
  ]);
  mockModule('../src/models/User', {
    findOne: async ({ telegramId }) => users.get(telegramId) || null,
  });
  mockModule('../src/services/logger', { auditLog: async () => {} });
  mockModule('../config/settings', { config: { bot: { adminId: 9001 } } });
  delete require.cache[require.resolve('../src/services/UserManagementService')];
  const svc = require('../src/services/UserManagementService');

  await assert.rejects(() => svc.banUser(9001, 111), /owner account/);
  await assert.rejects(() => svc.warnUser(9001, 111), /owner account/);
  await assert.rejects(() => svc.restrictUser(9001, 111, ['order']), /owner account/);
  await assert.rejects(() => svc.adjustBalance(9001, 111, -100), /owner account/);
  await assert.rejects(() => svc.adjustBalance(111, 111, 100), /own wallet/);
  // Owner acting on a normal user still works.
  const { user } = await svc.warnUser(111, 9001);
  assert.equal(user.warningsCount, 1);
});

// ── Dashboard metrics are real queries incl. new Phase 5 stats ───────────────

test('dashboard: includes new users, totals, giveaways, referrals, recent tx', () => {
  const src = read('src/commands/dashboard.js');
  for (const needle of ['newUsersToday', 'newUsers7d', 'totalOrders', 'completedOrders',
    'activeGiveaways', 'successfulReferrals', 'recentTransactions',
    "AccountGiveaway.countDocuments({ isActive: true })",
    "Referral.countDocuments({ status: { $in: ['Active', 'Completed'] } })"]) {
    assert.ok(src.includes(needle), `dashboard missing ${needle}`);
  }
});

// ── Orphan giveaway claim sweeper ────────────────────────────────────────────

test('cron: orphan claim sweeper releases quota only via atomic transition', async () => {
  const claims = [
    // No quota taken, no delivery → delete, no quota release.
    { _id: 'c1', giveawayId: 'g1', telegramId: 1, status: 'pending', kind: 'account', quotaSeq: null, createdAt: new Date(0) },
    // Quota taken, no delivery evidence → release quota + delete.
    { _id: 'c2', giveawayId: 'g1', telegramId: 2, status: 'pending', kind: 'account', quotaSeq: 3, createdAt: new Date(0) },
    // Delivery recorded → mark delivered, keep quota.
    { _id: 'c3', giveawayId: 'g1', telegramId: 3, status: 'pending', kind: 'shop', quotaSeq: 4, couponId: 'cpn', createdAt: new Date(0) },
  ];
  let quotaReleases = 0;
  mockModule('../src/models/AccountGiveawayClaim', {
    find: () => ({ sort: () => ({ limit: () => ({ lean: async () => claims.filter((c) => c.status === 'pending') }) }) }),
    findOneAndUpdate: async (filter, update) => {
      const c = claims.find((x) => x._id === filter._id && x.status === filter.status);
      if (!c) return null;
      c.status = update.$set.status;
      return c;
    },
    updateOne: async (filter, update) => {
      const c = claims.find((x) => x._id === filter._id && x.status === filter.status);
      if (c) Object.assign(c, update.$set);
      return { modifiedCount: c ? 1 : 0 };
    },
    deleteOne: async (filter) => {
      const i = claims.findIndex((x) => x._id === filter._id && x.status === filter.status);
      if (i >= 0) claims.splice(i, 1);
      return { deletedCount: i >= 0 ? 1 : 0 };
    },
  });
  mockModule('../src/models/AccountGiveaway', {
    updateOne: async () => { quotaReleases++; return { modifiedCount: 1 }; },
    findById: () => ({ lean: async () => null }),
  });
  mockModule('../src/models/AccountSlot', { findOne: () => ({ sort: () => ({ lean: async () => null }) }) });
  mockModule('../src/models/AccountCredential', { findOne: () => ({ sort: () => ({ lean: async () => null }) }) });
  // CronService top-level deps
  mockModule('../src/models/Order', {});
  mockModule('../src/models/OrderArchive', {});
  mockModule('../src/models/Promo', { findOne: () => ({ sort: () => ({ lean: async () => null }) }) });
  mockModule('../src/models/Transaction', {});
  mockModule('../src/services/CacheService', {});
  mockModule('../src/services/ChannelAutoPostService', {});
  mockModule('../src/services/PromoPerksService', {});
  delete require.cache[require.resolve('../src/services/CronService')];
  const cron = require('../src/services/CronService');

  const res = await cron.manualGiveawayClaimSweep(null);
  assert.equal(res.scanned, 3);
  assert.equal(res.delivered, 1);
  assert.equal(res.released, 2);
  assert.equal(quotaReleases, 1, 'only the quota-bearing orphan releases a slot');
  assert.deepEqual(claims.map((c) => [c._id, c.status]), [['c3', 'delivered']]);
});
