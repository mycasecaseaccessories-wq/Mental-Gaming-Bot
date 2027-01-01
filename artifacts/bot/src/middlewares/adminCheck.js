/**
 * adminCheck — backward-compatible admin middleware wrappers.
 *
 * adminOnly()      → MANAGER+ (legacy panels). Owner-only ops use requireRole('OWNER').
 * requireRole(r)   → role hierarchy check.
 * requirePermission(p) → feature-level permission check.
 * isAnyAdmin(id)   → async boolean; true if the user has any active admin role.
 */

const { config } = require('../../config/settings');
const AdminService = require('../services/AdminService');

function adminOnly() {
  // Legacy admin panels are available to MANAGER+; owner-only operations use requireRole('OWNER').
  return AdminService.requireRole('MANAGER');
}

function ownerOnly() { return AdminService.requireRole('OWNER'); }

function superAdminOnly(allowedIds = []) {
  return async (ctx, next) => {
    const userId = ctx.from?.id;
    const ids = [Number(config.bot.adminId), ...allowedIds.map(Number)];
    if (!ids.includes(Number(userId))) {
      return ctx.reply('⛔ Access denied.');
    }
    ctx.adminRole = 'OWNER';
    return next();
  };
}

/** Role-aware middleware. minRole = SUPPORT/STAFF | MANAGER | ADMIN | OWNER */
const requireRole = (minRole) => AdminService.requireRole(minRole);
const requirePermission = (permission) => AdminService.requirePermission(permission);

/** Async helper for text interceptors — true if telegramId has any admin role. */
async function isAnyAdmin(telegramId) {
  return AdminService.isAdmin(telegramId);
}

/** Async helper for wizard/text completions — MANAGER+ re-check at completion
 *  time so a demoted/revoked admin's live session cannot finish an action,
 *  and MANAGER wizards are not silently dropped by an env-owner-only check. */
async function hasManagerRole(telegramId) {
  return AdminService.hasRole(telegramId, 'MANAGER');
}

module.exports = { adminOnly, ownerOnly, superAdminOnly, requireRole, requirePermission, isAnyAdmin, hasManagerRole };
