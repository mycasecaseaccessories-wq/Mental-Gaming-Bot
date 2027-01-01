/**
 * sessionExpiry — idle-session cleanup for the in-memory Telegraf session.
 *
 * Sessions have no TTL, so wizard flags (awaitingPromoCode, faq search,
 * ticket screenshot, …) and half-finished scenes would otherwise hijack a
 * customer's next message days later. After IDLE_TTL_MS without any update
 * the session is cleared and the customer is told (Burmese) that the old
 * flow expired; the current update still runs, so a menu tap or command
 * works immediately instead of being swallowed by a stale wizard.
 */

const IDLE_TTL_MS = 24 * 60 * 60 * 1000; // 24h

// Keys that mean "a flow was in progress" — expiring those is worth a notice.
// Pure navigation history expiring silently is fine.
function hasActiveFlow(session) {
  if (!session || typeof session !== 'object') return false;
  if (session.__scenes?.current) return true;
  return Object.keys(session).some(
    (k) => k.startsWith('awaiting') && session[k]
  );
}

/**
 * Pure expiry check. Returns true when the session was cleared.
 * Mutates `session` in place (Telegraf persists ctx.session by reference).
 */
function expireSession(session, now = Date.now(), ttlMs = IDLE_TTL_MS) {
  if (!session || typeof session !== 'object') return false;
  const last = session.__lastSeenAt;
  let expired = false;
  if (typeof last === 'number' && now - last > ttlMs) {
    expired = hasActiveFlow(session);
    for (const key of Object.keys(session)) delete session[key];
  }
  session.__lastSeenAt = now;
  return expired;
}

function sessionExpiry(ttlMs = IDLE_TTL_MS) {
  return async (ctx, next) => {
    if (ctx.session && expireSession(ctx.session, Date.now(), ttlMs)) {
      const text = '⌛ အရင် flow က သက်တမ်းကုန်သွားပါပြီ။ ပင်မ Menu ကနေ ပြန်စပါ။';
      if (ctx.callbackQuery) {
        await ctx.answerCbQuery(text, { show_alert: true }).catch(() => {});
      } else if (ctx.chat) {
        await ctx.reply(text).catch(() => {});
      }
    }
    return next();
  };
}

module.exports = { sessionExpiry, expireSession, hasActiveFlow, IDLE_TTL_MS };
