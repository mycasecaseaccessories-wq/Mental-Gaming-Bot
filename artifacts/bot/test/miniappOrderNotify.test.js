const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');

// Mini App order fixes (report #3 maxQuantity, #9 admin notification) —
// static regression checks over the API TypeScript sources, same pattern
// as auditFixApi.test.js (bot runner cannot import TS).

const repoRoot = path.join(__dirname, '..', '..', '..');
const read = (p) => fs.readFileSync(path.join(repoRoot, p), 'utf8');

const store = read('artifacts/api-server/src/routes/store.ts');
const telegramApi = read('artifacts/api-server/src/lib/telegramApi.ts');
const adminOrders = read('artifacts/bot/src/commands/adminOrders.js');

test('#3 Mini App exposes and enforces product maxQuantity', () => {
  assert.match(store, /maxQuantity\?: number \| null/);
  // Exposure moved to the shared public allow-list (Phase 4); store delegates.
  const publicCore = read('lib/product-core/public.js');
  assert.match(publicCore, /maxQuantity: p\.maxQuantity \?\? null/);
  assert.match(store, /core\.publicProductView\(p/);
  assert.match(store, /if \(product\.maxQuantity && quantity > product\.maxQuantity\)/);
  assert.match(store, /Maximum quantity for this product is \$\{product\.maxQuantity\}/);
});

test('#9 Mini App order notifies admin with bot admin buttons', () => {
  assert.match(store, /New Order \(Mini App\)/);
  assert.match(store, /process\.env\["ADMIN_ID"\]/);
  for (const cb of [
    'admin_complete',
    'admin_cancel_refund',
    'admin_msg_user',
    'admin_warn_user',
    'admin_order_view',
  ]) {
    assert.match(store, new RegExp(`callback_data: \`${cb}:\\$\\{id\\}\``));
    // Handler must exist in the bot with the exact callback prefix.
    assert.match(adminOrders, new RegExp(`bot\\.action\\(/\\^${cb}:`));
  }
  // Best-effort: notification failure must not fail the committed order.
  assert.match(store, /new order admin notification failed/);
});

test('sendMessage supports inline keyboard without breaking old callers', () => {
  assert.match(telegramApi, /inlineKeyboard\?: InlineButton\[\]\[\]/);
  assert.match(telegramApi, /reply_markup: \{ inline_keyboard: inlineKeyboard \}/);
});
