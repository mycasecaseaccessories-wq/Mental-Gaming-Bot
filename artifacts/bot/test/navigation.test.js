/**
 * Phase 1 navigation hardening tests:
 * duplicate-callback dedupe, Nav history cap/session guard,
 * safe-edit "not modified" detection, admin folder permission gate.
 */
const { test } = require('node:test');
const assert = require('node:assert/strict');

const { createDedupe, callbackKey } = require('../src/middlewares/callbackGuard');
const Nav = require('../src/services/NavigationService');

test('dedupe drops identical tap inside window, allows after window', () => {
  const d = createDedupe(1200);
  assert.equal(d.isDuplicate('u:1:buy', 1000), false);
  assert.equal(d.isDuplicate('u:1:buy', 1500), true); // double-tap
  assert.equal(d.isDuplicate('u:1:other', 1500), false); // different button
  assert.equal(d.isDuplicate('u:2:buy', 1500), false); // different message
  assert.equal(d.isDuplicate('u:1:buy', 2300), false); // after window
});

test('callbackKey is null for non-callback updates', () => {
  assert.equal(callbackKey({ from: { id: 1 } }), null);
  assert.equal(
    callbackKey({ from: { id: 7 }, callbackQuery: { data: 'nav:back', message: { message_id: 42 } } }),
    '7:42:nav:back'
  );
});

test('nav history survives missing session and is capped', async () => {
  const ctx = { from: { id: 1 }, user: null, reply: async () => ({}) };
  Nav.register({ id: 'test_folder', build: async () => ({ text: 'x', keyboard: {} }) });
  await Nav.navigate(ctx, 'test_folder'); // no ctx.session at all
  assert.deepEqual(ctx.session.nav.history, ['test_folder']);

  for (let i = 0; i < Nav.MAX_HISTORY + 10; i += 1) {
    Nav.register({ id: `test_f${i}`, build: async () => ({ text: 'x', keyboard: {} }) });
    await Nav.navigate(ctx, `test_f${i}`);
  }
  assert.equal(ctx.session.nav.history.length, Nav.MAX_HISTORY);
});

test('unknown folder replies with home button instead of crashing', async () => {
  let sent = null;
  const ctx = {
    from: { id: 1 }, session: {},
    reply: async (text, opts) => { sent = { text, opts }; return {}; },
  };
  await Nav.navigate(ctx, 'does_not_exist_xyz');
  assert.match(sent.text, /menu/);
  const buttons = sent.opts.reply_markup.inline_keyboard.flat();
  assert.equal(buttons[0].callback_data, 'nav:home');
});

test('admin folder is blocked for non-admin customers', async () => {
  Nav.register({
    id: 'test_admin_folder',
    requiresAdmin: true,
    build: async () => ({ text: 'secret stats', keyboard: {} }),
  });
  const replies = [];
  const ctx = {
    from: { id: 999999001 }, session: {},
    callbackQuery: { data: 'nav:go:test_admin_folder', message: { message_id: 1 } },
    answerCbQuery: async () => {},
    reply: async (text) => { replies.push(text); return {}; },
  };
  // Stub the Admin lookup: this telegramId has no admin record.
  const Admin = require('../src/models/Admin');
  const origFindOne = Admin.findOne;
  Admin.findOne = async () => null;
  let rendered = false;
  const origBuild = Nav.getFolder('test_admin_folder').build;
  Nav.getFolder('test_admin_folder').build = async (...a) => { rendered = true; return origBuild(...a); };
  try {
    await Nav.navigate(ctx, 'test_admin_folder', true);
  } finally {
    Admin.findOne = origFindOne;
  }
  assert.equal(rendered, false);
  assert.match(replies.join(' '), /Access denied/);
});

test('isNotModifiedError detects Telegram edit no-op', () => {
  assert.equal(Nav.isNotModifiedError(new Error('400: Bad Request: message is not modified')), true);
  assert.equal(Nav.isNotModifiedError({ response: { description: 'message is not modified' } }), true);
  assert.equal(Nav.isNotModifiedError(new Error('chat not found')), false);
  assert.equal(Nav.isNotModifiedError(null), false);
});

test('back with empty history goes home instead of crashing', async () => {
  Nav.register({ id: 'main', build: async () => ({ text: 'home', keyboard: {} }) });
  let edited = null;
  const ctx = {
    from: { id: 1 }, session: {}, user: null,
    callbackQuery: { message: { message_id: 1 } },
    editMessageText: async (text) => { edited = text; return {}; },
    reply: async () => ({}),
  };
  await Nav.back(ctx);
  assert.equal(edited, 'home');
});

// ── Deeper Phase 1 pass ──────────────────────────────────────────────────────

test('backHomeRow gives every submenu Back + Home', () => {
  const row = Nav.backHomeRow('rw_hub', '🔙 Rewards');
  assert.deepEqual(row.map((b) => b.callback_data), ['rw_hub', 'nav:home']);
});

test('main menu has direct Top Up and Phase 5 shop labels', () => {
  const { mainMenuKeyboard } = require('../src/utils/keyboard');
  const en = mainMenuKeyboard('en').reply_markup.keyboard.flat();
  for (const label of [
    '💵 Top Up', '🎁 Giveaway', '🛍 Store', '🌐 Outline VPN',
    // Phase 5 shop entries (old '💰 My Wallet' / '👤 My Profile' labels
    // remain wired in hears handlers; see botShop.test.js)
    '🎮 Game Products', '💻 Digital Products', '🔍 Search Products',
    '📦 My Orders', '💰 Wallet', '👤 My Account',
  ]) {
    assert.ok(en.includes(label), `missing ${label}`);
  }
  const mm = mainMenuKeyboard('mm').reply_markup.keyboard.flat();
  assert.ok(mm.includes('💵 ငွေဖြည့်ရန်'));
  assert.equal(mainMenuKeyboard('en').reply_markup.keyboard.length, 9);
});

test('session expiry clears stale wizard state, keeps fresh sessions', () => {
  const { expireSession, IDLE_TTL_MS } = require('../src/middlewares/sessionExpiry');
  const now = 10_000_000_000;
  const stale = { __lastSeenAt: now - IDLE_TTL_MS - 1, awaitingPromoCode: true, nav: { history: ['shop'] } };
  assert.equal(expireSession(stale, now), true); // had active flow → notice
  assert.deepEqual(Object.keys(stale), ['__lastSeenAt']);
  const staleNavOnly = { __lastSeenAt: now - IDLE_TTL_MS - 1, nav: { history: ['shop'] } };
  assert.equal(expireSession(staleNavOnly, now), false); // cleared silently
  assert.equal(staleNavOnly.nav, undefined);
  const fresh = { __lastSeenAt: now - 1000, awaitingPromoCode: true };
  assert.equal(expireSession(fresh, now), false);
  assert.equal(fresh.awaitingPromoCode, true);
  const brandNew = {};
  assert.equal(expireSession(brandNew, now), false);
  assert.equal(brandNew.__lastSeenAt, now);
});

test('submitComment is ownership-scoped (forwarded button cannot write)', async () => {
  const Review = require('../src/models/Review');
  const { submitComment } = require('../src/services/FeedbackService');
  const origFindOne = Review.findOne;
  let seenQuery = null;
  Review.findOne = async (q) => { seenQuery = q; return null; };
  try {
    const res = await submitComment('64b64c2f4f1a2b3c4d5e6f70', 424242, 'hi there', null);
    assert.equal(res, null);
    assert.equal(seenQuery.telegramId, 424242);
    assert.equal(seenQuery._id, '64b64c2f4f1a2b3c4d5e6f70');
  } finally {
    Review.findOne = origFindOne;
  }
});

test('post-scene buttons and restriction gates are wired globally', () => {
  const fs = require('node:fs');
  const path = require('node:path');
  const read = (f) => fs.readFileSync(path.join(__dirname, '..', 'src', 'commands', f), 'utf8');
  assert.match(read('spin.js'), /bot\.action\('spin_again', checkRestrictions\('spin'\)/);
  assert.match(read('spin.js'), /bot\.action\('spin_done'/);
  assert.match(read('support.js'), /bot\.action\('sup_attach_screenshot'/);
  assert.match(read('support.js'), /bot\.action\('sup_skip_screenshot'/);
  assert.match(read('checkin.js'), /bot\.action\('ci_do', checkRestrictions\('checkin'\)/);
  // /history registered once (wallet), not duplicated in topup
  assert.doesNotMatch(read('topup.js'), /bot\.command\('history'/);
  assert.match(read('wallet.js'), /bot\.command\('history'/);
});
