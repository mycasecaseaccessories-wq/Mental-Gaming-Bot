/**
 * NavigationService
 *
 * Registry-based folder navigation with session history stack.
 *
 * Each folder defines:
 *   id       – unique string key
 *   title    – display name
 *   parent   – parent folder id (or null for root)
 *   build(ctx) → Promise<{ text: string, keyboard: InlineKeyboardMarkup }>
 *
 * Session shape:  ctx.session.nav = { history: ['main', 'shop', 'ml'] }
 */

const { Markup } = require('telegraf');
const { getTheme } = require('./ThemeService');

const registry = new Map();

// Cap the history stack so a long session cannot grow it without bound.
const MAX_HISTORY = 25;

// Dynamic resolvers handle folders whose id is not known at startup
// (e.g. catalog:<id>). Each resolver: { match(id)→bool, build(ctx,theme,id)→{text,keyboard} }
const dynamicResolvers = [];

function register(folder) {
  if (!folder.id || typeof folder.build !== 'function') {
    throw new Error(`[Nav] Invalid folder definition: ${JSON.stringify(folder)}`);
  }
  registry.set(folder.id, folder);
}

function registerDynamic(resolver) {
  if (typeof resolver.match !== 'function' || typeof resolver.build !== 'function') {
    throw new Error('[Nav] Invalid dynamic resolver: needs match() and build()');
  }
  dynamicResolvers.push(resolver);
}

function resolveFolder(folderId) {
  const exact = registry.get(folderId);
  if (exact) return exact;
  const dyn = dynamicResolvers.find((r) => r.match(folderId));
  if (dyn) return { id: folderId, build: (ctx, theme) => dyn.build(ctx, theme, folderId) };
  return null;
}

function getFolder(id) {
  return registry.get(id) || null;
}

function getHistory(ctx) {
  // Session may be missing (expired/restarted process, non-session update);
  // navigation must degrade to a fresh stack instead of crashing.
  if (!ctx.session) ctx.session = {};
  if (!ctx.session.nav || !Array.isArray(ctx.session.nav.history)) {
    ctx.session.nav = { history: [] };
  }
  return ctx.session.nav.history;
}

function pushHistory(ctx, folderId) {
  const history = getHistory(ctx);
  if (history[history.length - 1] !== folderId) {
    history.push(folderId);
    if (history.length > MAX_HISTORY) {
      history.splice(0, history.length - MAX_HISTORY);
    }
  }
}

function isNotModifiedError(err) {
  const description = String(err?.response?.description || err?.message || '').toLowerCase();
  return description.includes('message is not modified');
}

function popHistory(ctx) {
  const history = getHistory(ctx);
  history.pop();
  return history[history.length - 1] || null;
}

function clearHistory(ctx) {
  if (!ctx.session) ctx.session = {};
  ctx.session.nav = { history: [] };
}

/**
 * Navigate to a folder — push to history and render.
 */
async function navigate(ctx, folderId, editMessage = false) {
  const folder = resolveFolder(folderId);
  if (!folder) {
    console.warn(`[Nav] Folder not found: ${folderId}`);
    return ctx.reply(
      '⚠️ ဒီ menu က မရှိတော့ပါ။ ပင်မ menu ကနေ ပြန်စပါ။\n_This menu is no longer available._',
      Markup.inlineKeyboard([[Markup.button.callback('🏠 ပင်မ Menu', 'nav:home')]])
    );
  }

  // Admin folders must never render for customers, even if a stale or
  // forwarded admin button reaches a customer chat.
  if (folder.requiresAdmin) {
    const AdminService = require('./AdminService');
    const allowed = ctx.from?.id ? await AdminService.isAdmin(ctx.from.id) : false;
    if (!allowed) {
      console.warn(`[Nav] Blocked non-admin ${ctx.from?.id} from folder ${folderId}`);
      if (ctx.callbackQuery) {
        await ctx.answerCbQuery('⛔ ခွင့်ပြုချက်မရှိပါ။', { show_alert: true }).catch(() => {});
      }
      return ctx.reply('⛔ Access denied.');
    }
  }

  pushHistory(ctx, folderId);

  const theme = getTheme(ctx.user);
  const { text, keyboard } = await folder.build(ctx, theme);

  const opts = { parse_mode: 'Markdown', ...keyboard };
  const plainOpts = { ...keyboard }; // no parse_mode → survives stray Markdown

  // If a Markdown send is rejected (e.g. an unescaped char in dynamic content),
  // fall back to plain text so the user sees the menu instead of a generic error.
  const reply = () =>
    ctx.reply(text, opts).catch((e) => {
      console.error('[Nav] Markdown reply failed, retrying as plain text:', e.message);
      return ctx.reply(text, plainOpts);
    });

  if (editMessage && ctx.callbackQuery?.message) {
    return ctx.editMessageText(text, opts).catch((err) => {
      // Same content re-rendered (e.g. Back to the current menu): the
      // message already shows the right thing — do not send a duplicate.
      if (isNotModifiedError(err)) return null;
      return reply();
    });
  }
  return reply();
}

/**
 * Go back one level in history.
 */
async function back(ctx) {
  const prevId = popHistory(ctx);

  if (!prevId) {
    clearHistory(ctx);
    return navigate(ctx, 'main', true);
  }

  return navigate(ctx, prevId, true);
}

/**
 * Build a consistent back button row.
 */
function backButton(label = '🔙 Back') {
  return [Markup.button.callback(label, 'nav:back')];
}

/**
 * Build a consistent home button row.
 */
function homeButton(label = '🏠 ပင်မ Menu') {
  return [Markup.button.callback(label, 'nav:home')];
}

/**
 * Standard customer-submenu footer: Back (to the parent screen callback)
 * and Home side by side, so no submenu is a dead end.
 */
function backHomeRow(backCallback = 'nav:back', backLabel = '🔙 Back') {
  return [
    Markup.button.callback(backLabel, backCallback),
    Markup.button.callback('🏠 ပင်မ Menu', 'nav:home'),
  ];
}

/**
 * Build a folder row button.
 */
function folderButton(label, folderId) {
  return Markup.button.callback(`📁 ${label}`, `nav:go:${folderId}`);
}

/**
 * Build an item/action row button.
 */
function itemButton(label, actionId, emoji = '💎') {
  return Markup.button.callback(`${emoji} ${label}`, actionId);
}

/**
 * Build rows from an array of items (auto-chunks into 2 per row).
 */
function buildRows(buttons, perRow = 2) {
  const rows = [];
  for (let i = 0; i < buttons.length; i += perRow) {
    rows.push(buttons.slice(i, i + perRow));
  }
  return rows;
}

module.exports = {
  register,
  registerDynamic,
  getFolder,
  navigate,
  back,
  clearHistory,
  backButton,
  homeButton,
  backHomeRow,
  isNotModifiedError,
  MAX_HISTORY,
  folderButton,
  itemButton,
  buildRows,
  registry,
};
