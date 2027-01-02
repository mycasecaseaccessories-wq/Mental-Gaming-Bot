/**
 * Phase 5 Telegram Bot Shop tests: main menu entries, Game/Digital
 * navigation builders, product message (allow-list, escaping, missing
 * image), variant selection validation, search helpers, availability
 * states, and callback payload size. Pure functions only — no DB/Telegram.
 */
const { test } = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');

const bs = require('../src/utils/botShop');
const { mainMenuKeyboard } = require('../src/utils/keyboard');

const ID = 'a'.repeat(24);
const ID2 = 'b'.repeat(24);

const product = (extra = {}) => ({
  _id: ID,
  name: 'MLBB Diamonds',
  category: 'Mobile Legends',
  region: 'Global',
  finalPrice: 10000,
  stockCount: -1,
  status: 'active',
  isActive: true,
  productClass: 'GAME',
  sortOrder: 0,
  ...extra,
});

// ── Main menu ───────────────────────────────────────────────────────────────

function menuLabels(keyboard) {
  return keyboard.reply_markup.keyboard.flat().map((b) => (typeof b === 'string' ? b : b.text));
}

test('main menu: Phase 5 entries present, old entries preserved', () => {
  const kb = mainMenuKeyboard('en', { enabled: true, url: 'https://example.com/', text: '🛍 Open Mini App' });
  const labels = menuLabels(kb);
  for (const label of [
    '🛍 Open Mini App', '🎮 Game Products', '💻 Digital Products',
    '🔍 Search Products', '📦 My Orders', '💰 Wallet', '👤 My Account',
    // pre-Phase-5 entries still on the keyboard
    '🛍 Store', '💵 Top Up', '🎁 Rewards', '👥 Referral', '🎁 Giveaway',
    '🎟 Promo', '💬 Help', '⚙️ Settings', '🌐 Outline VPN',
  ]) {
    assert.ok(labels.includes(label), `missing menu label: ${label}`);
  }
  const webApp = kb.reply_markup.keyboard.flat().find((b) => b.web_app);
  assert.equal(webApp.web_app.url, 'https://example.com/');
});

test('main menu: Burmese labels, no cart invented', () => {
  const labels = menuLabels(mainMenuKeyboard('mm', null));
  for (const label of ['🎮 ဂိမ်းပစ္စည်းများ', '💻 Digital ပစ္စည်းများ', '🔍 ပစ္စည်းရှာရန်', '👤 ကျွန်ုပ်၏အကောင့်']) {
    assert.ok(labels.includes(label), `missing mm label: ${label}`);
  }
  assert.ok(!labels.some((l) => /cart/i.test(l)), 'bot has no cart; menu must not invent one');
});

test('old menu labels still have hears handlers', () => {
  const src = (f) => fs.readFileSync(path.join(__dirname, '..', 'src', 'commands', f), 'utf8');
  assert.match(src('wallet.js'), /💰 My Wallet/);
  assert.match(src('profile.js'), /👤 My Profile/);
  assert.match(src('profile.js'), /👤 My Account/);
  assert.match(src('storeHub.js'), /🛍 Store/);
  assert.match(src('orders.js'), /📦 My Orders/);
  assert.match(src('botShop.js'), /🎮 Game Products/);
  assert.match(src('botShop.js'), /💻 Digital Products/);
  assert.match(src('search.js'), /🔍 Search Products/);
});

// ── Availability ────────────────────────────────────────────────────────────

test('availability: hidden/inactive not visible, OOS/coming-soon not purchasable', () => {
  assert.equal(bs.availability(product()), 'in_stock');
  assert.equal(bs.availability(product({ stockCount: 3 })), 'in_stock');
  assert.equal(bs.availability(product({ stockCount: 0 })), 'out_of_stock');
  assert.equal(bs.availability(product({ status: 'out_of_stock', stockCount: 99 })), 'out_of_stock');
  assert.equal(bs.availability(product({ status: 'coming_soon', stockCount: 99 })), 'coming_soon');
  assert.equal(bs.availability(product({ status: 'hidden' })), 'hidden');
  assert.equal(bs.availability(product({ isActive: false })), 'hidden');
  assert.equal(bs.isVisible(product({ status: 'hidden' })), false);
  assert.equal(bs.isPurchasable(product({ status: 'coming_soon' })), false);
  assert.equal(bs.isPurchasable(product({ stockCount: 0 })), false);
  assert.equal(bs.isPurchasable(product()), true);
});

test('sortProducts: admin sortOrder, non-purchasable last, hidden dropped', () => {
  const list = [
    product({ _id: ID2, name: 'second', sortOrder: 2 }),
    product({ name: 'oos-first-order', sortOrder: 0, stockCount: 0 }),
    product({ name: 'first', sortOrder: 1 }),
    product({ name: 'hidden', sortOrder: 0, status: 'hidden' }),
    product({ name: 'soon', sortOrder: 0, status: 'coming_soon' }),
  ];
  assert.deepEqual(bs.sortProducts(list).map((p) => p.name),
    ['first', 'second', 'oos-first-order', 'soon']);
});

test('paginate: slices, clamps, flags', () => {
  const items = Array.from({ length: 25 }, (_, i) => i + 1);
  const v1 = bs.paginate(items, 1, 10);
  assert.deepEqual(v1.items, items.slice(0, 10));
  assert.equal(v1.totalPages, 3);
  assert.equal(v1.hasNext, true);
  assert.equal(v1.hasPrev, false);
  const v9 = bs.paginate(items, 99, 10);
  assert.equal(v9.page, 3);
  assert.deepEqual(v9.items, [21, 22, 23, 24, 25]);
  assert.equal(bs.paginate([], 5).page, 1);
  assert.equal(bs.paginationRow(bs.paginate(items, 2, 10), (p) => `x:${p}`).length, 3);
  assert.equal(bs.paginationRow(bs.paginate([1], 1, 10), (p) => `x:${p}`), null);
});

// ── Product message ─────────────────────────────────────────────────────────

test('buildProductMessage: allow-list only, no supplier/admin leak', () => {
  const card = bs.buildProductMessage(product({
    description: 'Fast delivery',
    planDuration: '1 Month',
    accountType: 'Own Mail',
    warrantyDays: 30,
    waitingTime: '5 minutes',
    // secrets / admin-only fields that must never render
    baseCost: 12345, costPrice: 999, supplierId: ID2, supplierMappingId: ID2,
    credentialRef: 'SUPPLIER_SECRET', apiProductSku: 'SKU-SECRET',
    adminNotes: 'do not show', supplierStockCount: 7,
    variants: [{
      variantId: 'v1', name: '86 Diamonds', price: 5000, stockCount: -1,
      status: 'active', costPrice: 111, supplierMappingId: ID2,
    }],
  }), { lang: 'en', miniAppBaseUrl: 'https://example.com/' });
  const rendered = JSON.stringify(card);
  for (const secret of ['12345', 'SUPPLIER_SECRET', 'SKU-SECRET', 'do not show', ID2]) {
    assert.ok(!rendered.includes(secret), `leaked: ${secret}`);
  }
  assert.match(card.text, /MLBB Diamonds/);
  assert.match(card.text, /1 Month/);
  assert.match(card.text, /Own Mail/);
  assert.match(card.text, /30 days/);
  assert.match(card.text, /5 minutes/);
});

test('buildProductMessage: HTML escaping of customer text', () => {
  const card = bs.buildProductMessage(product({
    name: '<script>alert(1)</script> & "Co"',
    description: 'a < b & c > d',
    category: '<b>Fake</b>',
  }));
  assert.ok(!card.text.includes('<script>'));
  assert.match(card.text, /&lt;script&gt;/);
  assert.match(card.text, /a &lt; b &amp; c &gt; d/);
  assert.match(card.text, /&lt;b&gt;Fake&lt;\/b&gt;/);
  assert.equal(bs.escapeMarkdown('a_b*c'), 'a\\_b\\*c');
});

test('buildProductMessage: discount/original only when real', () => {
  const real = bs.buildProductMessage(product({ originalPrice: 20000 }));
  assert.match(real.text, /10,000 KS/);
  assert.match(real.text, /<s>20,000 KS<\/s> \(-50%\)/);

  const fake = bs.buildProductMessage(product({ originalPrice: 5000 }));
  assert.ok(!fake.text.includes('<s>'), 'original below price is not a discount');
  assert.ok(!fake.text.includes('%'));

  const none = bs.buildProductMessage(product());
  assert.ok(!none.text.includes('<s>'));

  const now = new Date('2027-01-02T12:00:00Z');
  const flash = bs.buildProductMessage(product({
    flashSalePrice: 8000,
    flashSaleStart: '2027-01-01T00:00:00Z',
    flashSaleEnd: '2027-01-03T00:00:00Z',
  }), { now });
  assert.match(flash.text, /8,000 KS/);
  assert.match(flash.text, /🔥/);

  const expiredFlash = bs.buildProductMessage(product({
    flashSalePrice: 8000,
    flashSaleStart: '2026-01-01T00:00:00Z',
    flashSaleEnd: '2026-01-03T00:00:00Z',
  }), { now });
  assert.match(expiredFlash.text, /10,000 KS/);
  assert.ok(!expiredFlash.text.includes('🔥'));
});

test('buildProductMessage: missing image → text fallback, image → photo', () => {
  const noImage = bs.buildProductMessage(product({ imageUrl: null, galleryImages: [] }));
  assert.equal(noImage.photo, null);
  assert.ok(noImage.text.length > 0);

  const withImage = bs.buildProductMessage(product({ imageUrl: 'https://cdn.example.com/p.jpg' }));
  assert.equal(withImage.photo, 'https://cdn.example.com/p.jpg');

  const gallery = bs.buildProductMessage(product({ imageUrl: '', galleryImages: ['https://cdn.example.com/g.jpg'] }));
  assert.equal(gallery.photo, 'https://cdn.example.com/g.jpg');

  // Caption limit respected when a photo is attached.
  const long = bs.buildProductMessage(product({
    imageUrl: 'https://cdn.example.com/p.jpg',
    description: 'x'.repeat(5000),
  }));
  assert.ok(long.text.length <= bs.CAPTION_LIMIT);
});

test('buildProductMessage: buy buttons by availability', () => {
  const callbacks = (card) => card.buttonRows.flat().map((b) => b.callback);
  assert.deepEqual(callbacks(bs.buildProductMessage(product())), [`order_start:${ID}`]);
  assert.deepEqual(callbacks(bs.buildProductMessage(product({ stockCount: 0 }))), ['shop_out_of_stock']);
  assert.deepEqual(callbacks(bs.buildProductMessage(product({ status: 'coming_soon' }))), ['shop_coming_soon']);
  assert.deepEqual(callbacks(bs.buildProductMessage(product({ status: 'hidden' }))), []);
});

test('buildProductMessage: Mini App deep link + Burmese labels', () => {
  const card = bs.buildProductMessage(product(), { lang: 'mm', miniAppBaseUrl: 'https://example.com/' });
  const mini = card.buttonRows.flat().find((b) => b.webApp);
  assert.equal(mini.webApp, `https://example.com/products/${ID}`);
  assert.match(card.text, /စျေးနှုန်း/);
  assert.match(card.text, /ပစ္စည်းရှိသည်/);
});

// ── Variants ────────────────────────────────────────────────────────────────

const withVariants = (extra = {}) => product({
  variants: [
    { variantId: 'big-pack-2027', name: '706 Diamonds', price: 40000, originalPrice: 50000, stockCount: 5, status: 'active', sortOrder: 2 },
    { variantId: 'small', name: '86 Diamonds', price: 5000, stockCount: -1, status: 'active', sortOrder: 1 },
    { variantId: 'gone', name: 'Gone Pack', price: 9000, stockCount: 0, status: 'active', sortOrder: 3 },
    { variantId: 'soon', name: 'Soon Pack', price: 9000, stockCount: -1, status: 'coming_soon', sortOrder: 4 },
    { variantId: 'secret', name: 'Hidden Pack', price: 1, stockCount: -1, status: 'hidden', sortOrder: 0 },
  ],
  ...extra,
});

test('visibleVariants: admin order, hidden excluded', () => {
  assert.deepEqual(bs.visibleVariants(withVariants()).map((v) => v.variantId),
    ['small', 'big-pack-2027', 'gone', 'soon']);
});

test('variant buttons: purchasable → bs:var, OOS/coming-soon blocked', () => {
  const card = bs.buildProductMessage(withVariants());
  const rows = card.buttonRows.flat();
  assert.equal(rows.length, 4);
  assert.match(rows[0].callback, new RegExp(`^bs:var:${ID}:[a-f0-9]{8}$`));
  assert.match(rows[0].text, /86 Diamonds · 5,000 KS/);
  assert.equal(rows[2].callback, 'shop_out_of_stock');
  assert.equal(rows[3].callback, 'shop_coming_soon');
  // No main-product buy button when variants exist: selection is required.
  assert.ok(!rows.some((b) => String(b.callback).startsWith('order_start')));
});

test('validateVariantSelection: ok / stale / OOS / coming-soon / hidden parent', () => {
  const p = withVariants();
  const ok = bs.validateVariantSelection(p, bs.variantHash('small'));
  assert.equal(ok.ok, true);
  assert.equal(ok.variant.variantId, 'small');

  assert.deepEqual(bs.validateVariantSelection(p, bs.variantHash('deleted')),
    { ok: false, reason: 'not_found' });
  assert.deepEqual(bs.validateVariantSelection(p, 'not-a-hash'),
    { ok: false, reason: 'not_found' });
  assert.equal(bs.validateVariantSelection(p, bs.variantHash('gone')).reason, 'out_of_stock');
  assert.equal(bs.validateVariantSelection(p, bs.variantHash('soon')).reason, 'coming_soon');
  assert.equal(bs.validateVariantSelection(p, bs.variantHash('secret')).reason, 'not_found');
  assert.equal(bs.validateVariantSelection(withVariants({ status: 'hidden' }), bs.variantHash('small')).ok, false);
  // Phase 6: parent stock 0 does not block a stocked variant (checkout parity).
  assert.equal(bs.validateVariantSelection(withVariants({ stockCount: 0 }), bs.variantHash('small')).ok, true);
});

// ── Callbacks ───────────────────────────────────────────────────────────────

test('callbacks: round-trip, compact (<64 bytes), malformed rejected', () => {
  const longVariant = { variantId: 'x'.repeat(64), name: 'Long', price: 1, stockCount: -1, status: 'active' };
  const payloads = [
    bs.classCallback('GAME'), bs.classCallback('DIGITAL'),
    bs.allCallback('GAME', 12), bs.catalogCallback('DIGITAL', ID, 9999),
    bs.variantCallback(ID, longVariant), bs.searchPageCallback(3),
    'bs:cancel', `product:${ID}`, `order_start:${ID}`,
  ];
  for (const payload of payloads) {
    assert.ok(bs.callbackBytes(payload) < 64, `${payload} is ${bs.callbackBytes(payload)} bytes`);
  }
  assert.deepEqual(bs.parseBotShopCallback('bs:cls:G'), { kind: 'class', productClass: 'GAME' });
  assert.deepEqual(bs.parseBotShopCallback('bs:all:D:2'), { kind: 'all', productClass: 'DIGITAL', page: 2 });
  assert.deepEqual(bs.parseBotShopCallback(`bs:cat:G:${ID}:3`),
    { kind: 'catalog', productClass: 'GAME', catalogId: ID, page: 3 });
  assert.equal(bs.parseBotShopCallback(bs.variantCallback(ID, longVariant)).kind, 'variant');
  assert.deepEqual(bs.parseBotShopCallback('bs:srch:4'), { kind: 'search', page: 4 });
  assert.deepEqual(bs.parseBotShopCallback('bs:cancel'), { kind: 'cancel' });

  for (const bad of ['', 'bs:', 'bs:cls:X', 'bs:cat:G:not-an-id:1', 'bs:var:xyz:12345678',
    'bs:var:' + ID + ':zzzz', 'bs:all:G', 'nav:home', null, undefined]) {
    assert.equal(bs.parseBotShopCallback(bad), null, `should reject: ${bad}`);
  }
  assert.equal(bs.classCallback('OTHER'), null);
  assert.equal(bs.catalogCallback('GAME', 'nope'), null);
});

// ── Mini App URLs ───────────────────────────────────────────────────────────

test('miniAppUrl: Phase 4 routes appended to existing base', () => {
  assert.equal(bs.miniAppUrl('https://example.com/', '/game'), 'https://example.com/game');
  assert.equal(bs.miniAppUrl('https://example.com', '/digital'), 'https://example.com/digital');
  assert.equal(bs.miniAppUrl('https://example.com/app/', '/search'), 'https://example.com/app/search');
  assert.equal(bs.miniAppProductUrl('https://example.com/', ID), `https://example.com/products/${ID}`);
  assert.equal(bs.miniAppProductUrl('https://example.com/', 'bad-id'), null);
  assert.equal(bs.miniAppUrl('javascript:alert(1)', '/game'), null);
});

test('resolveMiniAppBaseUrl: DB override wins, then env, then default', () => {
  const saved = process.env.MINI_APP_URL;
  try {
    delete process.env.MINI_APP_URL;
    assert.equal(bs.resolveMiniAppBaseUrl({ miniAppButtonUrl: 'https://db.example/' }), 'https://db.example/');
    process.env.MINI_APP_URL = 'https://env.example/';
    assert.equal(bs.resolveMiniAppBaseUrl({}), 'https://env.example/');
    assert.equal(bs.resolveMiniAppBaseUrl({ miniAppButtonUrl: 'https://db.example/' }), 'https://db.example/');
    delete process.env.MINI_APP_URL;
    delete process.env.REPLIT_DOMAINS;
    assert.equal(bs.resolveMiniAppBaseUrl({}), bs.DEFAULT_MINI_APP_URL);
  } finally {
    if (saved === undefined) delete process.env.MINI_APP_URL;
    else process.env.MINI_APP_URL = saved;
  }
});

// ── Search helpers ──────────────────────────────────────────────────────────

test('search: normalize, cancel words, Burmese + English matching', () => {
  assert.equal(bs.normalizeQuery('  mlbb   diamonds '), 'mlbb diamonds');
  assert.equal(bs.normalizeQuery('x'.repeat(200)).length, bs.MAX_QUERY_LENGTH);
  assert.equal(bs.isCancelText('cancel'), true);
  assert.equal(bs.isCancelText('ပယ်ဖျက်'), true);
  assert.equal(bs.isCancelText('mlbb'), false);

  const p = product({ name: 'ChatGPT Plus', category: 'AI Tools', brand: 'OpenAI', tags: ['gpt'] });
  assert.equal(bs.matchesQuery(p, 'chatgpt'), true);
  assert.equal(bs.matchesQuery(p, 'OPENAI'), true);
  assert.equal(bs.matchesQuery(p, 'gpt'), true);
  assert.equal(bs.matchesQuery(p, 'spotify'), false);
  const mm = product({ name: 'ဂိမ်း Diamond ထုပ်ပိုး' });
  assert.equal(bs.matchesQuery(mm, 'ဂိမ်း'), true);
});

test('searchFilter: regex escaped, hidden/inactive excluded', () => {
  const filter = bs.searchFilter('a+b (test) [x]');
  assert.equal(filter.isActive, true);
  assert.deepEqual(filter.status, { $nin: ['hidden'] });
  assert.equal(filter.$or[0].name.$regex, 'a\\+b \\(test\\) \\[x\\]');
  assert.equal(filter.$or[0].name.$options, 'i');
  // Escaped pattern matches literally, not as regex syntax.
  assert.ok(new RegExp(filter.$or[0].name.$regex, 'i').test('A+B (test) [x] pack'));
});

test('productListLabel: availability icon + real price', () => {
  assert.match(bs.productListLabel(product()), /^✅ MLBB Diamonds · 10,000 KS$/);
  assert.match(bs.productListLabel(product({ stockCount: 0 })), /^📦/);
  assert.match(bs.productListLabel(product({ status: 'coming_soon' })), /^🔜/);
});
