const test = require('node:test');
const assert = require('node:assert/strict');

// Phase 6 security regressions.

test('secretCrypto fails closed without a configured secret', () => {
  const savedOutline = process.env.OUTLINE_ENCRYPTION_KEY;
  const savedSession = process.env.SESSION_SECRET;
  delete process.env.OUTLINE_ENCRYPTION_KEY;
  delete process.env.SESSION_SECRET;
  try {
    const { encryptSecret } = require('../src/utils/secretCrypto');
    assert.throws(() => encryptSecret('https://example.invalid/secret'), /must be configured/);
  } finally {
    if (savedOutline !== undefined) process.env.OUTLINE_ENCRYPTION_KEY = savedOutline;
    if (savedSession !== undefined) process.env.SESSION_SECRET = savedSession;
  }
});

test('secretCrypto round-trips with a configured secret', () => {
  process.env.OUTLINE_ENCRYPTION_KEY = 'phase6-test-secret';
  const { encryptSecret, decryptSecret } = require('../src/utils/secretCrypto');
  const enc = encryptSecret('https://example.invalid/secret');
  assert.ok(enc.startsWith('enc:v1:'));
  assert.equal(decryptSecret(enc), 'https://example.invalid/secret');
  delete process.env.OUTLINE_ENCRYPTION_KEY;
});

test('VPN price never goes negative from bad config', () => {
  const { priceForMonths } = require('../src/services/VpnService');
  assert.equal(priceForMonths(-5000, 12, { discount12MonthsPct: 150 }), 0);
  assert.ok(priceForMonths(4000, 12, { discount12MonthsPct: 150 }) >= 0);
  assert.equal(priceForMonths(4000, 1, {}), 4000);
});

test('OutlineService rejects servers without a pinned fingerprint', async () => {
  const OutlineService = require('../src/services/OutlineService');
  const res = await OutlineService.testConnection('https://127.0.0.1:9', '');
  assert.equal(res.ok, false);
  assert.match(res.error, /certSha256/);
});

test('ownerOnly middleware exists for crown-jewel operations', () => {
  const fs = require('node:fs');
  const path = require('node:path');
  const read = (p) => fs.readFileSync(path.join(__dirname, '..', p), 'utf8');
  assert.match(read('src/middlewares/adminCheck.js'), /function ownerOnly/);
  assert.match(read('src/commands/financialExport.js'), /bot\.command\('export', ownerOnly\(\)/);
  assert.match(read('src/commands/topup.js'), /pg_delyes:\(\.\+\)\$\/, ownerOnly\(\)/);
  assert.match(read('src/commands/sysinfo.js'), /bot\.command\('setbackupchan', ownerOnly\(\)/);
  assert.match(read('src/commands/dashboard.js'), /bot\.command\('setminiappurl', ownerOnly\(\)/);
});

test('adjustBalance rejects over-cap and fractional amounts before any DB work', async () => {
  const { adjustBalance } = require('../src/services/UserManagementService');
  await assert.rejects(() => adjustBalance('123', 999, 10000001), /within/);
  await assert.rejects(() => adjustBalance('123', 999, 10.5), /within/);
  await assert.rejects(() => adjustBalance('123', 999, 0), /within/);
});

test('penalty service guards owner and self', async () => {
  const { issueWarning } = require('../src/services/PenaltyService');
  await assert.rejects(() => issueWarning(555, 555, 'x'), /yourself/);
});

test('channel autopost + webhook additive retry fields exist', () => {
  const ChannelAutoPost = require('../src/models/ChannelAutoPost');
  assert.ok(ChannelAutoPost.schema.path('lastError'));
  assert.ok(ChannelAutoPost.schema.path('nextAttemptAt'));
  const WebhookEvent = require('../src/models/WebhookEvent');
  assert.ok(WebhookEvent.schema.path('processingStartedAt'));
  assert.ok(WebhookEvent.schema.path('nextAttemptAt'));
});

test('private-chat gate and claim-first confirms are wired', () => {
  const fs = require('node:fs');
  const path = require('node:path');
  const read = (p) => fs.readFileSync(path.join(__dirname, '..', p), 'utf8');
  assert.match(read('src/index.js'), /Private-chat gate/);
  assert.match(read('src/commands/outlineUser.js'), /claim-first/);
  assert.match(read('src/scenes/orderScene.js'), /_confirming/);
});
