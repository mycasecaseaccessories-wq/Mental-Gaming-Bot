/**
 * /start command — main entry point, deep-link handler, and join attribution.
 *
 * Deep-link payloads:
 *   ref_CODE       → referral join    (joinSource='referral', joinRef=code)
 *   channel_MSGID  → from channel post (joinSource='channel', joinRef=msgId)
 *   product_ID     → product share link (joinSource='share', joinRef=productId)
 *   (none)         → direct start    (joinSource='direct')
 *
 * Attribution is written ONCE on first join — never overwritten on re-visits.
 *
 * Onboarding:
 *   First-time users (no deposits, no check-ins) are sent to OnboardingScene
 *   for a 3-step tour and a 100 MC welcome bonus.
 *
 * Seasonal branding:
 *   Welcome header is decorated by StyleService based on the active seasonal theme.
 */

const { Markup }             = require('telegraf');
const { registerReferral }   = require('../services/ReferralService');
const StyleService            = require('../services/StyleService');
const SystemStatus            = require('../models/SystemStatus');
const User                    = require('../models/User');
const Product                 = require('../models/Product');
const AccountProduct          = require('../models/AccountProduct');
const RefCampaign              = require('../models/RefCampaign');
const AdminService            = require('../services/AdminService');
const { mainMenuKeyboard, adminMenuKeyboard } = require('../utils/keyboard');
const { price }               = require('../utils/ui');

// ── Attribution helper ────────────────────────────────────────────────────────

function escapeMarkdown(value = '') {
  return String(value).replace(/([\\_*`\[\]])/g, '\\$1');
}

async function setJoinSourceOnce(telegramId, source, ref, tag = null) {
  await User.updateOne(
    { telegramId, joinSource: 'unknown' },
    { $set: { joinSource: source, joinRef: ref || null, joinTag: tag || null } }
  );
}

// ── Visual referral notice ────────────────────────────────────────────────────

function buildInviteNotice(referrerName, welcomeCoins) {
  // Welcome bonus is paid entirely in Mental Coins (50 + 200 folded = 250 MC).
  return (
    `\n` +
    `\`┌─────────────────────────┐\`\n` +
    `\`│  🎁  REFERRAL BONUS      │\`\n` +
    `\`└─────────────────────────┘\`\n` +
    `You were invited by *${referrerName}*!\n\n` +
    `Make your *first top-up* to claim:\n` +
    `  🪙 *+${welcomeCoins} Mental Coins* welcome bonus\n\n`
  );
}

// ── Build webAppConfig from SystemStatus + env ────────────────────────────────

// Shared resolver (DB override → MINI_APP_URL → prod .replit.app → default);
// Phase 5 deep links append /game, /digital, /products/:id to this base.
const { resolveMiniAppBaseUrl: resolveWebAppUrl, availability, visibleVariants } = require('../utils/botShop');

function buildWebAppConfig(status) {
  const url = resolveWebAppUrl(status);
  if (!url) return null;
  return {
    enabled: status?.miniAppButtonEnabled !== false,
    url,
    text: status?.miniAppButtonText || '🛍 Open Mini App',
  };
}

// ── Module ────────────────────────────────────────────────────────────────────

module.exports = function registerStart(bot) {

  bot.start(async (ctx) => {
    // /start is the home reset: drop stale navigation history so Back
    // buttons from before cannot resurrect an old menu stack.
    try { require('../services/NavigationService').clearHistory(ctx); } catch (_) {}
    const name    = ctx.from.first_name || ctx.from.username || 'there';
    const tier    = ctx.user?.membershipTier || 'Silver';
    const payload = ctx.startPayload;

    let referralNotice = '';
    let extraNote         = '';
    let directProduct     = null;
    let directAccountProduct = null;

    // ── Referral deep link: ref_CODE ────────────────────────────────────────
    if (payload?.startsWith('ref_')) {
      const refParts = payload.slice(4).split('_');
      const refCode = refParts.shift();
      const refTag = refParts.join('_').replace(/[^a-zA-Z0-9-]/g, '').slice(0, 64) || null;

      try {
        const [user, status] = await Promise.all([
          User.findByTelegramId(ctx.from.id),
          SystemStatus.get(),
        ]);

        if (user && status.referralEnabled) {
          const result = await registerReferral(user._id, refCode, ctx.telegram);
          if (result) {
            // Attribution is written ONLY after a successful registration:
            // an invalid / self / disabled / already-referred code must not
            // burn the write-once joinSource, so a later genuine referral
            // (or direct start) can still claim it.
            await setJoinSourceOnce(ctx.from.id, 'referral', refCode, refTag);
            const referrerName = result.referrer.username
              ? `@${result.referrer.username}`
              : result.referrer.first_name || 'a friend';
            const welcomeCoins = (status.referralWelcomeBonusCoins || 50)
              + (status.referralWelcomeBonusKS || 200);
            referralNotice = buildInviteNotice(referrerName, welcomeCoins);
          }
        }
      } catch (err) {
        console.error('[Start] Referral register error:', err.message);
      }
    }

    // ── Channel deep link: channel_MSGID ────────────────────────────────────
    else if (payload?.startsWith('channel_')) {
      const msgId = payload.slice(8);
      await setJoinSourceOnce(ctx.from.id, 'channel', msgId);
      extraNote = `\n📢 _Welcome from our channel!_\n`;
    }

    // ── Product share link: product_PRODUCTID ────────────────────────────────
    else if (payload?.startsWith('product_')) {
      const productId = payload.slice(8);
      await setJoinSourceOnce(ctx.from.id, 'share', productId);

      try {
        const product = await Product.findOne({ _id: productId, isActive: true });
        if (product) {
          directProduct = product;
          const { price: finalPrice } = product.getEffectivePrice();
          extraNote =
            `\n🎮 *You were directed here for:*\n` +
            `📦 *${escapeMarkdown(product.name)}* — ${finalPrice.toLocaleString()} KS\n`;
        }
      } catch (err) { console.warn('[start] ignored error:', err.message); }
    }

    // ── Premium Account share link: account_ACCOUNTID ────────────────────────
    else if (payload?.startsWith('account_')) {
      const accountProductId = payload.slice(8);
      await setJoinSourceOnce(ctx.from.id, 'share', accountProductId);

      try {
        directAccountProduct = await AccountProduct.findOne({ _id: accountProductId, isActive: true });
      } catch (err) { console.warn('[start] ignored error:', err.message); }
    }

    // ── Free giveaway deep link: freebie ─────────────────────────────────────
    else if (payload === 'freebie') {
      await setJoinSourceOnce(ctx.from.id, 'channel', 'freebie');
      extraNote = `\n🎁 _အခမဲ့ Premium Account ရယူဖို့ /freebie ကို နှိပ်ပါ!_\n`;
    }

    // ── Direct start ─────────────────────────────────────────────────────────
    else {
      await setJoinSourceOnce(ctx.from.id, 'direct', null);
    }

    // ── Detect brand-new user for onboarding ─────────────────────────────────
    const user = ctx.user;
    // Database-managed staff/managers must enter the admin UI from /start too.
    // Previously only ADMIN_ID was treated as an admin, so delegated admins
    // received the customer keyboard and could not reach their tools.
    const isAdmin = await AdminService.isAdmin(ctx.from.id);
    const adminRole = isAdmin ? await AdminService.getAdminRole(ctx.from.id) : null;
    const isFirstTimer = user &&
      !isAdmin &&
      !user.onboardingDone &&
      (user.totalCheckIns   || 0) === 0 &&
      (user.totalDeposited  || 0) === 0 &&
      (user.balanceKS       || 0) === 0;

    if (isFirstTimer) {
      const season = await StyleService.getActiveSeason();
      await ctx.reply(
        StyleService.buildFirstTimeHeader(name, season) +
        (referralNotice ? `\n${referralNotice}` : ''),
        { parse_mode: 'Markdown' }
      );
      return ctx.scene.enter('onboarding');
    }

    // ── Load SystemStatus (needed for mini app button URL) ────────────────────
    let sysStatus;
    try { sysStatus = await SystemStatus.get(); } catch (_) { sysStatus = {}; }
    let hasActiveRefCampaign = false;
    try { hasActiveRefCampaign = (await RefCampaign.countDocuments({ isActive: true })) > 0; } catch (_) {}

    // ── Build single welcome panel with PERSISTENT REPLY KEYBOARD ────────────
    if (!isAdmin && directProduct && directProduct.status !== 'hidden') {
      const { price: finalPrice } = directProduct.getEffectivePrice();
      // Phase 5: status-aware availability (coming_soon / out_of_stock are
      // never purchasable) and variant products go to the detail card for
      // variant selection instead of straight into checkout.
      const state = availability(directProduct);
      const inStock = state === 'in_stock';
      const hasVariants = visibleVariants(directProduct).length > 0;
      const stockText = directProduct.stockCount === -1
        ? 'Unlimited'
        : `${directProduct.stockCount} available`;
      const productText =
        `🎮 *${escapeMarkdown(directProduct.name)}*\n` +
        `━━━━━━━━━━━━━━━━━━━\n` +
        `📂 ${escapeMarkdown(directProduct.category || 'Product')}\n` +
        `🌍 ${escapeMarkdown(directProduct.region || '—')}\n` +
        `💰 Price: *${finalPrice.toLocaleString()} KS*\n` +
        `📦 Stock: *${stockText}*` +
        (directProduct.description ? `\n\n📝 ${escapeMarkdown(directProduct.description)}` : '');
      return ctx.reply(productText, {
        parse_mode: 'Markdown',
        ...Markup.inlineKeyboard([
          [Markup.button.callback(
            state === 'coming_soon' ? '🔜 Coming Soon' : inStock ? (hasVariants ? '👇 Select Variant' : '🛒 Buy Now') : '📦 Out of Stock',
            state === 'coming_soon' ? 'shop_coming_soon' : inStock ? (hasVariants ? `product:${directProduct._id}` : `order_start:${directProduct._id}`) : 'shop_out_of_stock',
          )],
          [Markup.button.callback('🛍 Browse Store', 'nav:go:shop')],
        ]),
      });
    }

    if (!isAdmin && directAccountProduct) {
      const finalPrice = directAccountProduct.finalPrice();
      const isMulti = ['shared', 'invite'].includes(directAccountProduct.accountType);
      const accountText =
        `${directAccountProduct.emoji || '🔐'} *${escapeMarkdown(directAccountProduct.serviceName)}*\n` +
        `━━━━━━━━━━━━━━━━━━━\n` +
        `📦 Plan: *${escapeMarkdown(directAccountProduct.planLabel)}*\n` +
        `💰 Price: *${finalPrice.toLocaleString()} KS*${isMulti ? ' / unit' : ''}\n` +
        `⏳ Duration: *${directAccountProduct.durationDays} days*` +
        (directAccountProduct.description ? `\n\n📝 ${escapeMarkdown(directAccountProduct.description)}` : '');
      return ctx.reply(accountText, {
        parse_mode: 'Markdown',
        ...Markup.inlineKeyboard([
          [Markup.button.callback(isMulti ? '🛒 Choose Quantity' : `🛒 Buy Now — ${finalPrice.toLocaleString()} KS`, isMulti ? `acc_qty:${directAccountProduct._id}` : `acc_buy:${directAccountProduct._id}`)],
          [Markup.button.callback('🔐 Browse Premium Accounts', 'acc_hub')],
        ]),
      });
    }

    if (isAdmin) {
      return ctx.reply(
        `🔧 *Admin Panel — Mental Gaming Store*\n\n` +
        `👋 Welcome back, *${name}*!\n\n` +
        `_Tap a button below to manage the store._`,
        { parse_mode: 'Markdown', ...adminMenuKeyboard(adminRole) }
      );
    }

    const { t: tt } = require('../utils/i18n');
    const lang = ctx.user?.language || 'en';
    const balanceKS   = ctx.user?.balanceKS   || 0;
    const balanceCoin = ctx.user?.balanceCoin || 0;
    const greet      = lang === 'mm' ? `👋 ကြိုဆိုပါတယ်၊ *${name}*!` : `👋 Welcome, *${name}*!`;
    const balLabel   = lang === 'mm' ? 'လက်ကျန်ငွေ' : 'Balance';
    const coinLabel  = lang === 'mm' ? 'ဒင်္ဂါးများ'  : 'Coins';
    const tierLabel  = lang === 'mm' ? 'အဆင့်'      : 'Tier';
    let panel =
      `🎮 *Mental Gaming Store*
` +
      `━━━━━━━━━━━━━━━━━━━
` +
      `${greet}
` +
      `💰 ${balLabel}: \`${price(balanceKS)}\`
` +
      `💎 ${coinLabel}: \`${balanceCoin.toLocaleString()} MC\`
` +
      `🌟 ${tierLabel}: *${tier}*

` +
      `_${tt(ctx, 'welcome.tap_below')}_`;

    const notice = (extraNote || '') + (referralNotice || '');
    if (notice.trim()) {
      panel += `\n${notice}`;
    }

    return ctx.reply(panel, {
      parse_mode: 'Markdown',
      ...mainMenuKeyboard(ctx, buildWebAppConfig(sysStatus), sysStatus?.outlineBotUsername || null, hasActiveRefCampaign),
    });
  });
};
