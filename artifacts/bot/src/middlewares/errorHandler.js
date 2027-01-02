/**
 * errorHandler — Global error handling with crash reporting.
 *
 * Two layers:
 *   1. Telegraf middleware — catches per-update errors, replies to user, alerts admin
 *   2. setupGlobalErrorHandlers(telegram) — catches process-level uncaughtException
 *      and unhandledRejection; sends stack trace to owner; keeps bot alive
 *
 * Crash report cooldown: 5 minutes (prevents flood if crash loops)
 */

const { config } = require('../../config/settings');

const CRASH_COOLDOWN_MS  = 5 * 60_000; // 5 minutes between crash alerts
const CONTEXT_COOLDOWN_MS = 30_000;    // 30 seconds between per-user error alerts

let lastCrashAlertAt = 0;
const lastUserErrorAt = new Map(); // telegramId → timestamp
const MAX_TRACKED_USER_ERRORS = 5000;
let globalHandlersRegistered = false;

/**
 * Strip credentials that can ride along in error messages/stacks before
 * they reach logs or the admin crash alert: Outline access keys (ss://),
 * Outline management URLs (secret in the path), MongoDB URIs with
 * passwords, and Telegram bot tokens.
 */
function redactSecrets(text) {
  return String(text ?? '')
    .replace(/ss:\/\/[^\s"'`]+/gi, 'ss://[redacted]')
    .replace(/mongodb(\+srv)?:\/\/[^\s"'`]+/gi, 'mongodb$1://[redacted]')
    .replace(/\b\d{6,}:[A-Za-z0-9_-]{30,}\b/g, '[bot-token-redacted]')
    .replace(/(https?:\/\/[^\s"'`/]+)\/[^\s"'`]+/gi, '$1/[redacted]');
}

/** Bound lastUserErrorAt: drop entries past the cooldown, then oldest. */
function pruneUserErrorMap(now = Date.now()) {
  for (const [userId, at] of lastUserErrorAt) {
    if (now - at >= CONTEXT_COOLDOWN_MS) lastUserErrorAt.delete(userId);
  }
  while (lastUserErrorAt.size > MAX_TRACKED_USER_ERRORS) {
    const oldest = lastUserErrorAt.keys().next().value;
    if (oldest === undefined) break;
    lastUserErrorAt.delete(oldest);
  }
}

function fmtMB(bytes) { return (bytes / 1024 / 1024).toFixed(1) + ' MB'; }
function fmtUptime(sec) {
  const h = Math.floor(sec / 3600);
  const m = Math.floor((sec % 3600) / 60);
  return `${h}h ${m}m`;
}

// ── Safe admin message sender ─────────────────────────────────────────────────

async function alertAdmin(telegram, text) {
  try {
    await telegram.sendMessage(config.bot.adminId, text);
  } catch (e) {
    console.error('[ErrorHandler] Failed to alert admin:', e.message);
  }
}

// ── Build a crash report message ──────────────────────────────────────────────

function buildCrashReport(err, context = null) {
  const mem     = process.memoryUsage();
  const now     = new Date().toLocaleString('en-GB', { timeZone: 'Asia/Rangoon' });
  const uptime  = fmtUptime(Math.floor(process.uptime()));

  // Truncate stack to avoid hitting Telegram message limit
  const stack = redactSecrets(err.stack || err.message || String(err))
    .split('\n')
    .slice(0, 8)
    .join('\n');

  const contextLine = context
    ? `\n📍 *Context:* ${redactSecrets(context.trim()).slice(0, 120)}\n`
    : '';

  return (
    `🚨 *Bot Crash Report*\n` +
    `\`━━━━━━━━━━━━━━━━━━━━━━\`\n\n` +
    `⏱ *Time:* ${now} MMT\n` +
    `💥 *Error:* ${redactSecrets(err.message || err).slice(0, 200)}\n` +
    `🔖 *Type:* \`${err.name || 'Error'}\`` +
    `${contextLine}\n` +
    `💾 *Memory:* ${fmtMB(mem.heapUsed)} / ${fmtMB(mem.heapTotal)} heap\n` +
    `⏱ *Uptime:* ${uptime}\n\n` +
    `📋 *Stack Trace:*\n\`\`\`\n${stack}\n\`\`\``
  );
}

// ── Telegraf middleware ───────────────────────────────────────────────────────

function errorHandler() {
  return async (ctx, next) => {
    try {
      await next();
    } catch (err) {
      const errorCode = err.response?.error_code ?? err.code;
      const errorDescription = String(err.response?.description || err.message || '').toLowerCase();
      const blockedByUser = errorCode === 403 && errorDescription.includes('blocked by the user');
      const expiredCallback = errorCode === 400 && (
        errorDescription.includes('query is too old')
        || errorDescription.includes('response timeout expired')
        || errorDescription.includes('query id is invalid')
      );
      if (errorCode === 400 && errorDescription.includes('message is not modified')) {
        // Re-rendering identical content (double-tap Back/Refresh) is a no-op,
        // not an error — no user toast, no admin crash report.
        return;
      }
      if (expiredCallback) {
        // Telegram callback queries expire quickly; a late answer is harmless and
        // must not generate a crash report for the admin.
        console.warn('[ErrorHandler] Expired Telegram callback query; ignored');
        return;
      }
      if (blockedByUser) {
        // A user blocking the bot is expected during broadcasts; do not turn it
        // into a noisy admin alert or an unhandled update failure.
        console.warn('[ErrorHandler] Telegram user blocked the bot; ignored');
        return;
      }
      console.error('[ErrorHandler] Update error:', redactSecrets(err.message), redactSecrets(err.stack));

      // Reply to user with generic message
      try {
        if (ctx.callbackQuery) await ctx.answerCbQuery('❌ Error. Please try again.');
        else await ctx.reply('❌ Something went wrong. Please try again or use /support.');
      } catch (_) {}

      // Rate-limit admin alerts per user
      const userId = ctx.from?.id;
      if (userId) {
        const lastAlert = lastUserErrorAt.get(userId) || 0;
        if (Date.now() - lastAlert < CONTEXT_COOLDOWN_MS) return;
        lastUserErrorAt.set(userId, Date.now());
        pruneUserErrorMap();
      }

      // Build context string (command/message text + user info)
      const userStr  = ctx.from?.username ? `@${ctx.from.username}` : `ID: ${ctx.from?.id}`;
      const msgText  = ctx.message?.text || ctx.callbackQuery?.data || '[no text]';
      const context  = `"${msgText.slice(0, 80)}" from ${userStr}`;

      // Alert admin (with per-user dedup already applied above)
      try {
        await alertAdmin(ctx.telegram, buildCrashReport(err, context));
      } catch (_) {}
    }
  };
}

// ── Process-level crash handlers ──────────────────────────────────────────────

function setupGlobalErrorHandlers(telegram) {
  if (globalHandlersRegistered) return; // bootstrap retries must not stack listeners
  globalHandlersRegistered = true;
  async function handleFatal(type, err) {
    console.error(`[ErrorHandler] 💥 ${type}:`, redactSecrets(err?.stack || err?.message || err));

    // Cooldown check — prevent alert storms during crash loops
    const now = Date.now();
    if (now - lastCrashAlertAt < CRASH_COOLDOWN_MS) {
      console.warn(`[ErrorHandler] Crash alert suppressed (cooldown: ${Math.round((CRASH_COOLDOWN_MS - (now - lastCrashAlertAt)) / 1000)}s remaining)`);
      return;
    }
    lastCrashAlertAt = now;

    const report = buildCrashReport(err, `Process event: ${type}`);
    await alertAdmin(telegram, report);
  }

  process.on('uncaughtException', (err) => {
    handleFatal('uncaughtException', err).catch(console.error);
    // Do NOT call process.exit() — keep bot alive
    // Note: for truly unrecoverable errors (e.g. corrupt heap), the process
    // may exit anyway. Replit's "Always On" will restart it automatically.
  });

  process.on('unhandledRejection', (reason) => {
    const err = reason instanceof Error ? reason : new Error(String(reason));
    handleFatal('unhandledRejection', err).catch(console.error);
  });

  console.log('[ErrorHandler] ✅ Global crash handlers registered');
}

module.exports = { errorHandler, setupGlobalErrorHandlers, redactSecrets, pruneUserErrorMap, _lastUserErrorAt: lastUserErrorAt };
