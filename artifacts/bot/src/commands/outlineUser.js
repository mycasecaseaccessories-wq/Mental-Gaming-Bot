/**
 * outlineUser.js — 🌐 Outline VPN in-bot hub (customer side).
 * Replaces the old redirect to an external VPN bot. Trial, package
 * purchase, my keys, renew, region change and guide all happen here,
 * backed by VpnService + the existing KS wallet.
 */
const { Markup } = require('telegraf');
const OutlineServer = require('../models/OutlineServer');
const OutlinePlan = require('../models/OutlinePlan');
const OutlineKey = require('../models/OutlineKey');
const OutlineFreeConfig = require('../models/OutlineFreeConfig');
const Vpn = require('../services/VpnService');
const { t } = require('../utils/i18n');
const Nav = require('../services/NavigationService');
const ALLOWED_MONTHS = [1, 3, 6, 12];

const ks = (n) => `${Number(n || 0).toLocaleString()} Ks`;

// Outline cannot enforce a per-key device count, so a plan's device
// number is a fair-use guideline, not a technical limit. Say so wherever
// the plan is sold/shown instead of implying enforcement that does not
// exist (customers sharing a key share its data/speed either way).
function deviceFairUseNotice(plan) {
  if (!plan?.deviceLimit) return '';
  return `📱 Device ${plan.deviceLimit} ခုစာ package ပါ — ဒါက fair-use လမ်းညွှန်ချက်ဖြစ်ပြီး Outline က device အရေအတွက်ကို အလိုအလျောက် မကန့်သတ်နိုင်ပါ။ Key မျှသုံးရင် data/speed မျှသုံးရပါမယ်။`;
}
const esc = (s) => String(s || '').replace(/([_*`[\]])/g, '\\$1');

function hubKeyboard(ctx) {
  return Markup.inlineKeyboard([
    [Markup.button.callback(t(ctx, 'vpn.trial'), 'vpn_trial'),
     Markup.button.callback(t(ctx, 'vpn.buy'), 'vpn_buy')],
    [Markup.button.callback(t(ctx, 'vpn.my_keys'), 'vpn_keys'),
     Markup.button.callback(t(ctx, 'vpn.renew'), 'vpn_renew_list')],
    [Markup.button.callback(t(ctx, 'vpn.region'), 'vpn_region_list'),
     Markup.button.callback(t(ctx, 'vpn.guide'), 'vpn_guide')],
    [Markup.button.callback('🏠 ပင်မ Menu', 'nav:home')],
  ]);
}

async function showHub(ctx, edit = false) {
  await Vpn.ensureDefaultPlans().catch(() => {});
  const servers = await OutlineServer.getActive().catch(() => []);
  const user = ctx.user;
  const statusLine = servers.length
    ? servers.map((s) => `${s.flag || '🌐'} ${esc(s.region || s.name)} ${s.isOnline ? '🟢' : '🟡'} ${s.loadPercent || 0}%`).join(' · ')
    : '🟡 Server မကြာမီ ရရှိနိုင်မည်';
  const trialLine = user?.vpnTrialClaimedAt ? '' : '\n🎁 Free Trial ရယူနိုင်ပါတယ်';
  const text =
    `🌐 *Outline VPN*\n━━━━━━━━━━━━━━━━━━━\n` +
    `Server: ${statusLine}\n` +
    `💰 Wallet: *${ks(user?.balanceKS)}*${trialLine}`;
  if (edit && ctx.callbackQuery) {
    return ctx.editMessageText(text, { parse_mode: 'Markdown', ...hubKeyboard(ctx) })
      .catch(() => ctx.reply(text, { parse_mode: 'Markdown', ...hubKeyboard(ctx) }));
  }
  return ctx.reply(text, { parse_mode: 'Markdown', ...hubKeyboard(ctx) });
}

function keyCardText(key) {
  const server = key.serverId || {};
  const plan = key.planId || {};
  const usedGb = ((key.usedBytes || 0) / Vpn.GB).toFixed(1);
  const total = key.dataLimitGb ? `${Number(key.dataLimitGb.toFixed(1))}GB` : 'Unlimited';
  const left = Vpn.daysLeft(key.expiresAt);
  const expiry = key.expiresAt ? new Date(key.expiresAt).toISOString().slice(0, 10) : '—';
  return (
    `🔑 *${esc(server.flag || '🌐')} ${esc(server.region || server.name || 'VPN')}*` +
    `${key.isFree ? ' · 🎁 Trial' : plan.name ? ` · ${esc(plan.name)}` : ''}\n` +
    `${Vpn.usageBar(key.usedBytes, key.dataLimitGb)} ${usedGb}GB / ${total}\n` +
    `⏳ ကျန်ရက်: ${left === null ? '∞' : `${left} ရက်`} (${expiry} ကုန်)\n` +
    `\`${key.accessUrl}\``
  );
}

async function myKeys(ctx, mode = 'keys') {
  const keys = await OutlineKey.find({ telegramId: ctx.from.id, status: 'active', isDisabled: { $ne: true }, deletePending: { $ne: true } })
    .populate('serverId').populate('planId').sort({ createdAt: -1 });
  if (!keys.length) {
    return ctx.reply(
      '🔑 Active key မရှိသေးပါ။\n🎁 Free Trial ယူပါ (သို့) 📦 Package ဝယ်ပါ။',
      { parse_mode: 'Markdown', ...hubKeyboard(ctx) }
    );
  }
  for (const key of keys) {
    const rows = [];
    if (mode === 'renew') {
      if (key.planId) rows.push([1, 3, 6, 12].map((m) =>
        Markup.button.callback(`${m} လ`, `vpn_renew:${key._id}:${m}`)));
    } else if (mode === 'region') {
      rows.push([Markup.button.callback('🔀 Region ရွေးရန်', `vpn_region:${key._id}`)]);
    } else {
      rows.push([
        Markup.button.callback('🔄 Renew', `vpn_renew_pick:${key._id}`),
        Markup.button.callback('🔀 Region ချိန်း', `vpn_region:${key._id}`),
      ]);
    }
    rows.push(Nav.backHomeRow('vpn_hub', t(ctx, 'vpn.back')));
    await ctx.reply(keyCardText(key), {
      parse_mode: 'Markdown',
      ...Markup.inlineKeyboard(rows),
    });
  }
}

module.exports = function register(bot) {
  bot.hears('🌐 Outline VPN', (ctx) => showHub(ctx));
  bot.command(['vpn', 'outline'], (ctx) => showHub(ctx));
  bot.action('store_vpn', async (ctx) => { await ctx.answerCbQuery(); await showHub(ctx); });
  bot.action('vpn_hub', async (ctx) => { await ctx.answerCbQuery(); await showHub(ctx, true); });

  bot.action('vpn_trial', async (ctx) => {
    await ctx.answerCbQuery();
    const cfg = await OutlineFreeConfig.get();
    if (!cfg.enabled) return ctx.reply('🎁 Free Trial ကို လက်ရှိ ပိတ်ထားပါတယ်။');
    if (ctx.user?.vpnTrialClaimedAt) {
      return ctx.reply('🎁 Free Trial ကို ယူပြီးသားဖြစ်ပါတယ် — တစ်ယောက် တစ်ခါပဲ ရပါတယ်။\n📦 Package ဝယ်ပြီး ဆက်သုံးနိုင်ပါတယ်။',
        hubKeyboard(ctx));
    }
    return ctx.reply(
      `🎁 *Free Trial — ${cfg.dataLimitGb}GB / ${cfg.durationDays} ရက်*\n\n` +
      `• တစ်ယောက် တစ်ခါပဲ ရမယ်\n` +
      `• သက်တမ်း (သို့) data ကုန်ရင် key အလိုအလျောက် ပျက်မယ်\n` +
      `• Outline app ထဲ key ထည့်ပြီး သုံးရမယ်`,
      { parse_mode: 'Markdown', ...Markup.inlineKeyboard([
        [Markup.button.callback('✅ Trial ယူမယ်', 'vpn_trial_claim')],
        Nav.backHomeRow('vpn_hub', t(ctx, 'vpn.back')),
      ]) }
    );
  });

  bot.action('vpn_trial_claim', async (ctx) => {
    await ctx.answerCbQuery('🎁 Trial key ထုတ်နေပါတယ်…');
    try {
      const res = await Vpn.claimTrial(ctx.user);
      if (!res.ok) {
        const msg = res.reason === 'no_server'
          ? '🟡 Server မကြာမီ ရရှိနိုင်မည် — ခဏစောင့်ပါ။'
          : '🎁 Free Trial ကို ယူပြီးသားဖြစ်ပါတယ်။';
        return ctx.reply(msg, hubKeyboard(ctx));
      }
      const key = await OutlineKey.findById(res.key._id).populate('serverId').populate('planId');
      return ctx.reply(`🎉 *Trial Key ရပါပြီ!*\n\n${keyCardText(key)}\n\nKey ကို copy လုပ်ပြီး Outline app ထဲ ထည့်ပါ။`,
        { parse_mode: 'Markdown', ...hubKeyboard(ctx) });
    } catch (err) {
      console.error('[VPN] trial claim failed:', err.message);
      return ctx.reply('❌ Trial key ထုတ်မရပါ။ ခဏနေမှ ထပ်စမ်းပါ။');
    }
  });

  bot.action('vpn_buy', async (ctx) => {
    await ctx.answerCbQuery();
    await Vpn.ensureDefaultPlans().catch(() => {});
    const servers = await OutlineServer.getActive();
    if (!servers.length) return ctx.reply('🟡 Server မကြာမီ ရရှိနိုင်မည် — ခဏစောင့်ပါ။', hubKeyboard(ctx));
    ctx.session = ctx.session || {};
    ctx.session.vpnBuy = {};
    const rows = servers.map((s) => [Markup.button.callback(
      `${s.flag || '🌐'} ${s.region || s.name} · Load ${s.loadPercent || 0}%`,
      `vpn_buy_server:${s._id}`)]);
    rows.push(Nav.backHomeRow('vpn_hub', t(ctx, 'vpn.back')));
    return ctx.reply('🌍 *Region ရွေးပါ*', { parse_mode: 'Markdown', ...Markup.inlineKeyboard(rows) });
  });

  bot.action(/^vpn_buy_server:(.+)$/, async (ctx) => {
    await ctx.answerCbQuery();
    ctx.session = ctx.session || {};
    ctx.session.vpnBuy = { serverId: ctx.match[1] };
    const plans = await OutlinePlan.getActive();
    const rows = plans.map((p) => [Markup.button.callback(
      `📦 ${p.name} · ${ks(p.priceKs)}/လ`, `vpn_buy_plan:${p._id}`)]);
    rows.push(Nav.backHomeRow('vpn_buy', t(ctx, 'vpn.back')));
    const deviceNote = plans.some((p) => p.deviceLimit)
      ? '\n\n📱 Device အရေအတွက်ပါတဲ့ package တွေက fair-use လမ်းညွှန်ချက်ပါ — Outline က device အရေအတွက်ကို အလိုအလျောက် မကန့်သတ်နိုင်ပါ။'
      : '';
    return ctx.reply(`📦 *Package ရွေးပါ*${deviceNote}`, { parse_mode: 'Markdown', ...Markup.inlineKeyboard(rows) });
  });

  bot.action(/^vpn_buy_plan:(.+)$/, async (ctx) => {
    await ctx.answerCbQuery();
    ctx.session = ctx.session || {};
    ctx.session.vpnBuy = { ...(ctx.session.vpnBuy || {}), planId: ctx.match[1] };
    const [plan, cfg] = await Promise.all([
      OutlinePlan.findById(ctx.match[1]), OutlineFreeConfig.get(),
    ]);
    if (!plan) return ctx.reply('❌ Package မတွေ့ပါ။');
    const rows = [1, 3, 6, 12].map((m) => {
      const total = Vpn.priceForMonths(plan.priceKs, m, cfg);
      const pct = Vpn.discountPctForMonths(m, cfg);
      return [Markup.button.callback(
        `📅 ${m} လ — ${ks(total)}${pct ? ` (-${pct}%)` : ''}`, `vpn_buy_months:${m}`)];
    });
    rows.push(Nav.backHomeRow('vpn_buy', t(ctx, 'vpn.back')));
    const notice = deviceFairUseNotice(plan);
    return ctx.reply(`📦 *${esc(plan.name)}* — လ အရေအတွက် ရွေးပါ${notice ? `\n\n${notice}` : ''}`,
      { parse_mode: 'Markdown', ...Markup.inlineKeyboard(rows) });
  });

  bot.action(/^vpn_buy_months:(\d+)$/, async (ctx) => {
    const months = Number(ctx.match[1]);
    if (!ALLOWED_MONTHS.includes(months)) {
      return ctx.answerCbQuery('⚠️ လ အရေအတွက် မမှန်ပါ။', { show_alert: true }).catch(() => {});
    }
    await ctx.answerCbQuery();
    ctx.session = ctx.session || {};
    ctx.session.vpnBuy = { ...(ctx.session.vpnBuy || {}), months };
    const { serverId, planId } = ctx.session.vpnBuy;
    const [server, plan, cfg] = await Promise.all([
      OutlineServer.findById(serverId), OutlinePlan.findById(planId), OutlineFreeConfig.get(),
    ]);
    if (!server || !plan) return ctx.reply('❌ အချက်အလက် မပြည့်စုံပါ — အစက ပြန်စမ်းပါ။', hubKeyboard(ctx));
    const total = Vpn.priceForMonths(plan.priceKs, months, cfg);
    const balance = ctx.user?.balanceKS || 0;
    const enough = balance >= total;
    const rows = enough
      ? [[Markup.button.callback(`✅ ဝယ်မယ် — ${ks(total)}`, 'vpn_buy_confirm')]]
      : [[Markup.button.callback(`💳 Top-up လုပ်ရန် (လို ${ks(total - balance)})`, 'vpn_topup')]];
    rows.push(Nav.backHomeRow('vpn_hub', '❌ ပယ်ဖျက်'));
    return ctx.reply(
      `🧾 *အတည်ပြုရန်*\n\n` +
      `🌍 Region: ${server.flag || '🌐'} ${esc(server.region || server.name)}\n` +
      `📦 Package: ${esc(plan.name)} × ${months} လ\n` +
      `💰 စုစုပေါင်း: *${ks(total)}*\n` +
      (deviceFairUseNotice(plan) ? `${deviceFairUseNotice(plan)}\n` : '') +
      `👛 Wallet: ${ks(balance)}${enough ? '' : `\n⚠️ ${ks(total - balance)} လိုနေပါတယ်`}`,
      { parse_mode: 'Markdown', ...Markup.inlineKeyboard(rows) }
    );
  });

  bot.action('vpn_topup', async (ctx) => {
    await ctx.answerCbQuery();
    if (ctx.scene) return ctx.scene.enter('topup_scene');
    return ctx.reply('💳 Wallet → Top Up ကနေ ငွေဖြည့်ပါ။');
  });

  bot.action('vpn_buy_confirm', async (ctx) => {
    const buy = ctx.session?.vpnBuy || {};
    ctx.session.vpnBuy = {}; // claim-first: a second tap finds nothing to buy
    await ctx.answerCbQuery('📦 Key ထုတ်နေပါတယ်…');
    try {
      const res = await Vpn.purchase(ctx.user, buy);
      if (!res.ok) {
        if (res.reason === 'insufficient') {
          return ctx.reply(`⚠️ Wallet မလောက်ပါ — ${ks(res.shortfall)} လိုနေပါတယ်။`,
            Markup.inlineKeyboard([[Markup.button.callback('💳 Top-up', 'vpn_topup')]]));
        }
        return ctx.reply('🟡 Server မကြာမီ ရရှိနိုင်မည် — ခဏစောင့်ပါ။', hubKeyboard(ctx));
      }
      ctx.session.vpnBuy = {};
      const key = await OutlineKey.findById(res.key._id).populate('serverId').populate('planId');
      return ctx.reply(`🎉 *VPN Key ရပါပြီ!* (${ks(res.total)} ဖြတ်ပြီးပါပြီ)\n\n${keyCardText(key)}\n\nKey ကို copy လုပ်ပြီး Outline app ထဲ ထည့်ပါ။`,
        { parse_mode: 'Markdown', ...hubKeyboard(ctx) });
    } catch (err) {
      console.error('[VPN] purchase failed:', err.message);
      return ctx.reply('❌ ဝယ်မရပါ — ငွေ ဖြတ်မိရင် ပြန်ဝင်ပါမယ်။ ခဏနေမှ ထပ်စမ်းပါ။');
    }
  });

  bot.action('vpn_keys', async (ctx) => { await ctx.answerCbQuery(); await myKeys(ctx, 'keys'); });
  bot.action('vpn_renew_list', async (ctx) => { await ctx.answerCbQuery(); await myKeys(ctx, 'renew'); });
  bot.action('vpn_region_list', async (ctx) => { await ctx.answerCbQuery(); await myKeys(ctx, 'region'); });

  bot.action(/^vpn_renew_pick:(.+)$/, async (ctx) => {
    await ctx.answerCbQuery();
    const key = await OutlineKey.findOne({ _id: ctx.match[1], telegramId: ctx.from.id }).populate('planId');
    if (!key?.planId) return ctx.reply('🔄 ဒီ key ကို renew လုပ်မရပါ (Trial key ဖြစ်နိုင်ပါတယ်)။');
    const cfg = await OutlineFreeConfig.get();
    const rows = [1, 3, 6, 12].map((m) => [Markup.button.callback(
      `📅 ${m} လ — ${ks(Vpn.priceForMonths(key.planId.priceKs, m, cfg))}`,
      `vpn_renew:${key._id}:${m}`)]);
    rows.push(Nav.backHomeRow('vpn_hub', t(ctx, 'vpn.back')));
    return ctx.reply(`🔄 *Renew — ${esc(key.planId.name)}*`, { parse_mode: 'Markdown', ...Markup.inlineKeyboard(rows) });
  });

  bot.action(/^vpn_renew:(.+):(\d+)$/, async (ctx) => {
    if (!ALLOWED_MONTHS.includes(Number(ctx.match[2]))) {
      return ctx.answerCbQuery('⚠️ လ အရေအတွက် မမှန်ပါ။', { show_alert: true }).catch(() => {});
    }
    await ctx.answerCbQuery('🔄 Renew လုပ်နေပါတယ်…');
    try {
      const res = await Vpn.renew(ctx.user, ctx.match[1], Number(ctx.match[2]));
      if (!res.ok) {
        if (res.reason === 'insufficient') {
          return ctx.reply(`⚠️ Wallet မလောက်ပါ — ${ks(res.shortfall)} လိုနေပါတယ်။`,
            Markup.inlineKeyboard([[Markup.button.callback('💳 Top-up', 'vpn_topup')]]));
        }
        return ctx.reply('🔄 ဒီ key ကို renew လုပ်မရပါ။');
      }
      const key = await OutlineKey.findById(res.key._id).populate('serverId').populate('planId');
      return ctx.reply(`✅ *Renew ပြီးပါပြီ!* (${ks(res.total)})\n\n${keyCardText(key)}`,
        { parse_mode: 'Markdown', ...hubKeyboard(ctx) });
    } catch (err) {
      console.error('[VPN] renew failed:', err.message);
      return ctx.reply('❌ Renew မရပါ — ငွေ ဖြတ်မိရင် ပြန်ဝင်ပါမယ်။');
    }
  });

  bot.action(/^vpn_region:(.+)$/, async (ctx) => {
    await ctx.answerCbQuery();
    const key = await OutlineKey.findOne({ _id: ctx.match[1], telegramId: ctx.from.id });
    if (!key) return ctx.reply('❌ Key မတွေ့ပါ။');
    const servers = await OutlineServer.getActive();
    const others = servers.filter((s) => String(s._id) !== String(key.serverId));
    if (!others.length) {
      return ctx.reply('🔀 လက်ရှိ Region တစ်ခုတည်းပဲ ရှိသေးပါတယ် — နောက်ပိုင်း Region အများကြီး ထပ်ထည့်ပေးပါမယ်။',
        hubKeyboard(ctx));
    }
    const rows = others.map((s) => [Markup.button.callback(
      `${s.flag || '🌐'} ${s.region || s.name} · Load ${s.loadPercent || 0}%`,
      `vpn_region_to:${key._id}:${s._id}`)]);
    rows.push(Nav.backHomeRow('vpn_hub', t(ctx, 'vpn.back')));
    return ctx.reply('🔀 *Region အသစ် ရွေးပါ*\nKey အသစ် ရမယ်၊ အဟောင်း ပျက်မယ်။ သက်တမ်း/data အတိုင်းပဲ ပြောင်းမယ်။',
      { parse_mode: 'Markdown', ...Markup.inlineKeyboard(rows) });
  });

  bot.action(/^vpn_region_to:(.+):(.+)$/, async (ctx) => {
    await ctx.answerCbQuery('🔀 Region ချိန်းနေပါတယ်…');
    try {
      const res = await Vpn.changeRegion(ctx.user, ctx.match[1], ctx.match[2]);
      if (!res.ok) return ctx.reply('❌ Region ချိန်းမရပါ။');
      const key = await OutlineKey.findById(res.key._id).populate('serverId').populate('planId');
      return ctx.reply(`✅ *Region ချိန်းပြီးပါပြီ!*\n\n${keyCardText(key)}`,
        { parse_mode: 'Markdown', ...hubKeyboard(ctx) });
    } catch (err) {
      console.error('[VPN] region change failed:', err.message);
      return ctx.reply('❌ Region ချိန်းမရပါ။ ခဏနေမှ ထပ်စမ်းပါ။');
    }
  });

  bot.action('vpn_guide', async (ctx) => {
    await ctx.answerCbQuery();
    return ctx.reply(
      `📖 *Outline VPN သုံးနည်း*\n\n` +
      `1️⃣ Outline app ဒေါင်းပါ (Android / iOS / Windows / Mac)\n` +
      `2️⃣ 🔑 My Keys ထဲက \`ss://\` key ကို copy လုပ်ပါ\n` +
      `3️⃣ Outline app → Add Server → key paste လုပ်ပါ\n` +
      `4️⃣ Connect နှိပ်ပြီး သုံးပါ\n\n` +
      `⚠️ Key ကို သူများကို မမျှပါနဲ့ — data/speed မျှသုံးရပါမယ်။\n` +
      `📱 Device အရေအတွက်ပါတဲ့ package က fair-use လမ်းညွှန်ချက်ပါ — Outline က device အရေအတွက်ကို အလိုအလျောက် မကန့်သတ်နိုင်ပါ။\n` +
      `ပြဿနာရှိရင် 💬 Support ကို ဆက်သွယ်ပါ။`,
      { parse_mode: 'Markdown', ...Markup.inlineKeyboard([
        [Markup.button.url('📱 Outline App ဒေါင်းရန်', 'https://getoutline.org/get-started/#step-3')],
        Nav.backHomeRow('vpn_hub', t(ctx, 'vpn.back')),
      ]) }
    );
  });
};

module.exports.deviceFairUseNotice = deviceFairUseNotice;
