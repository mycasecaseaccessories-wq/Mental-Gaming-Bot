/**
 * callbackGuard — duplicate callback (double-tap) prevention.
 *
 * Telegram delivers one update per tap, so a fast double-tap on a button
 * runs its handler twice (double order, double redeem, duplicate messages).
 * This middleware drops an identical callback — same user, same button
 * (callback_data) on the same message — arriving within a short window,
 * and tells the user the tap is already being processed.
 *
 * Different buttons, different messages, or taps after the window pass
 * through untouched, so legitimate repeat actions (e.g. pagination,
 * quantity +/−) keep working.
 */

const DEFAULT_WINDOW_MS = 1200;

function createDedupe(windowMs = DEFAULT_WINDOW_MS) {
  const seen = new Map(); // key → timestamp of last accepted tap

  function isDuplicate(key, now = Date.now()) {
    const last = seen.get(key);
    if (last !== undefined && now - last < windowMs) return true;
    seen.set(key, now);
    // Opportunistic cleanup so the map cannot grow unbounded.
    if (seen.size > 5000) {
      for (const [k, ts] of seen) {
        if (now - ts >= windowMs) seen.delete(k);
      }
      // Hard cap even inside the window (burst of distinct callbacks).
      while (seen.size > 5000) seen.delete(seen.keys().next().value);
    }
    return false;
  }

  return { isDuplicate, _seen: seen };
}

function callbackKey(ctx) {
  const cq = ctx.callbackQuery;
  if (!cq || !ctx.from?.id) return null;
  const messageId = cq.message?.message_id ?? 'inline';
  return `${ctx.from.id}:${messageId}:${cq.data || ''}`;
}

function callbackGuard(windowMs = DEFAULT_WINDOW_MS) {
  const dedupe = createDedupe(windowMs);
  return async (ctx, next) => {
    const key = callbackKey(ctx);
    if (key && dedupe.isDuplicate(key)) {
      // Answer so the button spinner stops; do not run the handler again.
      await ctx.answerCbQuery('⏳ လုပ်ဆောင်နေပါတယ်… ခဏစောင့်ပါ။').catch(() => {});
      return;
    }
    return next();
  };
}

/**
 * Fallback for callback buttons with no registered handler (stale buttons
 * from old messages, removed features, expired sessions). Register LAST,
 * after all command modules: handled callbacks never reach it because
 * Telegraf handlers do not call next() once they respond.
 */
function registerUnknownCallbackFallback(bot) {
  bot.on('callback_query', async (ctx) => {
    const data = ctx.callbackQuery?.data || '';
    console.warn(`[Callback] No handler for "${data}" from user ${ctx.from?.id}`);
    await ctx.answerCbQuery(
      '⚠️ ဒီ button က သက်တမ်းကုန်သွားပါပြီ။ /start နှိပ်ပြီး menu အသစ်ဖွင့်ပါ။',
      { show_alert: true }
    ).catch(() => {});
  });
}

module.exports = { callbackGuard, createDedupe, callbackKey, registerUnknownCallbackFallback };
