/**
 * Store Hub — "🛍 Store" main menu button
 *
 * Groups Shop, Premium Accounts, and Outline VPN under one hub.
 * Outline VPN opens the in-bot VPN hub and is always shown.
 */

const { Markup } = require('telegraf');
const { t } = require('../utils/i18n');
const Nav = require('../services/NavigationService');

module.exports = function registerStoreHub(bot) {
  bot.hears(['🛍 Store', '🛍 ဈေးဆိုင်'], async (ctx) => {
    Nav.clearHistory(ctx);
    const rows = [
      // Phase 5 class navigation, alongside the existing all-products shop.
      [
        Markup.button.callback(t(ctx, 'menu.game_products'), 'bs:cls:G'),
        Markup.button.callback(t(ctx, 'menu.digital_products'), 'bs:cls:D'),
      ],
      [Markup.button.callback(t(ctx, 'menu.search_products'), 'shop_search')],
      [Markup.button.callback(t(ctx, 'menu.shop'), 'store_shop')],
      [Markup.button.callback(t(ctx, 'menu.accounts'), 'store_accounts')],
      [Markup.button.callback(t(ctx, 'menu.outline_vpn'), 'store_vpn')],
      Nav.homeButton(),
    ];

    await ctx.reply(
      `${t(ctx, 'store_hub.title')}
` +
      `━━━━━━━━━━━━━━━━━━━
` +
      `${t(ctx, 'store_hub.choose')}`,
      {
        parse_mode: 'Markdown',
        ...Markup.inlineKeyboard(rows),
      }
    );
  });
};
