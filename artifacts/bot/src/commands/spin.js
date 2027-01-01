const { adminOnly } = require('../middlewares/adminCheck');
const { checkRestrictions } = require('../middlewares/checkRestrictions');
const { canFreeSpinToday, nextFreeSpinIn, getEffectivePrizePool, getSpinCost } = require('../services/GameService');
const { formatCountdown } = require('../services/FlashSaleService');
const { price } = require('../utils/ui');
const User = require('../models/User');
const { Markup } = require('telegraf');
const Nav = require('../services/NavigationService');
const { mainMenuKeyboardFor } = require('../utils/keyboard');

module.exports = function registerSpin(bot) {

  bot.command('spin', checkRestrictions('spin'), async (ctx) => {
    await ctx.scene.enter('spin_wheel_scene');
  });

  bot.hears(['🎰 Spin Wheel', '🎰 ဘီးလှည့်'], checkRestrictions('spin'), async (ctx) => {
    await ctx.scene.enter('spin_wheel_scene');
  });

  // Rewards hub → Spin Wheel entry
  bot.action('rh_spin', checkRestrictions('spin'), async (ctx) => {
    await ctx.answerCbQuery();
    await ctx.scene.enter('spin_wheel_scene');
  });

  // Inline button handler for main menu spin button
  bot.action('spin_wheel_start', checkRestrictions('spin'), async (ctx) => {
    await ctx.answerCbQuery();
    await ctx.scene.enter('spin_wheel_scene');
  });

  // Result buttons are shown after the scene leaves, so they need global
  // handlers (scene actions only fire while inside the scene).
  bot.action('spin_again', checkRestrictions('spin'), async (ctx) => {
    await ctx.answerCbQuery();
    await ctx.editMessageReplyMarkup({ inline_keyboard: [] }).catch(() => {});
    await ctx.scene.enter('spin_wheel_scene');
  });

  bot.action('spin_done', async (ctx) => {
    await ctx.answerCbQuery();
    await ctx.editMessageReplyMarkup({ inline_keyboard: [] }).catch(() => {});
    await ctx.reply('🏠 ပင်မ Menu သို့ ပြန်ရောက်ပါပြီ။', await mainMenuKeyboardFor(ctx));
  });

  bot.command('spininfo', async (ctx) => {
    const user = await User.findByTelegramId(ctx.from.id);
    if (!user) return ctx.reply('❌ User not found.');

    const freeSpin   = canFreeSpinToday(user);
    const msToNext   = freeSpin ? 0 : nextFreeSpinIn(user);
    const spinCost   = await getSpinCost();
    const pool       = await getEffectivePrizePool();
    const totalWeight = pool.reduce((s, p) => s + p.weight, 0) || 1;

    const lines = pool.map((p) => {
      const pct = ((p.weight / totalWeight) * 100).toFixed(1);
      return `• ${p.label} — *${pct}%*`;
    });

    await ctx.reply(
      `🎰 *Spin Wheel Info*\n\n` +
      `🆓 Free spin: ${freeSpin ? '✅ Available now!' : `⏳ ${formatCountdown(msToNext)}`}\n` +
      `🪙 Paid spin cost: *${spinCost} Mental Coins*\n` +
      `💰 Your KS: *${price(user.balanceKS)}*\n` +
      `🪙 Your Coins: *${user.balanceCoin.toLocaleString()} MC*\n\n` +
      `*Prize Probabilities:*\n${lines.join('\n')}\n\n` +
      `_Tap /spin to play!_`,
      { parse_mode: 'Markdown', ...Markup.inlineKeyboard([
        [Markup.button.callback('🎰 Spin', 'spin_wheel_start')],
        Nav.backHomeRow('rw_hub', '🔙 Rewards'),
      ]) }
    );
  });
};
