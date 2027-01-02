/**
 * outlineAdmin.js — 🔑 Outline VPN admin panel (2-style control).
 * Dashboard / Servers / Keys / Packages / Trial settings.
 * Server API URLs are encrypted at rest and never shown to customers
 * (admin list shows only a masked host). All actions audit-logged.
 *
 * Text wizards via ctx.session.outlineAdminWizard = { step, data }.
 */
const { Markup } = require('telegraf');
const { adminOnly, hasManagerRole } = require('../middlewares/adminCheck');
const OutlineServer = require('../models/OutlineServer');
const OutlinePlan = require('../models/OutlinePlan');
const OutlineKey = require('../models/OutlineKey');
const OutlineFreeConfig = require('../models/OutlineFreeConfig');
const User = require('../models/User');
const OutlineService = require('../services/OutlineService');
const Vpn = require('../services/VpnService');
const { encryptSecret, decryptSecret } = require('../utils/secretCrypto');
const { auditLog } = require('../services/logger');

const ks = (n) => `${Number(n || 0).toLocaleString()} Ks`;
const esc = (s) => String(s || '').replace(/([_*`[\]])/g, '\\$1');

function panelKeyboard() {
  return Markup.inlineKeyboard([
    [Markup.button.callback('📊 Dashboard', 'oadm_dash'),
     Markup.button.callback('🖥 Server များ', 'oadm_servers')],
    [Markup.button.callback('🔑 Key များ', 'oadm_keys'),
     Markup.button.callback('📦 Package များ', 'oadm_plans')],
    [Markup.button.callback('🎁 Trial Settings', 'oadm_trial'),
     Markup.button.callback('🆓 Free Key ထုတ်ပေး', 'oadm_issue_free')],
  ]);
}

function setWizard(ctx, step, data = {}) {
  ctx.session = ctx.session || {};
  ctx.session.outlineAdminWizard = { step, data };
}
function clearWizard(ctx) {
  if (ctx.session) ctx.session.outlineAdminWizard = null;
}

async function showPanel(ctx) {
  clearWizard(ctx);
  await Vpn.ensureDefaultPlans().catch(() => {});
  const [servers, activeKeys, trials] = await Promise.all([
    OutlineServer.countDocuments({ isActive: true }),
    OutlineKey.countDocuments({ status: 'active' }),
    OutlineKey.countDocuments({ isFree: true }),
  ]);
  return ctx.reply(
    `🔑 *Outline VPN — Admin*\n\n🖥 Active server: ${servers}\n🔑 Active key: ${activeKeys}\n🎁 Trial key စုစုပေါင်း: ${trials}` +
    (servers ? '' : '\n\n⚠️ Server မရှိသေးပါ — 🖥 Server များ → ➕ Server ထည့် ကနေ Outline API URL + cert ထည့်ပါ။'),
    { parse_mode: 'Markdown', ...panelKeyboard() }
  );
}

module.exports = function register(bot) {
  bot.hears('🔑 Outline VPN', adminOnly(), showPanel);
  bot.command('outlineadmin', adminOnly(), showPanel);
  bot.action('oadm_panel', adminOnly(), async (ctx) => { await ctx.answerCbQuery(); await showPanel(ctx); });

  bot.action('oadm_dash', adminOnly(), async (ctx) => {
    await ctx.answerCbQuery();
    const monthStart = new Date(); monthStart.setDate(1); monthStart.setHours(0, 0, 0, 0);
    const [servers, total, active, trials, revenue] = await Promise.all([
      OutlineServer.find({}).lean(),
      OutlineKey.countDocuments({}),
      OutlineKey.countDocuments({ status: 'active' }),
      OutlineKey.countDocuments({ isFree: true }),
      OutlineKey.aggregate([
        { $match: { createdAt: { $gte: monthStart }, pricePaidKs: { $gt: 0 } } },
        { $group: { _id: null, sum: { $sum: '$pricePaidKs' } } },
      ]),
    ]);
    const serverLines = servers.length
      ? servers.map((s) => `${s.flag || '🌐'} ${esc(s.region || s.name)} — ${s.isActive ? (s.isOnline ? '🟢 Online' : '🟡 Unknown') : '⚪ Disabled'} · Load ${s.loadPercent || 0}%`).join('\n')
      : 'Server မရှိသေးပါ';
    return ctx.reply(
      `📊 *Outline Dashboard*\n\n${serverLines}\n\n🔑 Key စုစုပေါင်း: ${total} (active ${active})\n🎁 Trial: ${trials}\n💰 ဒီလဝင်ငွေ: ${ks(revenue[0]?.sum || 0)}`,
      { parse_mode: 'Markdown', ...panelKeyboard() }
    );
  });

  // ── Servers ─────────────────────────────────────────────────────────────
  bot.action('oadm_servers', adminOnly(), async (ctx) => {
    await ctx.answerCbQuery();
    const servers = await OutlineServer.find({}).sort({ createdAt: 1 });
    const rows = servers.map((s) => [
      Markup.button.callback(
        `${s.flag || '🌐'} ${s.region || s.name} ${s.isActive ? '🟢' : '⚪'}`,
        `oadm_server:${s._id}`),
    ]);
    rows.push([Markup.button.callback('➕ Server ထည့်', 'oadm_server_add')]);
    rows.push([Markup.button.callback('⬅️ နောက်သို့', 'oadm_panel')]);
    return ctx.reply('🖥 *Server များ*', { parse_mode: 'Markdown', ...Markup.inlineKeyboard(rows) });
  });

  bot.action(/^oadm_server:(.+)$/, adminOnly(), async (ctx) => {
    await ctx.answerCbQuery();
    const s = await OutlineServer.findById(ctx.match[1]);
    if (!s) return ctx.reply('❌ Server မတွေ့ပါ။');
    let host = '';
    try { host = new URL(decryptSecret(s.apiUrl)).host; } catch { host = '(invalid URL)'; }
    const keyCount = await OutlineKey.countDocuments({ serverId: s._id, status: 'active' });
    return ctx.reply(
      `🖥 *${esc(s.flag || '🌐')} ${esc(s.name)}*\nRegion: ${esc(s.region || '—')}\nHost: \`${host}\`\n` +
      `အခြေအနေ: ${s.isActive ? (s.isOnline ? '🟢 Online' : '🟡 Unknown') : '⚪ Disabled'} · Load ${s.loadPercent || 0}%\nActive key: ${keyCount}`,
      { parse_mode: 'Markdown', ...Markup.inlineKeyboard([
        [Markup.button.callback('🧪 Connection Test', `oadm_server_test:${s._id}`),
         Markup.button.callback(s.isActive ? '⏸ ပိတ်' : '▶️ ဖွင့်', `oadm_server_toggle:${s._id}`)],
        [Markup.button.callback('🗑 ဖျက်', `oadm_server_del:${s._id}`),
         Markup.button.callback('⬅️ နောက်သို့', 'oadm_servers')],
      ]) }
    );
  });

  bot.action(/^oadm_server_test:(.+)$/, adminOnly(), async (ctx) => {
    await ctx.answerCbQuery('🧪 စစ်နေပါတယ်…');
    const s = await OutlineServer.findById(ctx.match[1]);
    if (!s) return ctx.reply('❌ Server မတွေ့ပါ။');
    const res = await OutlineService.testConnection(decryptSecret(s.apiUrl), s.certSha256);
    s.isOnline = res.ok;
    s.lastCheckedAt = new Date();
    await s.save();
    return ctx.reply(res.ok ? '✅ Connection OK' : `❌ Connection fail: ${res.error}`);
  });

  bot.action(/^oadm_server_toggle:(.+)$/, adminOnly(), async (ctx) => {
    await ctx.answerCbQuery();
    const s = await OutlineServer.findById(ctx.match[1]);
    if (!s) return ctx.reply('❌ Server မတွေ့ပါ။');
    s.isActive = !s.isActive;
    await s.save();
    auditLog(ctx.from.id, `Outline server ${s.isActive ? 'enabled' : 'disabled'}: ${s.name}`, s._id, 'OutlineServer');
    return ctx.reply(`✅ ${esc(s.name)} — ${s.isActive ? 'ဖွင့်ပြီး' : 'ပိတ်ပြီး'}`, { parse_mode: 'Markdown', ...panelKeyboard() });
  });

  bot.action(/^oadm_server_del:(.+)$/, adminOnly(), async (ctx) => {
    await ctx.answerCbQuery();
    const s = await OutlineServer.findById(ctx.match[1]);
    if (!s) return ctx.reply('❌ Server မတွေ့ပါ။');
    const active = await OutlineKey.countDocuments({ serverId: s._id, status: 'active' });
    if (active > 0) return ctx.reply(`⚠️ Active key ${active} ခု ရှိနေလို့ ဖျက်မရပါ — အရင် ပိတ်ထားပါ။`);
    await s.deleteOne();
    auditLog(ctx.from.id, `Outline server deleted: ${s.name}`, s._id, 'OutlineServer');
    return ctx.reply('🗑 Server ဖျက်ပြီးပါပြီ။', panelKeyboard());
  });

  bot.action('oadm_server_add', adminOnly(), async (ctx) => {
    await ctx.answerCbQuery();
    setWizard(ctx, 'server_name');
    return ctx.reply('➕ *Server အသစ်*\n\nStep 1: Server နာမည် ရိုက်ပါ (ဥပမာ: SG-1)\n❌ ပယ်ဖျက်ရန် `cancel` ရိုက်ပါ။',
      { parse_mode: 'Markdown' });
  });

  // ── Keys ────────────────────────────────────────────────────────────────
  bot.action('oadm_keys', adminOnly(), async (ctx) => {
    await ctx.answerCbQuery();
    setWizard(ctx, 'key_search');
    return ctx.reply('🔑 *Key ရှာရန်*\n\nUser ရဲ့ Telegram ID ရိုက်ပါ (သို့) `all` ရိုက်ရင် နောက်ဆုံး key 10 ခု ပြမယ်။',
      { parse_mode: 'Markdown' });
  });

  async function showKeyActions(ctx, key) {
    const server = key.serverId || {};
    return ctx.reply(
      `🔑 *Key* — user \`${key.telegramId}\`\n${esc(server.flag || '🌐')} ${esc(server.region || server.name || '')} · ${key.status}${key.isFree ? ' · 🎁 Trial' : ''}\n` +
      `Data: ${((key.usedBytes || 0) / Vpn.GB).toFixed(1)}GB / ${key.dataLimitGb ? `${Number(key.dataLimitGb.toFixed(2))}GB` : 'Unlimited'}${key.deletePending ? ` · ⚠️ delete pending (${key.deleteAttempts || 0}×)` : ''}\n` +
      `ကုန်ရက်: ${key.expiresAt ? new Date(key.expiresAt).toISOString().slice(0, 10) : '—'}`,
      { parse_mode: 'Markdown', ...Markup.inlineKeyboard([
        [Markup.button.callback('➕ 30 ရက် တိုး', `oadm_key_extend:${key._id}`),
         Markup.button.callback('♻️ Data Reset', `oadm_key_reset:${key._id}`)],
        [Markup.button.callback('🚫 Revoke', `oadm_key_revoke:${key._id}`),
         Markup.button.callback('⬅️ နောက်သို့', 'oadm_panel')],
      ]) }
    );
  }

  bot.action(/^oadm_key:(.+)$/, adminOnly(), async (ctx) => {
    await ctx.answerCbQuery();
    const key = await OutlineKey.findById(ctx.match[1]).populate('serverId');
    if (!key) return ctx.reply('❌ Key မတွေ့ပါ။');
    return showKeyActions(ctx, key);
  });

  bot.action(/^oadm_key_extend:(.+)$/, adminOnly(), async (ctx) => {
    await ctx.answerCbQuery();
    const key = await OutlineKey.findById(ctx.match[1]);
    if (!key) return ctx.reply('❌ Key မတွေ့ပါ။');
    // Expired/revoked/exhausted keys have their server key deleted (or
    // deletion pending) — extending would show the customer a live key
    // that cannot connect. Issue a fresh key instead.
    if (Vpn.isServerKeyGone(key)) {
      return ctx.reply(`❌ ဒီ key က ${key.status} ဖြစ်နေပြီး server key ဖျက်ပြီးသား/ဖျက်နေဆဲမို့ သက်တမ်းတိုးလို့မရပါ — 🆓 Free Key ထုတ်ပေး (သို့) user ကို အသစ်ဝယ်ခိုင်းပါ။`);
    }
    const base = key.expiresAt && new Date(key.expiresAt) > new Date() ? new Date(key.expiresAt) : new Date();
    key.expiresAt = new Date(base.getTime() + 30 * 86400000);
    key.status = 'active'; key.isDisabled = false;
    key.notifiedExpiry3d = key.notifiedExpiry1d = false;
    await key.save();
    auditLog(ctx.from.id, 'Outline key extended +30d', key._id, 'OutlineKey', { telegramId: key.telegramId });
    return ctx.reply(`✅ သက်တမ်း 30 ရက် တိုးပြီးပါပြီ — ${key.expiresAt.toISOString().slice(0, 10)} အထိ။`);
  });

  bot.action(/^oadm_key_reset:(.+)$/, adminOnly(), async (ctx) => {
    await ctx.answerCbQuery();
    const key = await OutlineKey.findById(ctx.match[1]).populate('serverId');
    if (!key) return ctx.reply('❌ Key မတွေ့ပါ။');
    // Same resurrection guard as extend: a data_exhausted/expired/revoked
    // key's server key is deleted, so raising its cap revives nothing.
    if (Vpn.isServerKeyGone(key)) {
      return ctx.reply(`❌ ဒီ key က ${key.status} ဖြစ်နေပြီး server key ဖျက်ပြီးသား/ဖျက်နေဆဲမို့ data reset လုပ်လို့မရပါ — key အသစ် ထုတ်ပေးပါ။`);
    }
    if (!key.dataLimitGb) return ctx.reply('♾️ Unlimited key မို့ data reset မလိုပါ။');
    if (!key.serverId) return ctx.reply('❌ Server မတွေ့ပါ။');
    // Outline metrics are cumulative; resetting raises the cap by the
    // used amount. Only record the new cap if the server accepted it.
    const newLimitGb = key.dataLimitGb + (key.usedBytes || 0) / Vpn.GB;
    const { apiUrl, certSha256 } = Vpn.serverApi(key.serverId);
    const res = await OutlineService.setDataLimit(apiUrl, key.keyId, newLimitGb, certSha256)
      .catch((err) => ({ ok: false, error: err.message }));
    if (!res.ok) return ctx.reply(`❌ Data reset မရပါ (server error: ${res.error}) — DB မပြောင်းပါ။`);
    key.dataLimitGb = newLimitGb;
    key.notifiedData80 = key.notifiedData100 = false;
    await key.save();
    auditLog(ctx.from.id, 'Outline key data reset', key._id, 'OutlineKey', { telegramId: key.telegramId });
    return ctx.reply('♻️ Data limit ပြန်ဖြည့်ပြီးပါပြီ။');
  });

  bot.action(/^oadm_key_revoke:(.+)$/, adminOnly(), async (ctx) => {
    await ctx.answerCbQuery();
    const key = await OutlineKey.findById(ctx.match[1]).populate('serverId');
    if (!key) return ctx.reply('❌ Key မတွေ့ပါ။');
    await Vpn.revokeKey(key);
    auditLog(ctx.from.id, 'Outline key revoked', key._id, 'OutlineKey', { telegramId: key.telegramId });
    return ctx.reply(
      key.deletePending
        ? `⚠️ Key revoke မှတ်ပြီးပေမယ့် server key ဖျက်မရသေးပါ (${key.deleteLastError}) — cron က ဆက်ဖျက်ပေးနေမယ်။`
        : '🚫 Key revoke လုပ်ပြီးပါပြီ။',
      panelKeyboard());
  });

  bot.action('oadm_issue_free', adminOnly(), async (ctx) => {
    await ctx.answerCbQuery();
    setWizard(ctx, 'issue_free');
    return ctx.reply('🆓 *Free Key ထုတ်ပေးရန်*\n\nUser Telegram ID ရိုက်ပါ။ Trial config (GB/ရက်) အတိုင်း key ထုတ်ပြီး user ဆီ ပို့ပေးမယ်။',
      { parse_mode: 'Markdown' });
  });

  // ── Packages ────────────────────────────────────────────────────────────
  bot.action('oadm_plans', adminOnly(), async (ctx) => {
    await ctx.answerCbQuery();
    await Vpn.ensureDefaultPlans().catch(() => {});
    const plans = await OutlinePlan.find({}).sort({ displayOrder: 1, priceKs: 1 });
    const rows = plans.map((p) => [Markup.button.callback(
      `${p.isActive ? '🟢' : '⚪'} ${p.name} — ${ks(p.priceKs)}/လ`, `oadm_plan:${p._id}`)]);
    rows.push([Markup.button.callback('➕ Package ထည့်', 'oadm_plan_add')]);
    rows.push([Markup.button.callback('⬅️ နောက်သို့', 'oadm_panel')]);
    return ctx.reply('📦 *Package များ*', { parse_mode: 'Markdown', ...Markup.inlineKeyboard(rows) });
  });

  bot.action(/^oadm_plan:(.+)$/, adminOnly(), async (ctx) => {
    await ctx.answerCbQuery();
    const p = await OutlinePlan.findById(ctx.match[1]);
    if (!p) return ctx.reply('❌ Package မတွေ့ပါ။');
    return ctx.reply(
      `📦 *${esc(p.name)}*\nဈေး: ${ks(p.priceKs)}/လ\nData: ${p.dataLimitGb ? `${p.dataLimitGb}GB` : 'Unlimited'}${p.deviceLimit ? ` (${p.deviceLimit} device — fair-use label, Outline မကန့်သတ်နိုင်ပါ)` : ''}\nအခြေအနေ: ${p.isActive ? '🟢 Active' : '⚪ Disabled'}`,
      { parse_mode: 'Markdown', ...Markup.inlineKeyboard([
        [Markup.button.callback('✏️ ဈေးပြင်', `oadm_plan_price:${p._id}`),
         Markup.button.callback(p.isActive ? '⏸ ပိတ်' : '▶️ ဖွင့်', `oadm_plan_toggle:${p._id}`)],
        [Markup.button.callback('⬅️ နောက်သို့', 'oadm_plans')],
      ]) }
    );
  });

  bot.action(/^oadm_plan_toggle:(.+)$/, adminOnly(), async (ctx) => {
    await ctx.answerCbQuery();
    const p = await OutlinePlan.findById(ctx.match[1]);
    if (!p) return ctx.reply('❌ Package မတွေ့ပါ။');
    p.isActive = !p.isActive;
    await p.save();
    auditLog(ctx.from.id, `Outline plan ${p.isActive ? 'enabled' : 'disabled'}: ${p.name}`, p._id, 'OutlinePlan');
    return ctx.reply(`✅ ${esc(p.name)} — ${p.isActive ? 'ဖွင့်ပြီး' : 'ပိတ်ပြီး'}`, { parse_mode: 'Markdown', ...panelKeyboard() });
  });

  bot.action(/^oadm_plan_price:(.+)$/, adminOnly(), async (ctx) => {
    await ctx.answerCbQuery();
    setWizard(ctx, 'plan_price', { planId: ctx.match[1] });
    return ctx.reply('✏️ ဈေးအသစ် (Ks/လ) ရိုက်ပါ။ ဥပမာ: `4500`', { parse_mode: 'Markdown' });
  });

  bot.action('oadm_plan_add', adminOnly(), async (ctx) => {
    await ctx.answerCbQuery();
    setWizard(ctx, 'plan_add');
    return ctx.reply(
      '➕ *Package အသစ်*\n\nဒီပုံစံ ရိုက်ပါ:\n`နာမည် | ဈေးKs | GB (unlimited ဆို 0) | device (မရှိရင် 0)`\nဥပမာ: `300GB | 12000 | 300 | 0`\n\n⚠️ Device အရေအတွက်က fair-use label သာဖြစ်ပြီး Outline က အလိုအလျောက် မကန့်သတ်နိုင်ပါ။',
      { parse_mode: 'Markdown' });
  });

  // ── Trial settings ──────────────────────────────────────────────────────
  bot.action('oadm_trial', adminOnly(), async (ctx) => {
    await ctx.answerCbQuery();
    const cfg = await OutlineFreeConfig.get();
    return ctx.reply(
      `🎁 *Trial Settings*\n\nအခြေအနေ: ${cfg.enabled ? '🟢 On' : '⚪ Off'}\nData: ${cfg.dataLimitGb}GB\nသက်တမ်း: ${cfg.durationDays} ရက်\n` +
      `Discount: 3လ ${cfg.discount3MonthsPct}% · 6လ ${cfg.discount6MonthsPct}% · 12လ ${cfg.discount12MonthsPct}%`,
      { parse_mode: 'Markdown', ...Markup.inlineKeyboard([
        [Markup.button.callback(cfg.enabled ? '⏸ Trial ပိတ်' : '▶️ Trial ဖွင့်', 'oadm_trial_toggle'),
         Markup.button.callback('✏️ GB/ရက် ပြင်', 'oadm_trial_edit')],
        [Markup.button.callback('⬅️ နောက်သို့', 'oadm_panel')],
      ]) }
    );
  });

  bot.action('oadm_trial_toggle', adminOnly(), async (ctx) => {
    await ctx.answerCbQuery();
    const cfg = await OutlineFreeConfig.get();
    cfg.enabled = !cfg.enabled;
    await cfg.save();
    auditLog(ctx.from.id, `Outline trial ${cfg.enabled ? 'enabled' : 'disabled'}`, cfg._id, 'OutlineFreeConfig');
    return ctx.reply(`🎁 Trial — ${cfg.enabled ? '🟢 On' : '⚪ Off'}`, panelKeyboard());
  });

  bot.action('oadm_trial_edit', adminOnly(), async (ctx) => {
    await ctx.answerCbQuery();
    setWizard(ctx, 'trial_edit');
    return ctx.reply('✏️ ဒီပုံစံ ရိုက်ပါ: `GB ရက်` — ဥပမာ: `5 5`', { parse_mode: 'Markdown' });
  });

  // ── Text wizard intercept ───────────────────────────────────────────────
  bot.on('text', async (ctx, next) => {
    const wizard = ctx.session?.outlineAdminWizard;
    if (!wizard) return next();
    if (!(await hasManagerRole(ctx.from.id))) return next();
    const text = ctx.message.text.trim();
    if (text.toLowerCase() === 'cancel') {
      clearWizard(ctx);
      return ctx.reply('❌ ပယ်ဖျက်ပြီးပါပြီ။', panelKeyboard());
    }
    if (text.startsWith('/') || text.startsWith('🔑')) { clearWizard(ctx); return next(); }
    const data = wizard.data || {};

    try {
      switch (wizard.step) {
        case 'server_name':
          setWizard(ctx, 'server_region', { name: text });
          return ctx.reply('Step 2: Region ရိုက်ပါ (ဥပမာ: Singapore)');
        case 'server_region':
          setWizard(ctx, 'server_flag', { ...data, region: text });
          return ctx.reply('Step 3: Flag emoji ရိုက်ပါ (ဥပမာ: 🇸🇬)');
        case 'server_flag':
          setWizard(ctx, 'server_url', { ...data, flag: text });
          return ctx.reply('Step 4: Outline Management API URL ရိုက်ပါ\n`https://1.2.3.4:12345/xxxxxxxx`',
            { parse_mode: 'Markdown' });
        case 'server_url': {
          if (!/^https:\/\//i.test(text)) return ctx.reply('⚠️ https:// နဲ့ စတဲ့ URL ရိုက်ပါ။');
          setWizard(ctx, 'server_cert', { ...data, apiUrl: text });
          return ctx.reply('Step 5: Cert SHA-256 fingerprint ရိုက်ပါ (Outline Manager က ပြတဲ့ `certSha256`)',
            { parse_mode: 'Markdown' });
        }
        case 'server_cert': {
          clearWizard(ctx);
          await ctx.reply('🧪 Connection test လုပ်နေပါတယ်…');
          const test = await OutlineService.testConnection(data.apiUrl, text);
          if (!test.ok) return ctx.reply(`❌ Connection fail: ${test.error}\nURL/cert ပြန်စစ်ပြီး ထပ်ထည့်ပါ။`, panelKeyboard());
          const server = await OutlineServer.create({
            name: data.name, region: data.region, flag: data.flag || '🌐',
            apiUrl: encryptSecret(data.apiUrl), certSha256: text,
            isActive: true, isOnline: true, lastCheckedAt: new Date(),
          });
          auditLog(ctx.from.id, `Outline server added: ${server.name} (${server.region})`, server._id, 'OutlineServer');
          return ctx.reply(`✅ *Server ထည့်ပြီးပါပြီ!*\n${server.flag} ${esc(server.region)} — 🟢 Online`,
            { parse_mode: 'Markdown', ...panelKeyboard() });
        }
        case 'key_search': {
          clearWizard(ctx);
          const query = text.toLowerCase() === 'all'
            ? {} : { telegramId: Number(text) };
          if (text.toLowerCase() !== 'all' && !Number.isFinite(query.telegramId)) {
            return ctx.reply('⚠️ Telegram ID (ဂဏန်း) ရိုက်ပါ။');
          }
          const keys = await OutlineKey.find(query).populate('serverId')
            .sort({ createdAt: -1 }).limit(10);
          if (!keys.length) return ctx.reply('🔑 Key မတွေ့ပါ။', panelKeyboard());
          const rows = keys.map((k) => [Markup.button.callback(
            `${k.serverId?.flag || '🌐'} user ${k.telegramId} · ${k.status}${k.isFree ? ' · Trial' : ''}`,
            `oadm_key:${k._id}`)]);
          return ctx.reply('🔑 *Key များ*', { parse_mode: 'Markdown', ...Markup.inlineKeyboard(rows) });
        }
        case 'issue_free': {
          clearWizard(ctx);
          const telegramId = Number(text);
          const user = await User.findByTelegramId(telegramId);
          if (!user) return ctx.reply('❌ User မတွေ့ပါ (bot ကို /start အရင် လုပ်ရမယ်)။');
          const server = await Vpn.pickServer();
          if (!server) return ctx.reply('⚠️ Server မရှိသေးပါ။');
          const cfg = await OutlineFreeConfig.get();
          const key = await Vpn.issueKey({
            user, server, isFree: true,
            dataLimitGb: cfg.dataLimitGb, durationDays: cfg.durationDays,
          });
          auditLog(ctx.from.id, 'Outline free key issued by admin', key._id, 'OutlineKey', { telegramId });
          await ctx.telegram.sendMessage(telegramId,
            `🎁 *Free VPN Key ရပါပြီ!*\n\n\`${key.accessUrl}\`\n⏳ ${cfg.durationDays} ရက် · ${cfg.dataLimitGb}GB\nOutline app ထဲ ထည့်ပြီး သုံးပါ။`,
            { parse_mode: 'Markdown' }).catch(() => {});
          return ctx.reply(`✅ Free key ထုတ်ပြီး user ${telegramId} ဆီ ပို့ပြီးပါပြီ။`, panelKeyboard());
        }
        case 'plan_price': {
          clearWizard(ctx);
          const price = Number(text.replace(/,/g, ''));
          if (!Number.isFinite(price) || price < 0) return ctx.reply('⚠️ ဈေး ဂဏန်း ရိုက်ပါ။');
          const p = await OutlinePlan.findByIdAndUpdate(data.planId, { priceKs: price }, { new: true });
          auditLog(ctx.from.id, `Outline plan price: ${p.name} = ${price} Ks`, p._id, 'OutlinePlan');
          return ctx.reply(`✅ ${esc(p.name)} — ${ks(price)}/လ`, { parse_mode: 'Markdown', ...panelKeyboard() });
        }
        case 'plan_add': {
          clearWizard(ctx);
          const [name, price, gb, devices] = text.split('|').map((x) => x.trim());
          if (!name || !Number.isFinite(Number(price))) {
            return ctx.reply('⚠️ ပုံစံ မှားနေပါတယ်: `နာမည် | ဈေး | GB | device`', { parse_mode: 'Markdown' });
          }
          const p = await OutlinePlan.create({
            name, priceKs: Number(price),
            dataLimitGb: Number(gb) > 0 ? Number(gb) : null,
            deviceLimit: Number(devices) > 0 ? Number(devices) : null,
            durationDays: 30, displayOrder: 99,
          });
          auditLog(ctx.from.id, `Outline plan added: ${p.name}`, p._id, 'OutlinePlan');
          return ctx.reply(`✅ Package ထည့်ပြီးပါပြီ: ${esc(p.name)} — ${ks(p.priceKs)}/လ`,
            { parse_mode: 'Markdown', ...panelKeyboard() });
        }
        case 'trial_edit': {
          clearWizard(ctx);
          const [gb, days] = text.split(/\s+/).map(Number);
          if (!(gb > 0) || !(days > 0)) return ctx.reply('⚠️ ပုံစံ: `GB ရက်` ဥပမာ `5 5`', { parse_mode: 'Markdown' });
          const cfg = await OutlineFreeConfig.get();
          cfg.dataLimitGb = gb; cfg.durationDays = days;
          await cfg.save();
          auditLog(ctx.from.id, `Outline trial config: ${gb}GB/${days}d`, cfg._id, 'OutlineFreeConfig');
          return ctx.reply(`✅ Trial — ${gb}GB / ${days} ရက်`, panelKeyboard());
        }
        default:
          clearWizard(ctx);
          return next();
      }
    } catch (err) {
      console.error('[VPN Admin] wizard failed:', err.message);
      clearWizard(ctx);
      return ctx.reply(`❌ မရပါ: ${err.message}`, panelKeyboard());
    }
  });
};
