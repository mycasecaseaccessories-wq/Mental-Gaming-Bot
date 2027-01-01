/**
 * Shop command — registers all navigation folders and wires /shop entry.
 */

const { Markup, Input } = require('telegraf');
const Nav = require('../services/NavigationService');
const Product = require('../models/Product');
const Catalog = require('../models/Catalog');
const CacheService = require('../services/CacheService');
const { loadingMessage, resolveMessage, deleteRef } = require('../utils/animations');
const { buildMessage, price, truncate } = require('../utils/ui');
const { t } = require('../utils/i18n');

// Product button presentation only. Admin-defined emoji takes priority;
// otherwise a safe automatic fallback is selected from the product name.
function productLogo(product = {}) {
  const custom = String(product.emoji || '').trim();
  if (custom) return custom;

  const n = String(product.name || '').toLowerCase();
  const logos = [
    [/mobile legends|mlbb/, '🎮'], [/pubg/, '🔫'], [/free fire|freefire/, '🔥'],
    [/chatgpt|openai/, '🤖'], [/claude/, '🧠'], [/gemini/, '✨'],
    [/spotify/, '🎵'], [/apple music/, '🎧'], [/youtube/, '▶️'],
    [/netflix/, '🎬'], [/disney/, '🏰'], [/prime video|amazon prime/, '📺'],
    [/canva/, '🎨'], [/capcut/, '✂️'], [/telegram/, '✈️'],
    [/facebook/, '📘'], [/instagram/, '📸'], [/tiktok/, '🎶'],
    [/discord/, '💬'], [/steam/, '🎮'], [/playstation|psn/, '🎮'], [/xbox/, '🎮'],
  ];
  return logos.find(([pattern]) => pattern.test(n))?.[1] || '📦';
}

const BLOCKED_STATUSES = ['out_of_stock', 'coming_soon', 'hidden'];

function isInStock(product = {}) {
  if (BLOCKED_STATUSES.includes(product.status)) return false;
  return product.stockCount === -1 || Number(product.stockCount) > 0;
}

// Flash-aware effective price, mirroring the API rule: a flash price counts
// only when 0 < flash < finalPrice and now is inside the flash window.
// Works on lean docs (no getEffectivePrice method) and mongoose docs alike.
function effectivePrice(product = {}, now = new Date()) {
  const finalPrice = Number(product.finalPrice) || 0;
  const flash = Number(product.flashSalePrice);
  const start = product.flashSaleStart ? new Date(product.flashSaleStart) : null;
  const end = product.flashSaleEnd ? new Date(product.flashSaleEnd) : null;
  const isFlashSale = flash > 0 && flash < finalPrice
    && start && end && !Number.isNaN(start.getTime()) && !Number.isNaN(end.getTime())
    && now >= start && now <= end;
  return { price: isFlashSale ? flash : finalPrice, isFlashSale: Boolean(isFlashSale) };
}

// ── Category folder view: pagination + sort + filter ─────────────────────────
// Folder id: `cat:<catalogId>` (legacy) or
// `cat:<catalogId>:p<page>:<sort>:<filter>`.
const CAT_SORTS = ['default', 'price_asc', 'price_desc', 'name'];
const CAT_FILTERS = ['all', 'instock'];
const CAT_PAGE_SIZE = 20;
const SORT_LABELS = { default: 'Default', price_asc: 'Price ↑', price_desc: 'Price ↓', name: 'Name' };

function parseCatFolder(folderId) {
  const parts = String(folderId || '').split(':');
  if (parts[0] !== 'cat' || !parts[1]) return null;
  const pageMatch = /^p(\d+)$/.exec(parts[2] || '');
  const page = pageMatch ? Math.max(1, parseInt(pageMatch[1], 10) || 1) : 1;
  return {
    catId: parts[1],
    page,
    sort: CAT_SORTS.includes(parts[3]) ? parts[3] : 'default',
    filter: CAT_FILTERS.includes(parts[4]) ? parts[4] : 'all',
  };
}

function buildCatFolder(catId, page = 1, sort = 'default', filter = 'all') {
  return `cat:${catId}:p${Math.max(1, page)}:${CAT_SORTS.includes(sort) ? sort : 'default'}:${CAT_FILTERS.includes(filter) ? filter : 'all'}`;
}

// Pure view computation: filter → sort (out-of-stock always last) → paginate.
function applyCatalogView(products, { sort = 'default', filter = 'all', page = 1, pageSize = CAT_PAGE_SIZE } = {}) {
  const safeSort = CAT_SORTS.includes(sort) ? sort : 'default';
  const safeFilter = CAT_FILTERS.includes(filter) ? filter : 'all';
  const size = Math.max(1, Math.floor(pageSize) || CAT_PAGE_SIZE);
  let list = [...(products || [])];
  if (safeFilter === 'instock') list = list.filter(isInStock);
  list.sort((a, b) => {
    const stockDiff = Number(isInStock(b)) - Number(isInStock(a));
    if (stockDiff) return stockDiff;
    if (safeSort === 'price_asc') return effectivePrice(a).price - effectivePrice(b).price;
    if (safeSort === 'price_desc') return effectivePrice(b).price - effectivePrice(a).price;
    if (safeSort === 'name') return String(a.name || '').localeCompare(String(b.name || ''));
    return 0; // default: keep incoming (price) order, stable sort
  });
  const total = list.length;
  const totalPages = Math.max(1, Math.ceil(total / size));
  const safePage = Math.min(Math.max(1, Math.floor(page) || 1), totalPages);
  return {
    items: list.slice((safePage - 1) * size, safePage * size),
    total,
    totalPages,
    page: safePage,
    pageSize: size,
    sort: safeSort,
    filter: safeFilter,
  };
}

function telegramPhotoInput(imageUrl) {
  const value = String(imageUrl || '').trim();
  if (/^https?:\/\//i.test(value)) return Input.fromURL(value);
  return { source: value };
}

// Categories with at most this many products use 1-column product buttons
// (full name + price readable); larger categories use 2 columns to limit scroll.
const SINGLE_COLUMN_MAX_PRODUCTS = 6;

function productButtonLabel(product, columns = 2) {
  // Name + price so customers see the price without opening every product.
  // Keep the whole label short enough for Telegram inline buttons; a
  // 1-column button is roughly twice as wide, so allow a longer name.
  const eff = effectivePrice(product);
  const priceLabel = eff.price
    ? ` · ${eff.isFlashSale ? '🔥' : ''}${Number(eff.price).toLocaleString()} Ks`
    : '';
  const totalBudget = columns === 1 ? 56 : 34;
  const nameBudget = Math.max(8, totalBudget - priceLabel.length);
  return `${productLogo(product)} ${truncate(product.name, nameBudget)}${priceLabel}`;
}

// In-stock first, out-of-stock last; stable within each group.
function sortInStockFirst(products) {
  return [...products].sort((a, b) => Number(isInStock(b)) - Number(isInStock(a)));
}

// Telegram Bot API supports native button styles: primary (blue),
// success (green) and danger (red). Telegraf 4.16 doesn't expose a helper
// yet, but it forwards this field to Telegram unchanged.
function withStyle(button, style) {
  if (button && style) button.style = style;
  return button;
}

function backRow() {
  return [
    withStyle(Markup.button.callback('🔙 Back', 'nav:back'), 'danger'),
    Markup.button.callback('🏠 ပင်မ Menu', 'nav:home'),
  ];
}

const { mainMenuKeyboardFor } = require('../utils/keyboard');

Nav.register({
  id: 'main',
  title: 'Main Menu',
  build: async (ctx, theme) => {
    const name = ctx.from?.first_name || 'there';
    const balanceKS   = ctx.user?.balanceKS   || 0;
    const balanceCoin = ctx.user?.balanceCoin  || 0;
    const tier        = ctx.user?.membershipTier || 'Silver';

    const text = buildMessage(theme, [
      {
        title: `Mental Gaming Store`,
        lines: [
          `${theme.emoji.user} Welcome, ${theme.format.bold(name)}!`,
          `${theme.emoji.money} Balance: ${theme.format.code(price(balanceKS))}`,
          `${theme.emoji.coin} Coins: ${theme.format.code(balanceCoin.toLocaleString() + ' MC')}`,
          `${theme.emoji.star} Tier: ${tier}`,
        ],
      },
      { title: null, lines: ['_Tap a button below to continue._'] },
    ]);

    // Reply keyboard (persistent buttons) — no inline buttons on the main menu
    return { text, keyboard: await mainMenuKeyboardFor(ctx) };
  },
});

// Load active catalogs and determine which subtrees contain at least one product.
// Products match a catalog by catalogId OR by legacy category name.
async function loadShopTree() {
  const catalogs = await Catalog.find({ isActive: true }).sort({ sortOrder: 1, name: 1 }).lean();

  const children = new Map(); // parentId(str) → [catalog]
  for (const c of catalogs) {
    if (c.parentCategory) {
      const pid = String(c.parentCategory);
      if (!children.has(pid)) children.set(pid, []);
      children.get(pid).push(c);
    }
  }

  const directCount = new Map();
  await Promise.all(catalogs.map(async (c) => {
    const n = await Product.countDocuments({
      isActive: true,
      $or: [
        { catalogId: c._id },
        { catalogId: { $in: [null, undefined] }, category: c.name },
      ],
    });
    directCount.set(String(c._id), n);
  }));

  const subtreeCache = new Map();
  function subtreeHasProducts(idStr) {
    if (subtreeCache.has(idStr)) return subtreeCache.get(idStr);
    let has = (directCount.get(idStr) || 0) > 0;
    if (!has) has = (children.get(idStr) || []).some((k) => subtreeHasProducts(String(k._id)));
    subtreeCache.set(idStr, has);
    return has;
  }

  return { catalogs, children, subtreeHasProducts };
}

Nav.register({
  id: 'shop',
  title: '🛒 Products',
  build: async (ctx, theme) => {
    const { catalogs, subtreeHasProducts } = await loadShopTree();
    const roots = catalogs.filter((c) => !c.parentCategory && subtreeHasProducts(String(c._id)));

    if (!roots.length) {
      const text = buildMessage(theme, [{
        title: t(ctx, 'shop.title'),
        lines: [`${theme.emoji.warning} ${t(ctx, 'shop.no_products')}`],
      }]);
      return {
        text,
        keyboard: Markup.inlineKeyboard([
          [Markup.button.callback(t(ctx, 'shop.search'), 'shop_search')],
          backRow(),
        ]),
      };
    }

    const text = buildMessage(theme, [
      {
        title: t(ctx, 'shop.title'),
        lines: [
          `${theme.emoji.bullet} ${t(ctx, 'shop.browse')}`,
          `${theme.emoji.bullet} ${t(ctx, 'shop.prices_ks')}`,
        ],
      },
    ]);

    const rows = Nav.buildRows(roots.map((c) => Nav.folderButton(`${c.emoji || '📁'} ${c.name}`, `cat:${c._id}`)), 2);
    const keyboard = Markup.inlineKeyboard([
      ...rows,
      [Markup.button.callback(t(ctx, 'shop.search'), 'shop_search')],
      backRow(),
    ]);

    return { text, keyboard };
  },
});

// Dynamic catalog view — handles any catalog (root or sub-catalog), any depth.
// folderId format: `cat:<catalogId>` or `cat:<catalogId>:p<page>:<sort>:<filter>`
Nav.registerDynamic({
  match: (id) => id.startsWith('cat:'),
  build: async (ctx, theme, folderId) => {
    const parsed = parseCatFolder(folderId) || { catId: '', page: 1, sort: 'default', filter: 'all' };
    const { catId, sort, filter } = parsed;

    let cat = null;
    try {
      cat = await Catalog.findOne({ _id: catId, isActive: true }).lean();
    } catch (_) {
      cat = null;
    }
    if (!cat) {
      return {
        text: buildMessage(theme, [{ title: '🛒 Products', lines: [`${theme.emoji.warning} ${t(ctx, 'shop.no_products')}`] }]),
        keyboard: Markup.inlineKeyboard([backRow()]),
      };
    }

    const title = `${cat.emoji || '📁'} ${cat.name}`;
    const { children, subtreeHasProducts } = await loadShopTree();
    const subCatalogs = (children.get(String(cat._id)) || []).filter((k) => subtreeHasProducts(String(k._id)));
    const products = await CacheService.getCachedCatalogProducts(cat._id, cat.name);

    if (!subCatalogs.length && !products.length) {
      return {
        text: buildMessage(theme, [{ title, lines: [`${theme.emoji.warning} ${t(ctx, 'shop.no_products')}`] }]),
        keyboard: Markup.inlineKeyboard([backRow()]),
      };
    }

    const view = applyCatalogView(products, { sort, filter, page: parsed.page, pageSize: CAT_PAGE_SIZE });

    // Sub-catalogs only on page 1 so later pages stay product-focused.
    const subRows = view.page === 1
      ? Nav.buildRows(subCatalogs.map((k) => Nav.folderButton(`${k.emoji || '📁'} ${k.name}`, `cat:${k._id}`)), 2)
      : [];
    const columns = view.items.length <= SINGLE_COLUMN_MAX_PRODUCTS ? 1 : 2;
    const productButtons = view.items.map((p) =>
      withStyle(
        Markup.button.callback(productButtonLabel(p, columns), `product:${p._id}`),
        isInStock(p) ? 'success' : 'danger'
      )
    );
    const prodRows = Nav.buildRows(productButtons, columns);

    const controlRows = [];
    if (products.length) {
      const nextSort = CAT_SORTS[(CAT_SORTS.indexOf(sort) + 1) % CAT_SORTS.length];
      controlRows.push([
        Markup.button.callback(
          filter === 'instock' ? '✅ In stock only' : '○ In stock only',
          `nav:go:${buildCatFolder(cat._id, 1, sort, filter === 'instock' ? 'all' : 'instock')}`
        ),
        Markup.button.callback(
          `⇅ Sort: ${SORT_LABELS[sort]}`,
          `nav:go:${buildCatFolder(cat._id, 1, nextSort, filter)}`
        ),
      ]);
    }

    const pageRows = [];
    if (view.totalPages > 1) {
      const row = [];
      if (view.page > 1) row.push(Markup.button.callback('⬅ Prev', `nav:go:${buildCatFolder(cat._id, view.page - 1, sort, filter)}`));
      row.push(Markup.button.callback(`Page ${view.page}/${view.totalPages}`, `nav:go:${buildCatFolder(cat._id, view.page, sort, filter)}`));
      if (view.page < view.totalPages) row.push(Markup.button.callback('Next ➡', `nav:go:${buildCatFolder(cat._id, view.page + 1, sort, filter)}`));
      pageRows.push(row);
    }

    const lines = [];
    if (cat.description) lines.push(cat.description, '');
    if (products.length) {
      lines.push(`${theme.emoji.bullet} ${view.total} ${t(ctx, 'shop.packages_available')}${filter === 'instock' ? ' (in stock only)' : ''}`);
      if (view.totalPages > 1) lines.push(`${theme.emoji.bullet} Page ${view.page}/${view.totalPages}`);
      lines.push(view.items.length
        ? `${theme.emoji.bullet} ${t(ctx, 'shop.tap_to_order')}`
        : `${theme.emoji.warning} ${t(ctx, 'shop.no_products')}`);
    } else {
      lines.push(`${theme.emoji.bullet} ${t(ctx, 'shop.select_package')}:`);
    }

    const text = buildMessage(theme, [{ title, lines }]);
    return { text, keyboard: Markup.inlineKeyboard([...subRows, ...controlRows, ...prodRows, ...pageRows, backRow()]) };
  },
});

function registerShop(bot) {
  // Compact announcement category button → open the full category inside the bot.
  // This reuses the existing shop/catalog renderer, so stock, product details,
  // pagination/navigation and checkout remain on the established path.
  bot.action(/^announce_cat:([a-f0-9]{24})$/i, async (ctx) => {
    await ctx.answerCbQuery();
    Nav.clearHistory(ctx);
    await Nav.navigate(ctx, `cat:${ctx.match[1]}`);
  });

  // Store hub → Shop entry
  bot.action('store_shop', async (ctx) => {
    await ctx.answerCbQuery();
    Nav.clearHistory(ctx);
    await Nav.navigate(ctx, 'shop');
  });

  // Onboarding completion → "Open Shop" button (global: scene is already left)
  bot.action('onboard_goto_shop', async (ctx) => {
    await ctx.answerCbQuery();
    Nav.clearHistory(ctx);
    await Nav.navigate(ctx, 'shop');
  });

  bot.command('shop', async (ctx) => {
    Nav.clearHistory(ctx);
    await Nav.navigate(ctx, 'shop');
  });

  bot.hears(['🛒 Shop', '🛒 ဈေးဝယ်'], async (ctx) => {
    Nav.clearHistory(ctx);
    await Nav.navigate(ctx, 'shop');
  });

  bot.command('menu', async (ctx) => {
    Nav.clearHistory(ctx);
    await Nav.navigate(ctx, 'main');
  });

  bot.action('shop_out_of_stock', async (ctx) => {
    await ctx.answerCbQuery('This product is currently out of stock.', { show_alert: true });
  });

  bot.action('shop_coming_soon', async (ctx) => {
    await ctx.answerCbQuery('🔜 Coming soon — this product is not orderable yet.', { show_alert: true });
  });

  bot.action(/^product:([a-f0-9]{24})$/i, async (ctx) => {
    await ctx.answerCbQuery();
    const productId = ctx.match[1];
    const ref = await loadingMessage(ctx, '⌛ Loading product\\.\\.\\.');
    // Keep these outside the try block: image delivery can fail for one product,
    // but the text card and Buy Now keyboard must still be available in catch.
    let product = null;
    let text = null;
    let productKeyboard = null;

    try {
      product = await Product.findById(productId).catch(() => null);
      if (!product || !product.isActive || product.status === 'hidden') return resolveMessage(ctx, ref, t(ctx, 'shop.product_not_found'),
        Markup.inlineKeyboard([Nav.backHomeRow('nav:go:shop', '🛒 Shop')]));

      const theme = require('../services/ThemeService').getTheme(ctx.user);
      const stockLabel = product.stockCount === -1
        ? t(ctx, 'shop.stock_unlimited')
        : `${product.stockCount} ${t(ctx, 'shop.stock_left')}`;

      text = buildMessage(theme, [{
        title: product.name,
        lines: [
          `${theme.emoji.folder} ${t(ctx, 'shop.category')}: ${product.category}`,
          `🌍 ${t(ctx, 'shop.region')}: ${product.region}`,
          `${theme.emoji.money} ${t(ctx, 'shop.price')}: ${(() => { const eff = effectivePrice(product); return eff.isFlashSale ? `~~${price(product.finalPrice)}~~ → ${theme.format.bold(price(eff.price))} 🔥` : theme.format.bold(price(product.finalPrice)); })()}`,
          `📦 ${t(ctx, 'shop.stock')}: ${stockLabel}`,
          product.planDuration ? `🗓 Duration: ${product.planDuration}` : null,
          product.accountSource ? `👤 Account: ${product.accountSource}` : null,
          product.accountType ? `📌 Plan: ${product.accountType}` : null,
          product.warrantyNote ? `🛡 Warranty: ${product.warrantyNote}` : (product.warrantyDays > 0 ? `🛡 Warranty: ${product.warrantyDays} days` : null),
          product.waitingTime ? `⏱ Waiting time: ${product.waitingTime}` : null,
          product.description ? `\\n📝 ${product.description}` : null,
        ],
      }]);

      const botUsername = ctx.botInfo?.username;
      const shareUrl = botUsername
        ? `https://t.me/share/url?url=${encodeURIComponent(`https://t.me/${botUsername}?start=product_${product._id}`)}&text=${encodeURIComponent(`🎮 ${product.name} — Mental Gaming Store`)}`
        : null;
      const inStock = isInStock(product);
      const orderButton = product.status === 'coming_soon'
        ? withStyle(Markup.button.callback('🔜 Coming Soon', 'shop_coming_soon'), 'primary')
        : inStock
          ? withStyle(Markup.button.callback(t(ctx, 'shop.order_now'), `order_start:${product._id}`), 'success')
          : withStyle(Markup.button.callback('📦 Out of Stock', 'shop_out_of_stock'), 'danger');

      // Product cards return explicitly to the shop/category folder.
      const history = ctx.session?.nav?.history || [];
      const currentFolder = history[history.length - 1];
      const shopReturnFolder = currentFolder === 'shop' || String(currentFolder || '').startsWith('cat:')
        ? currentFolder
        : 'shop';
      const productBackRow = [
        withStyle(Markup.button.callback('🔙 Back', `nav:go:${shopReturnFolder}`), 'danger'),
        Markup.button.callback('🏠 ပင်မ Menu', 'nav:home'),
      ];
      productKeyboard = Markup.inlineKeyboard([
        [orderButton],
        ...(shareUrl ? [[withStyle(Markup.button.url('📤 Share', shareUrl), 'primary')]] : []),
        productBackRow,
      ]);

      if (product.imageUrl) {
        await deleteRef(ctx, ref);
        try {
          return await ctx.replyWithPhoto(
            telegramPhotoInput(product.imageUrl),
            { caption: text, parse_mode: 'Markdown', ...productKeyboard }
          );
        } catch (photoErr) {
          // Telegram file URLs can expire; retain the product card and buttons.
          console.error(`[Shop] Product image failed for ${product._id}:`, photoErr.message);
        }
      }
      await resolveMessage(ctx, ref, text, productKeyboard);
    } catch (err) {
      console.error(`[Shop] Product detail failed for ${product?._id || productId}:`, err.message);
      try {
        if (text && productKeyboard) {
          await resolveMessage(ctx, ref, text, productKeyboard);
        } else {
          await resolveMessage(ctx, ref, `❌ Unable to load this product right now. Please try again.`);
        }
      } catch (fallbackErr) {
        console.error('[Shop] Product detail fallback failed:', fallbackErr.message);
      }
    }
  });
};

// Pure helpers exported for tests (registerShop remains the default export).
registerShop.helpers = {
  isInStock,
  effectivePrice,
  parseCatFolder,
  buildCatFolder,
  applyCatalogView,
  productButtonLabel,
  CAT_SORTS,
  CAT_FILTERS,
  CAT_PAGE_SIZE,
};
Object.assign(registerShop, registerShop.helpers);
module.exports = registerShop;
