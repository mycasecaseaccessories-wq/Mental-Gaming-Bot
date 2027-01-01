/**
 * Product search — /search <keyword> plus the 🔍 Search button in /shop.
 * Mirrors the mini-app search bar: case-insensitive match on product name,
 * excluding hidden/inactive products. Results reuse the `product:<id>` action
 * registered in shop.js so tapping a result opens the normal product card.
 */

const { Markup } = require('telegraf');
const Product = require('../models/Product');
const ThemeService = require('../services/ThemeService');
const { buildMessage, price, truncate } = require('../utils/ui');
const { t } = require('../utils/i18n');
const Nav = require('../services/NavigationService');

const MAX_RESULTS = 20;
const MAX_QUERY_LENGTH = 80;
// Fetch extra candidates so in-stock-first sorting isn't limited to the
// cheapest 20 before reordering.
const FETCH_LIMIT = 100;

function escapeRegex(str) {
  return str.replace(/[.*+?^${}()|[\]\\]/g, '\\$&');
}

function isOrderable(p = {}) {
  if (['out_of_stock', 'coming_soon', 'hidden'].includes(p.status)) return false;
  return p.stockCount === -1 || Number(p.stockCount) > 0;
}

// Flash-aware price for lean docs (no getEffectivePrice method): flash counts
// only when 0 < flash < finalPrice and now is inside the flash window.
function effectivePrice(p = {}, now = new Date()) {
  const finalPrice = Number(p.finalPrice) || 0;
  const flash = Number(p.flashSalePrice);
  const start = p.flashSaleStart ? new Date(p.flashSaleStart) : null;
  const end = p.flashSaleEnd ? new Date(p.flashSaleEnd) : null;
  const isFlashSale = flash > 0 && flash < finalPrice
    && start && end && !Number.isNaN(start.getTime()) && !Number.isNaN(end.getTime())
    && now >= start && now <= end;
  return { price: isFlashSale ? flash : finalPrice, isFlashSale: Boolean(isFlashSale) };
}

async function runSearch(ctx, rawQuery) {
  const theme = ThemeService.getTheme(ctx.user);
  const q = (rawQuery || '').trim().slice(0, MAX_QUERY_LENGTH);

  if (q.length < 2) {
    return ctx.reply(
      buildMessage(theme, [{
        title: t(ctx, 'shop.search_title'),
        lines: [`${theme.emoji.warning} ${t(ctx, 'shop.search_too_short')}`],
      }]),
      { parse_mode: 'Markdown', ...Markup.inlineKeyboard([Nav.backHomeRow('nav:go:shop', '🛒 Shop')]) },
    );
  }

  const regex = { $regex: escapeRegex(q), $options: 'i' };
  const found = await Product.find({
    $or: [{ name: regex }, { category: regex }],
    isActive: true,
    status: { $nin: ['hidden'] },
  })
    .sort({ finalPrice: 1 })
    .limit(FETCH_LIMIT)
    .lean();

  // In-stock first, then cheapest (flash-aware) first.
  const products = found
    .sort((a, b) => (Number(isOrderable(b)) - Number(isOrderable(a)))
      || (effectivePrice(a).price - effectivePrice(b).price))
    .slice(0, MAX_RESULTS);

  if (!products.length) {
    return ctx.reply(
      buildMessage(theme, [{
        title: t(ctx, 'shop.search_title'),
        lines: [`${theme.emoji.warning} ${t(ctx, 'shop.search_none')} "${q}"`],
      }]),
      { parse_mode: 'Markdown', ...Markup.inlineKeyboard([Nav.backHomeRow('nav:go:shop', '🛒 Shop')]) },
    );
  }

  const rows = products.map((p) => {
    const eff = effectivePrice(p);
    return [
      Markup.button.callback(
        `${isOrderable(p) ? theme.emoji.item : '🔴'} ${truncate(p.name, 28)} — ${eff.isFlashSale ? '🔥' : ''}${price(eff.price)}`,
        `product:${p._id}`,
      ),
    ];
  });

  const text = buildMessage(theme, [{
    title: t(ctx, 'shop.search_title'),
    lines: [
      `${theme.emoji.bullet} ${products.length} ${t(ctx, 'shop.search_results_for')} "${q}"`,
      products.length === MAX_RESULTS
        ? `${theme.emoji.bullet} Showing first ${MAX_RESULTS} results — refine your search for more.`
        : null,
      `${theme.emoji.bullet} ${t(ctx, 'shop.tap_to_order')}`,
    ],
  }]);

  rows.push(Nav.backHomeRow('nav:go:shop', '🛒 Shop'));
  return ctx.reply(text, { parse_mode: 'Markdown', ...Markup.inlineKeyboard(rows) });
}

function promptSearch(ctx) {
  if (ctx.session) ctx.session.awaitingSearch = true;
  const theme = ThemeService.getTheme(ctx.user);
  return ctx.reply(
    buildMessage(theme, [{
      title: t(ctx, 'shop.search_title'),
      lines: [t(ctx, 'shop.search_prompt')],
    }]),
    { parse_mode: 'Markdown' },
  );
}

module.exports = function registerSearch(bot) {
  bot.command('search', async (ctx) => {
    const query = ctx.message.text.split(' ').slice(1).join(' ').trim();
    if (!query) return promptSearch(ctx);
    return runSearch(ctx, query);
  });

  bot.action('shop_search', async (ctx) => {
    await ctx.answerCbQuery();
    return promptSearch(ctx);
  });

  // Capture the next free-text message after the user taps 🔍 Search. Scenes are
  // handled earlier in the middleware chain, so this only fires for plain text
  // outside a scene. When not awaiting a search we pass control to the next
  // handler (the ambient AI catch-all).
  bot.on('text', async (ctx, next) => {
    if (ctx.session && ctx.session.awaitingSearch) {
      ctx.session.awaitingSearch = false;
      const txt = (ctx.message.text || '').trim();
      if (txt.startsWith('/')) return next();
      return runSearch(ctx, txt);
    }
    return next();
  });
};
