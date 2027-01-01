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
