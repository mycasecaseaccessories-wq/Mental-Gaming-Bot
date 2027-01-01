const { Markup } = require('telegraf');
const { t } = require('./i18n');

function mainMenuKeyboard(ctxOrLang, webAppConfig = null, outlineBotUsername = null, hasActiveRefCampaign = false) {
  const L = (k) => t(ctxOrLang, k);
  const rows = [];
  if (webAppConfig?.enabled && webAppConfig?.url) {
    rows.push([{ text: webAppConfig.text || '🛍️ Mental Gaming Store', web_app: { url: webAppConfig.url } }]);
  }
  rows.push(
    [L('menu.profile'),  L('menu.store')],
    [L('menu.rewards'),  L('menu.wallet')],
    [L('menu.orders'),   L('menu.referral')],
    [L('menu.promo'),    L('menu.help')],
    ['💡 အကြံပြုစာ', '❤️ Feedback'],
  );
  // Keep the giveaway center as a top-level shortcut, directly above Settings.
  // It remains available even when no active giveaway is configured so the user
  // receives the same empty-state experience as the existing /freebie entrypoint.
  rows.push([L('menu.freebie')]);
  if (hasActiveRefCampaign) rows.push(['🎯 Ref Campaign']);

  // Outline VPN is an in-bot hub now — always visible.
  rows.push([L('menu.settings'), L('menu.outline_vpn')]);
  return Markup.keyboard(rows).resize();
}

/**
 * Main menu with the same Mini App / Ref Campaign rows /start sends.
 * Home/Back paths that re-send the reply keyboard must use this, otherwise
 * those rows silently disappear until the next /start.
 */
async function mainMenuKeyboardFor(ctx) {
  let webAppConfig = null;
  let hasActiveRefCampaign = false;
  try {
    const SystemStatus = require('../models/SystemStatus');
    const status = await SystemStatus.get();
    const url = status?.miniAppButtonUrl
      || process.env.MINI_APP_URL
      || 'https://mental-gaming-store.vercel.app/';
    webAppConfig = {
      enabled: status?.miniAppButtonEnabled !== false,
      url,
      text: status?.miniAppButtonText || '🛍️ Mental Gaming Store',
    };
  } catch (_) { /* fall back to plain menu */ }
  try {
    const RefCampaign = require('../models/RefCampaign');
    hasActiveRefCampaign = (await RefCampaign.countDocuments({ isActive: true })) > 0;
  } catch (_) { /* no campaign row */ }
  return mainMenuKeyboard(ctx, webAppConfig, null, hasActiveRefCampaign);
}

function adminMenuKeyboard(role = 'OWNER') {
  const r = role === 'STAFF' ? 'SUPPORT' : role;
  if (r === 'SUPPORT') {
    return Markup.keyboard([
      ['📦 Admin Orders'],
      ['📖 Admin Guide'],
      ['🏠 Admin Home'],
    ]).resize();
  }
  const rows = [
    ['📊 Admin Dashboard', '📦 Admin Orders'],
    ['🛍 Admin Store', '👥 Admin Users'],
  ];
  if (r === 'OWNER' || r === 'ADMIN') rows.push(['💰 Admin Finance', '📣 Admin Marketing']);
  else rows.push(['📣 Admin Marketing', '🎁 Admin Rewards']);
  if (r === 'OWNER' || r === 'ADMIN') rows.push(['🎁 Admin Rewards', '⚙️ Admin System']);
  rows.push(['📖 Admin Guide']);
  rows.push(['🏠 Admin Home']);
  return Markup.keyboard(rows).resize();
}

function adminSectionKeyboard(section, role = 'OWNER') {
  const r = role === 'STAFF' ? 'SUPPORT' : role;
  const sections = {
    orders: r === 'SUPPORT'
      ? [['📦 Manage Orders', '🎫 Support Tickets'], ['💬 Customer Feedback']]
      : [['📦 Manage Orders', '🎫 Support Tickets'], ['💬 Customer Feedback']],
    store: [['🛍️ Manage Products', '🔐 Accounts'], ['🎮 Game News', '🔑 Outline VPN']],
    users: [['👥 Manage Users', '🪙 Coins & Tiers']],
    finance: [['💱 Manage Rates', '💳 Payment Gateways'], ['📈 Analytics']],
    marketing: [['📢 Broadcast', '📣 Announce'], ['🔗 Referral Manager', '🎟 Promotions'], ['🎟 Coupons', '🎯 Ref Campaign'], ['🎁 Giveaway Admin', '📡 Channels']],
    rewards: [['🎁 Rewards Admin', '🎁 Promo Perks']],
    system: r === 'OWNER'
      ? [['🔧 System', '👮 Admin Roles'], ['📋 Audit Logs', '📜 Global History'], ['🤖 AI Insights']]
      : [['🔧 System'], ['📋 Audit Logs', '📜 Global History'], ['🤖 AI Insights']],
  };
  return Markup.keyboard([...(sections[section] || []), ['🔙 Admin Menu']]).resize();
}

function confirmKeyboard(confirmText = '✅ Confirm', cancelText = '❌ Cancel') {
  return Markup.inlineKeyboard([
    Markup.button.callback(confirmText, 'confirm'),
    Markup.button.callback(cancelText, 'cancel'),
  ]);
}

function paginationKeyboard(currentPage, totalPages, prefix) {
  const buttons = [];
  if (currentPage > 1) buttons.push(Markup.button.callback('◀️ Prev', `${prefix}_prev_${currentPage}`));
  buttons.push(Markup.button.callback(`${currentPage}/${totalPages}`, 'noop'));
  if (currentPage < totalPages) buttons.push(Markup.button.callback('Next ▶️', `${prefix}_next_${currentPage}`));
  return Markup.inlineKeyboard([buttons]);
}

function rateActionKeyboard(currency, affectedCount) {
  const rows = [];
  if (affectedCount > 0) {
    rows.push([Markup.button.callback(`✅ Approve All (${affectedCount} items)`, `rm_approve_all:${currency}`)]);
    rows.push([Markup.button.callback('🔍 Manual Edit', `rm_manual_edit:${currency}:0`)]);
  }
  rows.push([Markup.button.callback('❌ Cancel', 'rm_cancel')]);
  return Markup.inlineKeyboard(rows);
}

function userActionKeyboard(telegramId, isBlocked) {
  return Markup.inlineKeyboard([
    [
      Markup.button.callback('⚠️ Warn',  `um_warn:${telegramId}`),
      Markup.button.callback('✅ Unwarn', `um_unwarn:${telegramId}`),
    ],
    [
      Markup.button.callback(isBlocked ? '✅ Unban' : '🚫 Ban', isBlocked ? `um_unban:${telegramId}` : `um_ban:${telegramId}`),
    ],
    [
      Markup.button.callback('🔒 Restrict Order', `um_restrict:${telegramId}:order`),
      Markup.button.callback('🔓 Remove All',      `um_unrestrict:${telegramId}:all`),
    ],
    [
      Markup.button.callback('💳 Adjust Balance', `um_adjust:${telegramId}`),
    ],
  ]);
}

module.exports = {
  mainMenuKeyboard,
  mainMenuKeyboardFor,
  adminMenuKeyboard,
  adminSectionKeyboard,
  confirmKeyboard,
  paginationKeyboard,
  rateActionKeyboard,
  userActionKeyboard,
};
