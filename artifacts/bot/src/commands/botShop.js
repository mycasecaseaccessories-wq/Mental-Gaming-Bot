/**
 * Phase 5 Telegram Bot Shop — Game / Digital navigation + variant selection.
 *
 * Navigation: productClass (GAME/DIGITAL) → catalog / subcategory →
 * product list (admin sortOrder, paginated) → existing `product:<id>`
 * detail card (shop.js, now variant-aware) → variant selection here →
 * EXISTING checkout (order_scene, same entry `order_start:<id>` uses).
 * No checkout logic is duplicated here.
 *
 * Variant handoff: on a valid variant tap we set, mirroring
 * `order_start` in orders.js,
 *   ctx.session.orderProductId        = product id (string)
 *   ctx.session.orderProduct          = null
 * plus the selection order_scene/OrderService consume when pricing and
 * creating the order (variant price + variant stock, Phase 5 backend):
 *   ctx.session.orderVariantId        = stable variantId
 *   ctx.session.orderVariantProductId = product id the variant belongs to
 *   ctx.session.orderVariantName      = display name snapshot
 *   ctx.session.orderVariantPrice     = variant price snapshot (KS)
 * order_scene ignores/clears the variant keys when
 * orderVariantProductId !== orderProductId (stale selection from an
 * abandoned flow) and OrderService re-validates variant stock/price
 * server-side at commit time.
 *
 * Duplicate taps are already dropped by middlewares/callbackGuard;
 * stale/malformed callbacks get a friendly bilingual reply here and the
 * global unknown-callback fallback covers anything else.
 */

const { Markup } = require('telegraf');
const Product = require('../models/Product');
const Catalog = require('../models/Catalog');
const SystemStatus = require('../models/SystemStatus');
const Nav = require('../services/NavigationService');
const {
  CLASSES, PAGE_SIZE, escapeHtml, isVisible, sortProducts, paginate,
  paginationRow, productListLabel, classCallback, allCallback,
  catalogCallback, parseBotShopCallback, validateVariantSelection,
  resolveMiniAppBaseUrl, miniAppUrl,
} = require('../utils/botShop');

const VISIBLE = { isActive: true, status: { $nin: ['hidden'] } };
const FETCH_LIMIT = 500; // list views paginate in memory; shop-scale bound

function lang(ctx) {
  return ctx.user?.language === 'mm' ? 'mm' : 'en';
}

function classTitle(productClass, ctx) {
  const cls = CLASSES[productClass];
  return lang(ctx) === 'mm'
    ? `${cls.emoji} ${cls.labelMm} (${cls.labelEn})`
    : `${cls.emoji} ${cls.labelEn}`;
}

function homeRow() {
  return [Markup.button.callback('🏠 ပင်မ Menu', 'nav:home')];
}

function backHomeRow(backCallback, backLabel = '🔙 Back / နောက်သို့') {
  return [
    Markup.button.callback(backLabel, backCallback),
    Markup.button.callback('🏠 ပင်မ Menu', 'nav:home'),
  ];
}

function specRows(rows) {
  return rows.filter(Boolean).map((row) => row.map((b) => {
    if (b.webApp) return Markup.button.webApp(b.text, b.webApp);
    if (b.url) return Markup.button.url(b.text, b.url);
    const btn = Markup.button.callback(b.text, b.callback);
    if (b.style) btn.style = b.style;
    return btn;
  }));
}

async function miniAppButton(ctx, route, label) {
  try {
    const status = await SystemStatus.get();
    if (status?.miniAppButtonEnabled === false) return null;
    const url = miniAppUrl(resolveMiniAppBaseUrl(status), route);
    return url ? [{ text: label, webApp: url }] : null;
  } catch (_) {
    return null;
  }
}

/** Edit the tapped message when possible; photo cards / stale messages
 *  fall back to a fresh reply so navigation never dead-ends. */
async function sendOrEdit(ctx, text, keyboard) {
  const extra = { parse_mode: 'HTML', ...keyboard };
  if (ctx.callbackQuery?.message && !ctx.callbackQuery.message.photo) {
    try {
      return await ctx.editMessageText(text, extra);
    } catch (err) {
      if (/message is not modified/i.test(err.message || '')) return null;
    }
  }
  return ctx.reply(text, extra);
}

// ── Catalog tree helpers ────────────────────────────────────────────────────

async function loadCatalogs() {
  return Catalog.find({ isActive: true }).sort({ sortOrder: 1, name: 1 }).lean();
}

function childrenMap(catalogs) {
  const map = new Map();
  for (const c of catalogs) {
    if (!c.parentCategory) continue;
    const pid = String(c.parentCategory);
    if (!map.has(pid)) map.set(pid, []);
    map.get(pid).push(c);
  }
  return map;
}

function descendantCatalogs(catalog, children) {
  const out = [catalog];
  const queue = [catalog];
  while (queue.length) {
    const current = queue.shift();
    for (const kid of children.get(String(current._id)) || []) {
      out.push(kid);
      queue.push(kid);
    }
  }
  return out;
}

/** Products in these catalogs (by catalogId, or legacy category-name match
 *  for rows with no catalogId — same rule the existing shop tree uses). */
function catalogProductFilter(catalogList) {
  return {
    ...VISIBLE,
    $or: [
      { catalogId: { $in: catalogList.map((c) => c._id) } },
      { catalogId: { $in: [null, undefined] }, category: { $in: catalogList.map((c) => c.name) } },
    ],
  };
}

async function fetchProducts(filter) {
  const found = await Product.find(filter)
    .sort({ sortOrder: 1, name: 1 })
    .limit(FETCH_LIMIT)
    .lean();
  return sortProducts(found.filter(isVisible));
}

// ── Views ───────────────────────────────────────────────────────────────────

async function renderClassRoot(ctx, productClass) {
  const cls = CLASSES[productClass];
  const [catalogs, classCount] = await Promise.all([
    loadCatalogs(),
    Product.countDocuments({ ...VISIBLE, productClass }),
  ]);
  const children = childrenMap(catalogs);
  const roots = catalogs.filter((c) => !c.parentCategory && c.productClass === productClass);

  const rootRows = [];
  for (const root of roots) {
    const subtree = descendantCatalogs(root, children);
    // eslint-disable-next-line no-await-in-loop
    const count = await Product.countDocuments(catalogProductFilter(subtree));
    if (!count) continue;
    rootRows.push([{
      text: `${root.icon || root.emoji || '📁'} ${root.name} (${count})`,
      callback: catalogCallback(productClass, root._id, 1),
    }]);
  }

  // No classified catalogs yet but classified products exist → straight to
  // the product list instead of an empty menu.
  if (!rootRows.length && classCount > 0) return renderAllProducts(ctx, productClass, 1);

  const rows = [...rootRows];
  if (classCount > 0) {
    rows.push([{
      text: lang(ctx) === 'mm' ? `🛍 ပစ္စည်းအားလုံး (${classCount})` : `🛍 All ${cls.labelEn} (${classCount})`,
      callback: allCallback(productClass, 1),
    }]);
  }
  rows.push([{ text: '🔍 Search Products / ပစ္စည်းရှာရန်', callback: 'shop_search' }]);
  rows.push(await miniAppButton(ctx, cls.route, `🛍 Open Mini App — ${cls.labelEn}`));

  const lines = [`<b>${escapeHtml(classTitle(productClass, ctx))}</b>`, '━━━━━━━━━━━━━━━━━━━'];
  if (rootRows.length || classCount > 0) {
    lines.push(lang(ctx) === 'mm' ? 'အမျိုးအစား ရွေးပါ။' : 'Choose a category.');
  } else {
    lines.push(lang(ctx) === 'mm'
      ? 'ဒီအမျိုးအစားမှာ ပစ္စည်း မရှိသေးပါ။ Search ဖြင့် ရှာကြည့်ပါ။'
      : 'No products here yet. Try Search.');
  }
  return sendOrEdit(ctx, lines.join('\n'), Markup.inlineKeyboard([...specRows(rows), homeRow()]));
}

function productListRows(view) {
  return view.items.map((p) => [{ text: productListLabel(p), callback: `product:${p._id}` }]);
}

async function renderAllProducts(ctx, productClass, page) {
  const products = await fetchProducts({ ...VISIBLE, productClass });
  const view = paginate(products, page, PAGE_SIZE);
  const rows = [
    ...productListRows(view),
    paginationRow(view, (p) => allCallback(productClass, p)),
    [{ text: '🔍 Search Products / ပစ္စည်းရှာရန်', callback: 'shop_search' }],
    await miniAppButton(ctx, CLASSES[productClass].route, '🛍 Open Mini App'),
  ];
  const lines = [
    `<b>${escapeHtml(classTitle(productClass, ctx))}</b>`,
    '━━━━━━━━━━━━━━━━━━━',
    products.length
      ? `${view.total} product(s)${view.totalPages > 1 ? ` · Page ${view.page}/${view.totalPages}` : ''}`
      : (lang(ctx) === 'mm' ? 'ပစ္စည်း မရှိသေးပါ။' : 'No products available.'),
  ];
  return sendOrEdit(ctx, lines.join('\n'),
    Markup.inlineKeyboard([...specRows(rows), backHomeRow(classCallback(productClass))]));
}

async function renderCatalog(ctx, productClass, catalogId, page) {
  const catalogs = await loadCatalogs();
  const catalog = catalogs.find((c) => String(c._id) === String(catalogId));
  if (!catalog) {
    await ctx.answerCbQuery('⚠️ ဒီအမျိုးအစား မရှိတော့ပါ။ / This category is no longer available.', { show_alert: true }).catch(() => {});
    return renderClassRoot(ctx, productClass);
  }
  const children = childrenMap(catalogs);
  const subtree = descendantCatalogs(catalog, children);
  const products = await fetchProducts(catalogProductFilter(subtree));
  const view = paginate(products, page, PAGE_SIZE);

  const subRows = [];
  if (view.page === 1) {
    for (const kid of children.get(String(catalog._id)) || []) {
      // eslint-disable-next-line no-await-in-loop
      const count = await Product.countDocuments(catalogProductFilter(descendantCatalogs(kid, children)));
      if (count) {
        subRows.push([{
          text: `${kid.icon || kid.emoji || '📁'} ${kid.name} (${count})`,
          callback: catalogCallback(productClass, kid._id, 1),
        }]);
      }
    }
  }

  const rows = [
    ...subRows,
    ...productListRows(view),
    paginationRow(view, (p) => catalogCallback(productClass, catalog._id, p)),
    [{ text: '🔍 Search Products / ပစ္စည်းရှာရန်', callback: 'shop_search' }],
    await miniAppButton(ctx, CLASSES[productClass].route, '🛍 Open Mini App'),
  ];
  const lines = [
    `<b>${escapeHtml(`${catalog.icon || catalog.emoji || '📁'} ${catalog.name}`)}</b>`,
    '━━━━━━━━━━━━━━━━━━━',
  ];
  if (catalog.description) lines.push(escapeHtml(catalog.description));
  lines.push(products.length
    ? `${view.total} product(s)${view.totalPages > 1 ? ` · Page ${view.page}/${view.totalPages}` : ''}`
    : (lang(ctx) === 'mm' ? 'ပစ္စည်း မရှိသေးပါ။' : 'No products available.'));

  const backCallback = catalog.parentCategory
    ? catalogCallback(productClass, catalog.parentCategory, 1)
    : classCallback(productClass);
  return sendOrEdit(ctx, lines.join('\n'),
    Markup.inlineKeyboard([...specRows(rows), backHomeRow(backCallback)]));
}

// ── Variant selection → existing checkout ───────────────────────────────────

async function handleVariant(ctx, { productId, variantHash }) {
  const product = await Product.findById(productId).lean().catch(() => null);
  const result = validateVariantSelection(product, variantHash);
  if (!result.ok) {
    const message = result.reason === 'coming_soon'
      ? '🔜 Coming soon — မကြာမီလာမည်။'
      : result.reason === 'out_of_stock'
        ? '📦 Out of stock — ပစ္စည်းကုန်နေသည်။'
        : '⚠️ ဒီ variant မရရှိနိုင်တော့ပါ။ ပြန်ရွေးပါ။ / This variant is no longer available.';
    return ctx.answerCbQuery(message, { show_alert: true }).catch(() => {});
  }
  await ctx.answerCbQuery();
  if (!ctx.session) ctx.session = {};
  // Same session entry `order_start:<id>` sets, plus the variant selection
  // documented at the top of this file for the backend phase.
  ctx.session.orderProductId = String(product._id);
  ctx.session.orderProduct = null;
  ctx.session.orderVariantId = result.variant.variantId;
  ctx.session.orderVariantProductId = String(product._id);
  ctx.session.orderVariantName = result.variant.name;
  ctx.session.orderVariantPrice = Number(result.variant.price) || 0;
  return ctx.scene.enter('order_scene');
}

// ── Registration ────────────────────────────────────────────────────────────

module.exports = function registerBotShop(bot) {
  bot.hears(['🎮 Game Products', '🎮 ဂိမ်းပစ္စည်းများ'], async (ctx) => {
    Nav.clearHistory(ctx);
    await renderClassRoot(ctx, 'GAME');
  });

  bot.hears(['💻 Digital Products', '💻 Digital ပစ္စည်းများ'], async (ctx) => {
    Nav.clearHistory(ctx);
    await renderClassRoot(ctx, 'DIGITAL');
  });

  bot.command('game', async (ctx) => {
    Nav.clearHistory(ctx);
    await renderClassRoot(ctx, 'GAME');
  });

  bot.command('digital', async (ctx) => {
    Nav.clearHistory(ctx);
    await renderClassRoot(ctx, 'DIGITAL');
  });

  // One handler for every bs:* payload; parseBotShopCallback rejects
  // malformed/stale shapes, which get a friendly reply instead of a crash.
  bot.action(/^bs:/, async (ctx, next) => {
    const parsed = parseBotShopCallback(ctx.callbackQuery?.data);
    if (parsed && (parsed.kind === 'cancel' || parsed.kind === 'search')) {
      return next(); // bs:cancel / bs:srch belong to search.js
    }
    if (!parsed) {
      await ctx.answerCbQuery('⚠️ ဒီ button က သက်တမ်းကုန်သွားပါပြီ။ /start နှိပ်ပါ။', { show_alert: true }).catch(() => {});
      return undefined;
    }
    if (parsed.kind === 'variant') return handleVariant(ctx, parsed);
    await ctx.answerCbQuery().catch(() => {});
    if (parsed.kind === 'class') return renderClassRoot(ctx, parsed.productClass);
    if (parsed.kind === 'all') return renderAllProducts(ctx, parsed.productClass, parsed.page);
    if (parsed.kind === 'catalog') return renderCatalog(ctx, parsed.productClass, parsed.catalogId, parsed.page);
    return undefined;
  });
};
