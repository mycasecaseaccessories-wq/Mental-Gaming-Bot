/**
 * Referral Campaign — user progress view + owner admin panel.
 * "Invite N friends → get reward" with per-user & campaign-wide limits.
 */
const { Markup } = require('telegraf');
const { adminOnly, hasManagerRole } = require('../middlewares/adminCheck');
const { auditLog } = require('../services/logger');
const { rewardText } = require('../services/RefCampaignService');
const { getOrCreateCode, getReferralLink } = require('../services/ReferralService');
const RefCampaign = require('../models/RefCampaign');
const RefCampaignEntry = require('../models/RefCampaignEntry');
const Referral = require('../models/Referral');
const Product = require('../models/Product');
const { config } = require('../../config/settings');

function esc(s) {
  return String(s == null ? '' : s).replace(/([_*`\[])/g, '\\$1');
}
function wizardCancelKeyboard() {
  return Markup.inlineKeyboard([[Markup.button.callback('❌ Cancel', 'rcw_cancel')]]);
}
function bar(cur, total, len = 10) {
  const filled = Math.min(len, Math.round((cur / total) * len));
  return '▰'.repeat(filled) + '▱'.repeat(len - filled);
}
function campaignReminder(camp) {
  const reward = rewardText(camp);
  const topup = Number(camp.minRefereeTopup || 0);
  const topupLine = topup > 0
    ? `💰 ${reward} ရရှိနိုင်ဖို့ ${topup.toLocaleString()} KS ငွေဖြည့်ဖို့ မမေ့နဲ့နော်။`
    : `🎁 ${reward} ရရှိနိုင်ဖို့ ဒီ campaign မှာ ဆက်လက်ပါဝင်ပေးပါနော်။`;
  return `🎯 *Referral Campaign Reminder*\n\n` +
    `သင့်သူငယ်ချင်းက သင့်ကို referral campaign မှာ ဖိတ်ထားပါတယ်။\n` +
    `👥 *${camp.requiredRefs} ယောက်* ပြည့်ရင်\n` +
    `🏆 *${reward}* ရရှိနိုင်ပါတယ်။\n\n` +
    topupLine +
    (camp.minRefereeAgeDays > 0 ? `\n🛡️ Account သက်တမ်း အနည်းဆုံး ${camp.minRefereeAgeDays} ရက် လိုအပ်ပါတယ်။` : '') +
    `\n\n✅ ငွေဖြည့်ပြီးနောက် campaign progress ထဲမှာ valid ref အဖြစ် တွက်ပေးပါမယ်။`;
}

// ── User view ────────────────────────────────────────────────────────────────

async function showUserCampaign(ctx) {
  const campaigns = await RefCampaign.getActiveMany();
  if (!campaigns.length) {
    return ctx.reply(
      `🎯 *Referral Campaign*\n\n_လက်ရှိ campaign မရှိသေးပါ။ ကြေညာတဲ့အခါ ပြန်ကြည့်ပေးပါ။_\n\n👥 ပုံမှန် referral commission ကတော့ အမြဲရနေပါတယ် — /referral`,
      { parse_mode: 'Markdown' }
    );
  }
  const [entries, user] = await Promise.all([
    RefCampaignEntry.find({
      campaignId: { $in: campaigns.map((campaign) => campaign._id) },
      telegramId: ctx.from.id,
    }).lean(),
    require('../models/User').findOne({ telegramId: ctx.from.id }).select('_id referralCode').lean(),
  ]);
  let referralLink = null;
  if (user) {
    const code = user.referralCode || await getOrCreateCode(ctx.from.id);
    referralLink = getReferralLink(code);
  }
  const entryByCampaign = new Map(entries.map((entry) => [String(entry.campaignId), entry]));
  const sections = await Promise.all(campaigns.map(async (camp) => {
    const entry = entryByCampaign.get(String(camp._id));
    const counted = entry?.countedRefs || 0;
    const claimed = entry?.rewardsClaimed || 0;
    const quotaLeft = camp.totalRewardLimit > 0 ? camp.totalRewardLimit - camp.totalRewardsClaimed : null;
    const participants = entry?.participants || [];
    const pending = participants.filter((p) => p.status === 'pending').length;
    const rejected = participants.filter((p) => p.status === 'rejected').length;
    const qualified = participants.filter((p) => p.status === 'qualified').length;
    return `🎯 *${esc(camp.title)}*\n\`━━━━━━━━━━━━━━━━━━━━━━\`\n\n` +
      `🏆 ဆု: *${esc(rewardText(camp))}* (ref *${camp.requiredRefs} ယောက်* ပြည့်တိုင်း)\n` +
      `📊 Campaign progress: ${bar(counted, camp.requiredRefs)}  *${counted}/${camp.requiredRefs}*\n` +
      `👥 Campaign refs: *${qualified} valid* · *${pending} pending*${rejected ? ` · *${rejected} rejected*` : ''}\n` +
      (claimed > 0 ? `🎁 ရပြီးသားဆု: *${claimed} ခု*\n` : '') +
      (camp.maxDailyInvites > 0 ? `📅 တစ်ရက် limit: ${camp.maxDailyInvites} ယောက်\n` : '') +
      (camp.maxRewardsPerUser > 0 ? `🎁 ဆုအများဆုံး: ${camp.maxRewardsPerUser} ခု\n` : '') +
      (quotaLeft !== null ? `⏳ ဆုလက်ကျန်: *${quotaLeft} ခု*\n` : '');
  }));
  const text = `🎯 *Referral Campaigns*\n\n${sections.join('\n')}` +
    `\n_Campaign pending က ဒီ campaign စပြီးနောက် ဝင်လာသော referral များကိုသာ ပြပါတယ်။_\n` +
    `_Valid progress က first top-up နှင့် account-age rule များ ပြည့်မှသာ တက်ပါတယ်။_\n` +
    `🔗 သင့် Campaign Link: \`${referralLink || 'မရသေးပါ'}\``;
  await ctx.reply(text, {
    parse_mode: 'Markdown',
    ...Markup.inlineKeyboard([
      ...campaigns.flatMap((camp) => {
        const entry = entryByCampaign.get(String(camp._id));
        return (entry?.participants || []).filter((p) => p.status === 'pending').slice(0, 10).map((p) => [
          Markup.button.callback(`📨 Remind ref ${String(p.telegramId).slice(-4)}`, `rc_remind:${camp._id}:${p.telegramId}`),
        ]);
      }),
      [Markup.button.callback('📤 Share Campaign Link', 'rc_user_link')],
      [Markup.button.callback('🔄 Refresh Campaign', 'rc_user_refresh')],
    ]),
  });
}

// ── Admin panel ──────────────────────────────────────────────────────────────

async function buildAdminPanel() {
  const camp = await RefCampaign.getActive();
  let text = `🎯 *Referral Campaign — Admin*\n\`━━━━━━━━━━━━━━━━━━━━━━\`\n\n`;
  const rows = [];
  if (camp) {
    const participants = await RefCampaignEntry.countDocuments({ campaignId: camp._id });
    text +=
      `🟢 *${esc(camp.title)}* (ဖွင့်ထား)\n\n` +
      `🏆 ဆု: ${esc(rewardText(camp))} / ref ${camp.requiredRefs} ယောက်\n` +
      `👥 Max ref per user: ${camp.maxInvitesPerUser || '∞'}\n` +
      `📅 Daily ref limit: ${camp.maxDailyInvites || '∞'} / user\n` +
      `🎁 Max ဆု per user: ${camp.maxRewardsPerUser || '∞'}\n` +
      `📦 ဆုစုစုပေါင်း limit: ${camp.totalRewardLimit || '∞'} (ပေးပြီး ${camp.totalRewardsClaimed})\n` +
      `🛡 ဖိတ်ခံရသူ acc သက်တမ်း: ${camp.minRefereeAgeDays > 0 ? `≥ ${camp.minRefereeAgeDays} ရက် (ID ခန့်မှန်း)` : 'မစစ်ပါ'}\n` +
      `💰 ဖိတ်ခံရသူ ပထမ topup: ${camp.minRefereeTopup > 0 ? `≥ ${camp.minRefereeTopup.toLocaleString()} KS` : 'မစစ်ပါ'}\n` +
      `🙋 ပါဝင်သူ: ${participants} ယောက်\n\n` +
      `_Campaign ပိတ်ရင် မပြည့်သေးတဲ့ progress တွေ ပျက်မယ် — နောက် campaign မှာ အသစ်ပြန်စမယ်။_`;
    rows.push([Markup.button.callback('⏹ Campaign ပိတ်မယ်', 'rc_end')]);
    rows.push([Markup.button.callback('📊 Top ပါဝင်သူများ', 'rc_top')]);
  } else {
    const last = await RefCampaign.findOne({ isActive: false }).sort({ endedAt: -1 });
    text += `_လက်ရှိ ဖွင့်ထားတဲ့ campaign မရှိပါ။_\n`;
    if (last) text += `\nနောက်ဆုံး: "${esc(last.title)}" — ဆု ${last.totalRewardsClaimed} ခု ပေးခဲ့ (${last.endReason === 'quota_full' ? 'ဆုပြည့်လို့ပိတ်' : 'ကိုယ်တိုင်ပိတ်'})`;
    rows.push([Markup.button.callback('➕ Campaign အသစ် စမယ်', 'rc_new')]);
  }
  rows.push([Markup.button.callback('🔄 Refresh', 'rc_panel')]);
  return { text, keyboard: Markup.inlineKeyboard(rows) };
}

async function editOrReply(ctx, text, keyboard) {
  try {
    await ctx.editMessageText(text, { parse_mode: 'Markdown', ...keyboard });
  } catch (e) {
    if (String(e?.description || e?.message || '').includes('message is not modified')) return;
    await ctx.reply(text, { parse_mode: 'Markdown', ...keyboard });
  }
}

module.exports = function registerRefCampaign(bot) {
  // ══ USER ═══════════════════════════════════════════════════════════════════
  bot.command('campaign', showUserCampaign);
  bot.hears(['🎯 Campaign', '🎯 ကမ်ပိန်း'], showUserCampaign);
  bot.action('rc_user', async (ctx) => { await ctx.answerCbQuery(); return showUserCampaign(ctx); });
  bot.action('rc_user_refresh', async (ctx) => {
    await ctx.answerCbQuery('Refreshing...');
    return showUserCampaign(ctx);
  });
  bot.action(/^rc_remind:([^:]+):(\d+)$/, async (ctx) => {
    await ctx.answerCbQuery('Reminder ပို့နေပါတယ်...');
    const [, campaignId, refereeTelegramId] = ctx.match;
    const entry = await RefCampaignEntry.findOne({ campaignId, telegramId: ctx.from.id });
    const participant = entry?.participants?.find((p) => String(p.telegramId) === String(refereeTelegramId) && p.status === 'pending');
    if (!participant) return ctx.reply('❌ ဒီ campaign ထဲမှာ pending referral မတွေ့ပါ။');
    const camp = await RefCampaign.findById(campaignId);
    if (!camp || !camp.isActive) return ctx.reply('❌ ဒီ campaign မရှိတော့ပါ။');
    try {
      await ctx.telegram.sendMessage(Number(refereeTelegramId), campaignReminder(camp), { parse_mode: 'Markdown' });
      await RefCampaignEntry.updateOne({ _id: entry._id, 'participants.telegramId': Number(refereeTelegramId) }, { $set: { 'participants.$.lastNotifiedAt': new Date() } });
      return ctx.reply(`✅ Ref ${String(refereeTelegramId).slice(-4)} ကို campaign reminder ပို့ပြီးပါပြီ။`);
    } catch (err) {
      return ctx.reply('❌ Reminder ပို့မရပါ။ ဖိတ်ခံရသူက bot ကို block လုပ်ထားခြင်း သို့မဟုတ် /start မလုပ်ရသေးခြင်း ဖြစ်နိုင်ပါတယ်။');
    }
  });
  bot.action('rc_user_link', async (ctx) => {
    await ctx.answerCbQuery();
    const code = await getOrCreateCode(ctx.from.id);
    const link = getReferralLink(code);
    const shareText = '🎯 Referral Campaign မှာ ပါဝင်ပြီး ဆုရယူလိုက်ပါ!';
    return ctx.reply(`🔗 *သင့် Referral Link*\n\n\`${link}\`\n\nဒီ link ကို သူငယ်ချင်းများထံ share လုပ်ပါ။`, {
      parse_mode: 'Markdown',
      ...Markup.inlineKeyboard([[Markup.button.url('📤 Share Now', `https://t.me/share/url?url=${encodeURIComponent(link)}&text=${encodeURIComponent(shareText)}`)]]),
    });
  });

  // ══ ADMIN (Owner) ══════════════════════════════════════════════════════════
  const adminPanel = async (ctx) => {
    const { text, keyboard } = await buildAdminPanel();
    await ctx.reply(text, { parse_mode: 'Markdown', ...keyboard });
  };
  // The main menu uses the same label for everyone. Route admins to the
  // management panel and regular users to the campaign/progress view; using
  // adminOnly() as the first handler would stop regular users with Access denied.
  bot.hears('🎯 Ref Campaign', async (ctx) => {
    const isAdmin = await require('../services/AdminService').isAdmin(ctx.from?.id);
    return isAdmin ? adminPanel(ctx) : showUserCampaign(ctx);
  });
  bot.command('refcamp', adminOnly(), adminPanel);

  bot.action('rc_panel', adminOnly(), async (ctx) => {
    await ctx.answerCbQuery();
    const { text, keyboard } = await buildAdminPanel();
    await editOrReply(ctx, text, keyboard);
  });

  bot.action('rcw_cancel', adminOnly(), async (ctx) => {
    ctx.session.rcAdmin = null;
    await ctx.answerCbQuery('ဖျက်ပြီးပါပြီ');
    return ctx.reply('❌ Ref Campaign ဖန်တီးမှုကို ပယ်ဖျက်လိုက်ပါပြီ။', Markup.inlineKeyboard([[Markup.button.callback('🎯 Panel', 'rc_panel')]]));
  });

  bot.action('rc_new', adminOnly(), async (ctx) => {
    await ctx.answerCbQuery();
    // Multiple campaigns may run at the same time; each keeps separate progress.
    ctx.session.rcAdmin = { step: 'title' };
    await ctx.reply(
      `➕ *Campaign အသစ်*\n\nStep 1/9: *Campaign နာမည်* ရိုက်ပါ:\n_(ဥပမာ "မိတ်ဆွေ ၅ ယောက်ခေါ် VPN အလကားရ")_`,
      { parse_mode: 'Markdown', ...wizardCancelKeyboard() }
    );
  });

  bot.action('rc_end', adminOnly(), async (ctx) => {
    await ctx.answerCbQuery();
    await ctx.reply(
      `⏹ Campaign ပိတ်မှာ သေချာလား?\n\n_မပြည့်သေးတဲ့ progress အားလုံး ပျက်သွားမယ်။ နောက် campaign စရင် အားလုံး 0 ကနေ ပြန်စမယ်။_`,
      Markup.inlineKeyboard([
        [Markup.button.callback('✅ ပိတ်မယ်', 'rc_endyes')],
        [Markup.button.callback('❌ မပိတ်တော့ဘူး', 'rc_panel')],
      ])
    );
  });

  bot.action('rc_endyes', adminOnly(), async (ctx) => {
    const camp = await RefCampaign.getActive();
    if (!camp) return ctx.answerCbQuery('မရှိပါ', { show_alert: true });
    camp.isActive = false;
    camp.endedAt = new Date();
    camp.endReason = 'manual';
    await camp.save();
    await auditLog(ctx.from.id, 'END_REF_CAMPAIGN', camp._id.toString(), 'System', { title: camp.title });
    await ctx.answerCbQuery('⏹ ပိတ်ပြီးပါပြီ');
    const { text, keyboard } = await buildAdminPanel();
    await editOrReply(ctx, text, keyboard);
  });

  bot.action('rc_top', adminOnly(), async (ctx) => {
    await ctx.answerCbQuery();
    const camps = await RefCampaign.getActiveMany();
    if (!camps.length) return ctx.reply('❌ ဖွင့်ထားတဲ့ campaign မရှိပါ။');
    const blocks = [];
    for (const camp of camps) {
      const top = await RefCampaignEntry.find({ campaignId: camp._id }).sort({ totalRefs: -1, updatedAt: 1 }).limit(20).lean();
      blocks.push(`🎯 *${esc(camp.title)}*\n` + (top.length
        ? top.map((e, i) => `${i + 1}. ID: ${e.telegramId} — valid refs: ${e.totalRefs}, progress: ${e.countedRefs}/${camp.requiredRefs}, ဆု: ${e.rewardsClaimed}`).join('\n')
        : '🙋 သတ်မှတ်ချက်ပြည့်ပြီး campaign ထဲဝင်ထားသူ မရှိသေးပါ။'));
    }
    await ctx.reply(`📊 *Campaign ပါဝင်သူများ*\n\n${blocks.join('\n\n')}`, { parse_mode: 'Markdown' });
  });

  // ── Admin wizard text steps ─────────────────────────────────────────────────
  bot.on('text', async (ctx, next) => {
    const st = ctx.session?.rcAdmin;
    if (!st || !(await hasManagerRole(ctx.from.id))) return next();
    const input = ctx.message.text.trim();

    if (st.step === 'title') {
      st.title = input;
      st.step = 'refs';
      return ctx.reply(`Step 2/9: ဆုတစ်ခုရဖို့ *ref ဘယ်နှစ်ယောက်* လိုမလဲ? (ဥပမာ 5)`, { parse_mode: 'Markdown', ...wizardCancelKeyboard() });
    }
    if (st.step === 'refs') {
      const n = parseInt(input, 10);
      if (!n || n < 1) return ctx.reply('❌ ကိန်းဂဏန်း ရိုက်ပါ (ဥပမာ 5):', wizardCancelKeyboard());
      st.requiredRefs = n;
      st.step = 'rtype';
      return ctx.reply(
        `Step 3/9: *ဆု အမျိုးအစား* ရွေးပါ:`,
        Markup.inlineKeyboard([
          [Markup.button.callback('🪙 MC (Mental Coins)', 'rcw_type:mc')],
          [Markup.button.callback('💵 KS (Wallet ငွေ)', 'rcw_type:ks')],
          [Markup.button.callback('🎁 Bot Product (အခမဲ့ ဝယ်ခွင့်)', 'rcw_type:product_free')],
          [Markup.button.callback('🏷️ Bot Product (သတ်မှတ်ဈေးနဲ့ ဝယ်ခွင့်)', 'rcw_type:product_price')],
          [Markup.button.callback('📦 Product (ကိုယ်တိုင်ပို့)', 'rcw_type:product')],
        ])
      );
    }
    if (st.step === 'ramount') {
      const n = parseInt(input.replace(/[^\d]/g, ''), 10);
      if (!n || n < 1) return ctx.reply('❌ ကိန်းဂဏန်း ရိုက်ပါ:', wizardCancelKeyboard());
      st.rewardAmount = n;
      st.step = 'maxinv';
      return ctx.reply(`Step 5/9: တစ်ယောက်လျှင် *ref အများဆုံး ဘယ်နှစ်ယောက်* ထိ တွက်ပေးမလဲ?\n_(0 = ကန့်သတ်မထား)_`, { parse_mode: 'Markdown', ...wizardCancelKeyboard() });
    }
    if (st.step === 'rlabel') {
      st.rewardLabel = input;
      st.step = 'maxinv';
      return ctx.reply(`Step 5/9: တစ်ယောက်လျှင် *ref အများဆုံး ဘယ်နှစ်ယောက်* ထိ တွက်ပေးမလဲ?\n_(0 = ကန့်သတ်မထား)_`, { parse_mode: 'Markdown', ...wizardCancelKeyboard() });
    }
    if (st.step === 'rprice') {
      const n = parseInt(input.replace(/[^\d]/g, ''), 10);
      if (isNaN(n) || n < 0) return ctx.reply('❌ 0 သို့မဟုတ် ကိန်းဂဏန်း ရိုက်ပါ:', wizardCancelKeyboard());
      st.campaignPrice = n;
      st.step = 'maxinv';
      return ctx.reply(`Step 6/10: တစ်ယောက်လျှင် *ref အများဆုံး ဘယ်နှစ်ယောက်* ထိ တွက်ပေးမလဲ?\n_(0 = lifetime limit မထား)_`, { parse_mode: 'Markdown', ...wizardCancelKeyboard() });
    }
    if (st.step === 'maxinv') {
      const n = parseInt(input, 10);
      if (isNaN(n) || n < 0) return ctx.reply('❌ 0 သို့ ကိန်းဂဏန်း ရိုက်ပါ:', wizardCancelKeyboard());
      st.maxInvitesPerUser = n;
      st.step = 'dailymax';
      return ctx.reply(`Step 7/10: တစ်ရက်လျှင် *အများဆုံး ဘယ်နှစ်ယောက်* ကို valid ref အဖြစ် တွက်ပေးမလဲ?\n_(ဥပမာ 10 — ကျော်သွားရင် ဒီနေ့မတွက်ဘဲ နောက်နေ့မှာ ပြန်တွက်မယ်။ 0 = ကန့်သတ်မထား)_`, { parse_mode: 'Markdown', ...wizardCancelKeyboard() });
    }
    if (st.step === 'dailymax') {
      const n = parseInt(input, 10);
      if (isNaN(n) || n < 0) return ctx.reply('❌ 0 သို့မဟုတ် ကိန်းဂဏန်း ရိုက်ပါ:', wizardCancelKeyboard());
      st.maxDailyInvites = n;
      st.step = 'maxrew';
      return ctx.reply(`Step 8/10: တစ်ယောက်လျှင် *ဆု အများဆုံး ဘယ်နှစ်ခု* လဲရမလဲ?\n_(0 = ကန့်သတ်မထား၊ များသောအားဖြင့် 1)_`, { parse_mode: 'Markdown', ...wizardCancelKeyboard() });
    }
    if (st.step === 'maxrew') {
      const n = parseInt(input, 10);
      if (isNaN(n) || n < 0) return ctx.reply('❌ 0 သို့ ကိန်းဂဏန်း ရိုက်ပါ:', wizardCancelKeyboard());
      st.maxRewardsPerUser = n;
      st.step = 'quota';
      return ctx.reply(`Step 7/9: Campaign တစ်ခုလုံးမှာ *ဆု စုစုပေါင်း ဘယ်နှစ်ခု* ပေးမလဲ?\n_(ပြည့်တာနဲ့ campaign အလိုအလျောက် ပိတ်မယ်။ 0 = ကန့်သတ်မထား)_`, { parse_mode: 'Markdown', ...wizardCancelKeyboard() });
    }
    if (st.step === 'quota') {
      const n = parseInt(input, 10);
      if (isNaN(n) || n < 0) return ctx.reply('❌ 0 သို့ ကိန်းဂဏန်း ရိုက်ပါ:', wizardCancelKeyboard());
      st.totalRewardLimit = n;
      st.step = 'minage';
      return ctx.reply(
        `Step 8/9: ဖိတ်ခံရသူရဲ့ *Telegram account သက်တမ်း အနည်းဆုံး ဘယ်နှစ်ရက်* ရှိရမလဲ?\n_(Account အသစ်စက်စက်နဲ့ လိမ်ခေါ်တာ ကာကွယ်ဖို့ — ID ကနေ ခန့်မှန်းတွက်ပါတယ်။ 0 = မစစ်ဘူး၊ ဥပမာ 90 = ၃ လ)_`,
        { parse_mode: 'Markdown', ...wizardCancelKeyboard() }
      );
    }
    if (st.step === 'minage') {
      const n = parseInt(input, 10);
      if (isNaN(n) || n < 0) return ctx.reply('❌ 0 သို့ ကိန်းဂဏန်း ရိုက်ပါ (ဥပမာ 90):', wizardCancelKeyboard());
      st.minRefereeAgeDays = n;
      st.step = 'mintopup';
      return ctx.reply(
        `Step 9/9: ဖိတ်ခံရသူက campaign မှာ တွက်ဖို့ *ပထမ ငွေဖြည့် အနည်းဆုံး ဘယ်လောက်* (KS) ရှိရမလဲ?\n_(လိမ်ခေါ်တာ / အသေးစား topup နဲ့ ဆုလုတာ ကာကွယ်ဖို့ — 0 = မစစ်ဘူး၊ ဥပမာ 10000)_\n_ℹ️ ပုံမှန် referral commission ကတော့ ဒီစည်းနဲ့ မသက်ဆိုင်ပါ။_`,
        { parse_mode: 'Markdown', ...wizardCancelKeyboard() }
      );
    }
    if (st.step === 'mintopup') {
      const n = parseInt(input.replace(/[^\d]/g, ''), 10);
      if (isNaN(n) || n < 0) return ctx.reply('❌ 0 သို့ ကိန်းဂဏန်း ရိုက်ပါ (ဥပမာ 10000):', wizardCancelKeyboard());
      ctx.session.rcAdmin = null;
      const camp = await RefCampaign.create({
        title: st.title,
        requiredRefs: st.requiredRefs,
        rewardType: st.rewardType,
        rewardAmount: st.rewardAmount || 0,
        rewardLabel: st.rewardLabel || '',
        rewardProductId: st.rewardProductId || null,
        campaignPrice: st.campaignPrice ?? null,
        maxInvitesPerUser: st.maxInvitesPerUser,
        maxDailyInvites: st.maxDailyInvites || 0,
        maxRewardsPerUser: st.maxRewardsPerUser,
        totalRewardLimit: st.totalRewardLimit,
        minRefereeAgeDays: st.minRefereeAgeDays || 0,
        minRefereeTopup: n,
      });
      await auditLog(ctx.from.id, 'CREATE_REF_CAMPAIGN', camp._id.toString(), 'System', { title: camp.title });
      return ctx.reply(
        `✅ *Campaign စတင်ပြီးပါပြီ!*\n\n🎯 ${esc(camp.title)}\n🏆 ${esc(rewardText(camp))} / ref ${camp.requiredRefs} ယောက်\n👥 Max ref/user: ${camp.maxInvitesPerUser || '∞'}  •  🎁 Max ဆု/user: ${camp.maxRewardsPerUser || '∞'}\n📦 ဆုစုစုပေါင်း: ${camp.totalRewardLimit || '∞'}\n🛡 ဖိတ်ခံရသူ acc သက်တမ်း: ${camp.minRefereeAgeDays > 0 ? `≥ ${camp.minRefereeAgeDays} ရက်` : 'မစစ်ပါ'}\n💰 ဖိတ်ခံရသူ ပထမ topup: ${camp.minRefereeTopup > 0 ? `≥ ${camp.minRefereeTopup.toLocaleString()} KS` : 'မစစ်ပါ'}\n\n_ဝယ်သူတွေကို /launchbroadcast နဲ့ ကြေညာပေးပါ — သူတို့က /campaign နဲ့ progress ကြည့်နိုင်ပါတယ်။_`,
        { parse_mode: 'Markdown', ...Markup.inlineKeyboard([[Markup.button.callback('🎯 Panel', 'rc_panel')]]) }
      );
    }
    return next();
  });

  // Reward type selector (wizard step 3→4)
  bot.action(/^rcw_type:(mc|ks|product|product_free|product_price)$/, adminOnly(), async (ctx) => {
    await ctx.answerCbQuery();
    const st = ctx.session?.rcAdmin;
    if (!st || st.step !== 'rtype') return;
    st.rewardType = ctx.match[1];
    if (st.rewardType === 'product') {
      st.step = 'rlabel';
      return ctx.reply(`Step 4/9: *ဆု product နာမည်* ရိုက်ပါ:\n_(ဥပမာ "ExpressVPN 1 Month" — ဆုရသူကို admin က ကိုယ်တိုင် ပို့ရပါမယ်)_`, { parse_mode: 'Markdown', ...wizardCancelKeyboard() });
    }
    if (st.rewardType === 'product_free' || st.rewardType === 'product_price') {
      const prods = await Product.find({ isActive: true }).sort({ sortOrder: 1, name: 1 }).limit(30);
      if (!prods.length) {
        st.rewardType = null;
        return ctx.reply('❌ Bot ထဲမှာ ရောင်းနေတဲ့ product မရှိသေးပါ။ Product အရင်ထည့်ပြီးမှ ဒီဆုအမျိုးအစားကို သုံးပါ။');
      }
      st.step = 'rprod';
      const rows = prods.map((p) => [
        Markup.button.callback(`${p.name} — ${p.finalPrice.toLocaleString()} KS`, `rcw_prod:${p._id}`),
      ]);
      return ctx.reply(
        `Step 4/10: *Campaign Product* ရွေးပါ:\n_(ref ပြည့်တဲ့သူဟာ ဒီ product ကို ၁ ကြိမ် ${st.rewardType === 'product_free' ? 'အခမဲ့' : 'သတ်မှတ်ဈေးနဲ့'} ဝယ်လို့ရမယ် — coupon အလိုအလျောက် ထုတ်ပေးပါမယ်)_`,
        { parse_mode: 'Markdown', ...Markup.inlineKeyboard(rows) }
      );
    }
    st.step = 'ramount';
    return ctx.reply(`Step 4/9: *ဆု ပမာဏ* ရိုက်ပါ (${st.rewardType === 'mc' ? 'MC' : 'KS'}):`, { parse_mode: 'Markdown', ...wizardCancelKeyboard() });
  });

  // Product picker for product_free reward (wizard step 4→5)
  bot.action(/^rcw_prod:([a-f0-9]{24})$/, adminOnly(), async (ctx) => {
    await ctx.answerCbQuery();
    const st = ctx.session?.rcAdmin;
    if (!st || st.step !== 'rprod') return;
    const p = await Product.findById(ctx.match[1]);
    if (!p) return ctx.reply('❌ Product မတွေ့ပါ။ ပြန်ရွေးပါ။');
    st.rewardProductId = p._id;
    st.rewardLabel = p.name;
    if (st.rewardType === 'product_price') {
      st.step = 'rprice';
      return ctx.reply(`✅ Campaign Product: *${esc(p.name)}*\n\nStep 5/10: Ref ပြည့်သူ ဝယ်ရမယ့် *campaign price* (KS) ရိုက်ပါ:`, { parse_mode: 'Markdown', ...wizardCancelKeyboard() });
    }
    st.step = 'maxinv';
    return ctx.reply(
      `✅ ဆု Product: *${esc(p.name)}* (${st.rewardType === 'product_free' ? 'အခမဲ့' : 'သတ်မှတ်ဈေး'})\n\nStep 5/10: တစ်ယောက်လျှင် *ref အများဆုံး ဘယ်နှစ်ယောက်* ထိ တွက်ပေးမလဲ?\n_(0 = ကန့်သတ်မထား)_`,
      { parse_mode: 'Markdown', ...wizardCancelKeyboard() }
    );
  });
};
