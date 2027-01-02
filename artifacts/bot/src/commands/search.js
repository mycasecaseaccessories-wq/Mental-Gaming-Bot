/**
 * Product search — /search <keyword>, the 🔍 Search Products main-menu
 * button, and the 🔍 Search button in /shop.
 *
 * Phase 5: Burmese/English queries over customer fields (name, category,
 * brand, region, tags), force-reply prompt with cancel, paginated results
 * (query kept in session so callbacks stay tiny), HTML-escaped query echo,
 * and a Mini App /search deep link. Results reuse the `product:<id>`
 * action from shop.js so tapping a result opens the normal product card
 * (with variant selection when the product has variants).
 */

const { Markup } = require('telegraf');
const Product = require('../models/Product');
const SystemStatus = require('../models/SystemStatus');
const Nav = require('../services/NavigationService');
const {
  PAGE_SIZE, escapeHtml, normalizeQuery, isCancelText, searchFilter,
  sortProducts, paginate, paginationRow, productListLabel,
  searchPageCallback, parseBotShopCallback, classCallback,
  resolveMiniAppBaseUrl, miniAppUrl,
} = require('../utils/botShop');

// Fetch extra candidates so in-stock-first / sortOrder ranking isn't
// limited to the first page before reordering.
const FETCH_LIMIT = 200;

function lang(ctx) {
  return ctx.user?.language === 'mm' ? 'mm' : 'en';
}

function browseRows(ctx) {
  return [
    [
      Markup.button.callback('🎮 Game Products', classCallback('GAME')),
      Markup.button.callback('💻 Digital Products', classCallback('DIGITAL')),
    ],
    Nav.backHomeRow('nav:go:shop', '🛒 Shop'),
  ];
}

async function miniAppSearchRow(ctx, query) {
  try {
    const status = await SystemStatus.get();
    if (status?.miniAppButtonEnabled === false) return null;
    const base = miniAppUrl(resolveMiniAppBaseUrl(status), '/search');
    if (!base) return null;
    const url = query ? `${base}?q=${encodeURIComponent(query)}` : base;
    return [Markup.button.webApp('🛍 Open Mini App Search', url)];
  } catch (_) {
    return null;
  }
}

async function runSearch(ctx, rawQuery, page = 1) {
  const q = normalizeQuery(rawQuery);

  if (q.length < 2) {
    return ctx.reply(
      lang(ctx) === 'mm'
        ? '🔍 <b>ပစ္စည်းရှာရန်</b>\nစာလုံး အနည်းဆုံး ၂ လုံး ရိုက်ပါ။ ဥပမာ — <i>mlbb</i>, <i>chatgpt</i>'
        : '🔍 <b>Search Products</b>\nType at least 2 characters, e.g. <i>mlbb</i>, <i>chatgpt</i>.',
      { parse_mode: 'HTML', ...Markup.inlineKeyboard(browseRows(ctx)) },
    );
  }

  if (ctx.session) ctx.session.searchQuery = q;

  const found = await Product.find(searchFilter(q))
    .sort({ sortOrder: 1, name: 1 })
    .limit(FETCH_LIMIT)
    .lean();
  const products = sortProducts(found);
  const view = paginate(products, page, PAGE_SIZE);

  if (!products.length) {
    const rows = browseRows(ctx);
    const miniRow = await miniAppSearchRow(ctx, q);
    if (miniRow) rows.splice(1, 0, miniRow);
    return ctx.reply(
      `🔍 <b>Search Products</b>\n` +
      (lang(ctx) === 'mm'
        ? `“${escapeHtml(q)}” နဲ့ ကိုက်ညီတဲ့ ပစ္စည်း မတွေ့ပါ။\nစာလုံး တိုတိုလေး ပြောင်းရှာကြည့်ပါ၊ ဒါမှမဟုတ် အောက်က အမျိုးအစားတွေမှာ ကြည့်ပါ။`
        : `No products match “${escapeHtml(q)}”.\nTry a shorter keyword, or browse a category below.`),
      { parse_mode: 'HTML', ...Markup.inlineKeyboard(rows) },
    );
  }

  const rows = view.items.map((p) => [
    Markup.button.callback(productListLabel(p), `product:${p._id}`),
  ]);
  const pageRow = paginationRow(view, (p) => searchPageCallback(p));
  if (pageRow) {
    rows.push(pageRow.map((b) => Markup.button.callback(b.text, b.callback)));
  }
  const miniRow = await miniAppSearchRow(ctx, q);
  if (miniRow) rows.push(miniRow);
  rows.push(Nav.backHomeRow('nav:go:shop', '🛒 Shop'));

  const text =
    `🔍 <b>Search Products</b>\n` +
    `${view.total} result(s) for “${escapeHtml(q)}”` +
    (view.totalPages > 1 ? ` · Page ${view.page}/${view.totalPages}` : '') +
    `\n${lang(ctx) === 'mm' ? 'ဝယ်ယူရန် ပစ္စည်းကို နှိပ်ပါ။' : 'Tap a product to order.'}`;

  const extra = { parse_mode: 'HTML', ...Markup.inlineKeyboard(rows) };
  // Pagination taps edit in place; a fresh search replies.
  if (ctx.callbackQuery?.message && !ctx.callbackQuery.message.photo) {
    try {
      return await ctx.editMessageText(text, extra);
    } catch (err) {
      if (/message is not modified/i.test(err.message || '')) return null;
    }
  }
  return ctx.reply(text, extra);
}

function promptSearch(ctx) {
  if (ctx.session) ctx.session.awaitingSearch = true;
  return ctx.reply(
    lang(ctx) === 'mm'
      ? '🔍 <b>ပစ္စည်းရှာရန်</b>\nရှာချင်တဲ့ ပစ္စည်းနာမည် ရိုက်ပို့ပါ။ (ဥပမာ — mlbb, chatgpt)\nမရှာတော့ရင် <i>cancel</i> လို့ ပို့ပါ။'
      : '🔍 <b>Search Products</b>\nType a product name. (e.g. mlbb, chatgpt)\nSend <i>cancel</i> to stop.',
    {
      parse_mode: 'HTML',
      reply_markup: { force_reply: true, selective: true, input_field_placeholder: '🔍 Search…' },
    },
  );
}

async function cancelSearch(ctx) {
  if (ctx.session) ctx.session.awaitingSearch = false;
  return ctx.reply(
    lang(ctx) === 'mm' ? '❌ ရှာဖွေမှု ပယ်ဖျက်ပြီးပါပြီ။' : '❌ Search cancelled.',
    Markup.inlineKeyboard(browseRows(ctx)),
  );
}

function registerSearch(bot) {
  bot.command('search', async (ctx) => {
    const query = ctx.message.text.split(' ').slice(1).join(' ').trim();
    if (!query) return promptSearch(ctx);
    return runSearch(ctx, query);
  });

  // Phase 5 main-menu label (both languages).
  bot.hears(['🔍 Search Products', '🔍 ပစ္စည်းရှာရန်'], async (ctx) => {
    Nav.clearHistory(ctx);
    return promptSearch(ctx);
  });

  bot.action('shop_search', async (ctx) => {
    await ctx.answerCbQuery();
    return promptSearch(ctx);
  });

  bot.action('bs:cancel', async (ctx) => {
    await ctx.answerCbQuery();
    return cancelSearch(ctx);
  });

  // Search pagination: the query lives in session, the callback is just a
  // page number. An expired session gets a friendly re-prompt, not an error.
  bot.action(/^bs:srch:\d+$/, async (ctx) => {
    const parsed = parseBotShopCallback(ctx.callbackQuery?.data);
    const query = ctx.session?.searchQuery;
    if (!parsed || !query) {
      await ctx.answerCbQuery('⚠️ Search သက်တမ်းကုန်သွားပါပြီ။ ပြန်ရှာပါ။', { show_alert: true }).catch(() => {});
      return promptSearch(ctx);
    }
    await ctx.answerCbQuery().catch(() => {});
    return runSearch(ctx, query, parsed.page);
  });

  // Capture the next free-text message after the user taps 🔍 Search. Scenes
  // are handled earlier in the middleware chain, so this only fires for plain
  // text outside a scene. When not awaiting a search we pass control to the
  // next handler (the ambient AI catch-all). Main-menu labels are not
  // swallowed as queries — tapping one abandons the prompt.
  const MENU_LABELS = new Set([
    '🎮 Game Products', '🎮 ဂိမ်းပစ္စည်းများ', '💻 Digital Products', '💻 Digital ပစ္စည်းများ',
    '🔍 Search Products', '🔍 ပစ္စည်းရှာရန်', '📦 My Orders', '📦 အော်ဒါများ',
    '💰 Wallet', '💰 My Wallet', '💰 ပိုက်ဆံအိတ်', '👤 My Account', '👤 ကျွန်ုပ်၏အကောင့်',
    '🛍 Store', '🛍 ဈေးဆိုင်',
  ]);

  bot.on('text', async (ctx, next) => {
    if (ctx.session && ctx.session.awaitingSearch) {
      const txt = (ctx.message.text || '').trim();
      if (txt.startsWith('/') || MENU_LABELS.has(txt)) {
        ctx.session.awaitingSearch = false;
        return next();
      }
      if (isCancelText(txt)) return cancelSearch(ctx);
      ctx.session.awaitingSearch = false;
      return runSearch(ctx, txt);
    }
    return next();
  });
}

registerSearch.helpers = { runSearch, promptSearch, cancelSearch };
module.exports = registerSearch;
