/**
 * Navigation Middleware
 *
 * Intercepts global nav:* callback actions so any registered folder
 * can use back buttons without wiring them into every command.
 *
 * Handled actions:
 *   nav:back        → go back one level in history
 *   nav:go:<id>     → navigate to folder <id>
 *   nav:home        → clear history and go to main
 *   theme_set:<key> → set user theme preference
 *   lang_set:<key>  → set user language preference
 */

const Nav = require('../services/NavigationService');
const { setUserTheme, buildSettingsKeyboard, getTheme } = require('../services/ThemeService');
const User = require('../models/User');

// Persistent main-menu reply-keyboard labels (both languages). Tapping one
// is a fresh top-level entry, so stale Nav history must not make Back
// return to a previous section.
const MAIN_MENU_LABELS = new Set([
  '🎮 Game Products', '🎮 ဂိမ်းပစ္စည်းများ', '💻 Digital Products', '💻 Digital ပစ္စည်းများ',
  '🔍 Search Products', '🔍 ပစ္စည်းရှာရန်', '👤 My Account', '👤 ကျွန်ုပ်၏အကောင့်',
  '👤 Profile', '👤 My Profile', '👤 ပရိုဖိုင်', '🛍 Store', '🛍 ဈေးဆိုင်',
  '🎁 Rewards', '🎁 ဆုများ', '💰 Wallet', '💰 My Wallet', '💰 ပိုက်ဆံအိတ်',
  '💵 Top Up', '💵 ငွေဖြည့်ရန်', '💰 Top Up',
  '📦 My Orders', '📦 အော်ဒါများ', '👥 Referral', '👥 မိတ်ဆက်',
  '🎟 Promo', '🎟 ပရိုမို', '💬 Help', '💬 အကူအညီ',
  '💡 အကြံပြုစာ', '❤️ Feedback',
  '🎁 Giveaway', '🎁 Free Accounts', '🎁 အခမဲ့ရယူမယ်', '🎯 Ref Campaign',
  '⚙️ Settings', '⚙️ ဆက်တင်', '🌐 Outline VPN',
]);

function navigationMiddleware(bot) {
  bot.on('text', async (ctx, next) => {
    if (MAIN_MENU_LABELS.has(ctx.message?.text)) Nav.clearHistory(ctx);
    return next();
  });

  // Inert buttons (pagination "2/5" indicator, disabled states). Registered
  // here, before command modules, so customers get a silent answer instead
  // of an admin-only denial from a module-level noop handler.
  bot.action('noop', async (ctx) => {
    await ctx.answerCbQuery().catch(() => {});
  });

  bot.action('nav:back', async (ctx) => {
    await ctx.answerCbQuery();
    await Nav.back(ctx);
  });

  bot.action('nav:home', async (ctx) => {
    await ctx.answerCbQuery();
    Nav.clearHistory(ctx);
    await Nav.navigate(ctx, 'main', true);
  });

  bot.action(/^nav:go:(.+)$/, async (ctx) => {
    const folderId = ctx.match[1];
    // Folder ids are short slugs (optionally cat:<24-hex>); reject anything
    // else before it reaches the registry/session history.
    if (!/^[a-z0-9_:-]{1,64}$/i.test(folderId)) {
      await ctx.answerCbQuery('⚠️ ဒီ button က သက်တမ်းကုန်သွားပါပြီ။ /start နှိပ်ပါ။', { show_alert: true }).catch(() => {});
      return;
    }
    await ctx.answerCbQuery();
    await Nav.navigate(ctx, folderId, true);
  });

  // ── Theme setter ───────────────────────────────────────────────────────────
  bot.action(/^theme_set:(.+)$/, async (ctx) => {
    const themeName = ctx.match[1];
    if (!['light', 'dark', 'auto'].includes(themeName)) {
      await ctx.answerCbQuery('⚠️ Theme မမှန်ပါ။', { show_alert: true }).catch(() => {});
      return;
    }
    await ctx.answerCbQuery(`Theme: ${themeName}`);

    try {
      await setUserTheme(ctx.from.id, themeName);
      if (ctx.user) ctx.user.theme = themeName;

      const theme = getTheme(ctx.user);
      const currentLang = ctx.user?.language || 'en';
      await ctx.editMessageText(
        `${theme.format.header('Settings Updated')}\n${theme.emoji.settings} Theme: ${theme.format.bold(themeName === 'auto' ? 'Auto (Myanmar Time)' : themeName)}\n🌐 Language: ${currentLang === 'mm' ? '🇲🇲 Myanmar' : '🇬🇧 English'}\n\n_Changes apply immediately._`,
        {
          parse_mode: 'Markdown',
          ...buildSettingsKeyboard(themeName, currentLang),
        }
      );
    } catch (err) {
      await ctx.reply(`❌ ${err.message}`);
    }
  });

  // ── Language setter ────────────────────────────────────────────────────────
  bot.action(/^lang_set:(.+)$/, async (ctx) => {
    const lang = ctx.match[1] === 'mm' ? 'mm' : 'en';
    const langLabel = lang === 'mm' ? '🇲🇲 မြန်မာ' : '🇬🇧 English';
    await ctx.answerCbQuery(`Language: ${langLabel}`);

    try {
      await User.findOneAndUpdate({ telegramId: ctx.from.id }, { language: lang });
      if (ctx.user) ctx.user.language = lang;

      const theme = getTheme(ctx.user);
      const currentTheme = ctx.user?.theme || 'auto';
      const { t } = require('../utils/i18n');
      const { mainMenuKeyboardFor } = require('../utils/keyboard');

      const themeLabel = currentTheme === 'auto'
        ? (lang === 'mm' ? 'အလိုလျောက် (မြန်မာအချိန်)' : 'Auto (Myanmar Time)')
        : currentTheme;

      // 1) Edit the settings card in-place
      await ctx.editMessageText(
        `${theme.format.header(t(ctx, 'settings.updated'))}\n` +
        `${theme.emoji.settings} ${t(ctx, 'settings.theme')}: ${theme.format.bold(themeLabel)}\n` +
        `🌐 ${t(ctx, 'settings.language')}: ${langLabel}\n\n` +
        `_${t(ctx, 'settings.applies')}_`,
        { parse_mode: 'Markdown', ...buildSettingsKeyboard(currentTheme, lang) }
      ).catch(() => {});

      // 2) Send a NEW message with the freshly-localized reply keyboard so
      //    the persistent buttons at the bottom actually update for the user.
      await ctx.reply(
        `🌐 ${t(ctx, 'settings.menu_updated')}`,
        await mainMenuKeyboardFor(ctx)
      );
    } catch (err) {
      await ctx.reply(`❌ ${err.message}`);
    }
  });
}

module.exports = { navigationMiddleware };
