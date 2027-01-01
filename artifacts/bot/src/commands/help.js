module.exports = function registerHelp(bot) {
  bot.help(async (ctx) => {
    const mm = ctx.user?.language === 'mm';
    const text = mm
      ? `*Mental Gaming Store — အကူအညီ*\n\n` +
        `*အသုံးပြုနိုင်သော Command များ:*\n` +
        `/start — ပင်မ Menu\n` +
        `/shop — ပစ္စည်းများ ကြည့်ရန်\n` +
        `/accounts — Premium Accounts\n` +
        `/vpn — Outline VPN\n` +
        `/orders — အော်ဒါများ\n` +
        `/wallet — ပိုက်ဆံအိတ်\n` +
        `/topup — ငွေဖြည့်ရန်\n` +
        `/rewards — ဆုများ (Check In / Spin ပါ)\n` +
        `/freebie — အခမဲ့ Giveaway\n` +
        `/referral — မိတ်ဆက် Program\n` +
        `/profile — ပရိုဖိုင်\n` +
        `/settings — ဆက်တင်များ\n` +
        `/faq — မေးခွန်းများ\n` +
        `/support — အကူအညီ တောင်းရန်\n\n` +
        `*အကူအညီ လိုရင်* /support ကနေ ဆက်သွယ်ပါ။`
      : `*Mental Gaming Store — Help*\n\n` +
        `*Available Commands:*\n` +
        `/start — Main menu\n` +
        `/shop — Browse products\n` +
        `/accounts — Premium Accounts\n` +
        `/vpn — Outline VPN\n` +
        `/orders — View your orders\n` +
        `/wallet — Check wallet balance\n` +
        `/topup — Top up wallet\n` +
        `/rewards — Rewards (incl. Check In / Spin)\n` +
        `/freebie — Free giveaway\n` +
        `/referral — Referral program\n` +
        `/profile — Your account info\n` +
        `/settings — Theme & language\n` +
        `/faq — FAQ\n` +
        `/support — Contact support\n\n` +
        `*Need help?* Use /support to reach our team.`;
    await ctx.reply(text, { parse_mode: 'Markdown' });
  });
};
