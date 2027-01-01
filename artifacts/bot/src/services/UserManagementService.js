/**
 * UserManagementService
 *
 * Centralizes all admin user operations:
 *   warn / unwarn / ban / unban / restrict / unrestrict / info / list
 *
 * Every action writes to AuditLog automatically.
 */

const User = require('../models/User');
const { auditLog } = require('./logger');
const { config } = require('../../config/settings');

function escapeRegExp(value) {
  return String(value).replace(/[.*+?^${}()|[\]\\]/g, '\\$&');
}

// The env OWNER must never be banned/warned/restricted/debited by another
// admin: attachUser blocks isBlocked users before any command runs, so
// banning the owner would lock them out of their own bot.
function assertNotOwnerTarget(user, adminId) {
  const ownerId = Number(config.bot.adminId);
  if (ownerId > 0 && user.telegramId === ownerId && Number(adminId) !== ownerId) {
    throw new Error('Cannot modify the owner account');
  }
}

const ALL_RIGHTS = ['order', 'topup', 'support', 'chat'];

// ── Resolve user by Telegram ID, @username, or numeric string ───────────────
async function resolveUser(identifier) {
  if (!identifier) return null;

  const clean = String(identifier).trim().replace(/^@/, '');
  // Exact match only: '@123abc' must not resolve to Telegram ID 123.
  if (/^\d+$/.test(clean)) {
    const asNumber = parseInt(clean, 10);
    const user = await User.findOne({ telegramId: asNumber });
    if (user) return user;
  }

  return User.findOne({ username: new RegExp(`^${escapeRegExp(clean)}$`, 'i') });
}

// ── Warn ─────────────────────────────────────────────────────────────────────
async function warnUser(targetIdentifier, adminId, reason = 'No reason given') {
  const user = await resolveUser(targetIdentifier);
  if (!user) throw new Error('User not found');
  if (user.telegramId === adminId) throw new Error('Cannot warn the admin');
  assertNotOwnerTarget(user, adminId);

  user.warningsCount = (user.warningsCount || 0) + 1;

  let autoBanned = false;
  if (user.warningsCount >= 3) {
    user.isBlocked = true;
    autoBanned = true;
  }

  await user.save();
  await auditLog(adminId, 'WARN_USER', String(user.telegramId), 'User', {
    reason,
    warningsCount: user.warningsCount,
    autoBanned,
  });

  return { user, autoBanned };
}

// ── Unwarn ────────────────────────────────────────────────────────────────────
async function unwarnUser(targetIdentifier, adminId) {
  const user = await resolveUser(targetIdentifier);
  if (!user) throw new Error('User not found');

  user.warningsCount = Math.max(0, (user.warningsCount || 1) - 1);
  if (user.warningsCount < 3 && user.isBlocked) user.isBlocked = false;
  await user.save();

  await auditLog(adminId, 'UNWARN_USER', String(user.telegramId), 'User', {
    newCount: user.warningsCount,
  });

  return user;
}

// ── Ban ───────────────────────────────────────────────────────────────────────
async function banUser(targetIdentifier, adminId, reason = 'No reason given') {
  const user = await resolveUser(targetIdentifier);
  if (!user) throw new Error('User not found');
  if (user.telegramId === adminId) throw new Error('Cannot ban the admin');
  assertNotOwnerTarget(user, adminId);

  user.isBlocked = true;
  await user.save();

  await auditLog(adminId, 'BAN_USER', String(user.telegramId), 'User', { reason });
  return user;
}

// ── Unban ─────────────────────────────────────────────────────────────────────
async function unbanUser(targetIdentifier, adminId) {
  const user = await resolveUser(targetIdentifier);
  if (!user) throw new Error('User not found');

  // Use an atomic update so a stale document/save race cannot leave the user
  // blocked after the admin has confirmed the action.
  const updated = await User.findOneAndUpdate(
    { _id: user._id },
    { $set: { isBlocked: false, warningsCount: 0 } },
    { new: true, runValidators: true }
  );
  if (!updated || updated.isBlocked === true) throw new Error('Unban update could not be confirmed');

  await auditLog(adminId, 'UNBAN_USER', String(updated.telegramId), 'User');
  return updated;
}

// ── Bulk unban ────────────────────────────────────────────────────────────────
async function bulkUnbanUsers({ telegramIds = null, adminId }) {
  const ids = Array.isArray(telegramIds)
    ? [...new Set(telegramIds.map((id) => Number(id)).filter(Number.isSafeInteger))]
    : null;
  const filter = ids ? { isBlocked: true, telegramId: { $in: ids } } : { isBlocked: true };
  const users = await User.find(filter).select('telegramId username first_name').lean();
  if (!users.length) return { count: 0, users: [] };

  const result = await User.updateMany(
    filter,
    { $set: { isBlocked: false, warningsCount: 0 } }
  );
  const count = Number(result.modifiedCount || 0);
  await auditLog(adminId, 'BULK_UNBAN_USERS', String(adminId), 'User', {
    scope: ids ? 'selected' : 'all',
    requested: ids ? ids.length : 'all',
    count,
  });
  return { count, users };
}

// ── List banned users (paginated) ────────────────────────────────────────────
async function listBannedUsers({ page = 1, limit = 10 } = {}) {
  const skip = (page - 1) * limit;
  const total = await User.countDocuments({ isBlocked: true });
  const users = await User.find({ isBlocked: true })
    .sort({ updatedAt: -1 })
    .skip(skip)
    .limit(limit)
    .select('telegramId username first_name balanceKS warningsCount joinDate');
  return { users, total, totalPages: Math.ceil(total / limit) || 1 };
}

// ── Restrict (block specific rights) ─────────────────────────────────────────
async function restrictUser(targetIdentifier, adminId, rights = []) {
  const user = await resolveUser(targetIdentifier);
  if (!user) throw new Error('User not found');
  assertNotOwnerTarget(user, adminId);

  const toAdd = rights.filter((r) => ALL_RIGHTS.includes(r) && !user.restrictedRights.includes(r));
  user.restrictedRights.push(...toAdd);
  await user.save();

  await auditLog(adminId, 'RESTRICT_USER', String(user.telegramId), 'User', { rights: toAdd });
  return { user, restricted: toAdd };
}

// ── Unrestrict ────────────────────────────────────────────────────────────────
async function unrestrictUser(targetIdentifier, adminId, rights = []) {
  const user = await resolveUser(targetIdentifier);
  if (!user) throw new Error('User not found');

  const toRemove = rights.length ? rights : ALL_RIGHTS;
  user.restrictedRights = user.restrictedRights.filter((r) => !toRemove.includes(r));
  await user.save();

  await auditLog(adminId, 'UNRESTRICT_USER', String(user.telegramId), 'User', { rights: toRemove });
  return user;
}

// ── Full user info object ─────────────────────────────────────────────────────
async function getUserInfo(identifier) {
  const user = await resolveUser(identifier);
  if (!user) return null;

  const Order       = require('../models/Order');
  const Transaction = require('../models/Transaction');

  const [orderCount, pendingOrders, totalSpentAgg, pendingTopup, recentOrders, recentTopups] =
    await Promise.all([
      Order.countDocuments({ userId: user._id }),
      Order.countDocuments({ userId: user._id, status: { $in: ['Pending', 'Processing'] } }),
      Order.aggregate([
        { $match: { userId: user._id, status: 'Success' } },
        { $group: { _id: null, total: { $sum: '$amount' } } },
      ]),
      Transaction.findOne({ userId: user._id, type: 'Topup', status: 'Pending' }),
      Order.find({ userId: user._id })
        .sort({ timestamp: -1, createdAt: -1 })
        .limit(3)
        .populate('productId', 'name')
        .lean(),
      Transaction.find({ userId: user._id, type: 'Topup' })
        .sort({ timestamp: -1, createdAt: -1 })
        .limit(3)
        .lean(),
    ]);

  return {
    user,
    orderCount,
    pendingOrders,
    totalSpent: totalSpentAgg[0]?.total || 0,
    hasPendingTopup: !!pendingTopup,
    recentOrders,
    recentTopups,
  };
}

// ── Paginated user list ───────────────────────────────────────────────────────
async function listUsers({ page = 1, limit = 10, filter = {} } = {}) {
  const skip = (page - 1) * limit;
  const [users, total] = await Promise.all([
    User.find(filter).sort({ createdAt: -1 }).skip(skip).limit(limit),
    User.countDocuments(filter),
  ]);
  return { users, total, page, totalPages: Math.ceil(total / limit) };
}

// ── Search users ──────────────────────────────────────────────────────────────
async function searchUsers(query) {
  const asNumber = parseInt(query, 10);
  const conditions = [{ username: new RegExp(escapeRegExp(query), 'i') }];
  if (!isNaN(asNumber)) conditions.push({ telegramId: asNumber });
  return User.find({ $or: conditions }).limit(10);
}

// ── Adjust wallet balance (admin credit/debit) ─────────────────────────────────
async function adjustBalance(targetIdentifier, adminId, amountKS, note = '') {
  if (!Number.isInteger(amountKS) || amountKS === 0 || Math.abs(amountKS) > 10000000) throw new Error('Amount must be a non-zero integer within ±10,000,000');
  const user = await resolveUser(targetIdentifier);
  if (!user) throw new Error('User not found');
  assertNotOwnerTarget(user, adminId);
  // No self-credit: an admin must not top up their own wallet.
  if (amountKS > 0 && user.telegramId === Number(adminId)) {
    throw new Error('Cannot credit your own wallet');
  }

  const { creditKS, debitKS } = require('./WalletService');

  let result;
  if (amountKS > 0) {
    result = await creditKS(user._id, amountKS, { type: 'AdminCredit', note });
  } else {
    result = await debitKS(user._id, Math.abs(amountKS), { type: 'AdminDebit', note });
  }

  await auditLog(adminId, amountKS > 0 ? 'ADMIN_CREDIT' : 'ADMIN_DEBIT', String(user.telegramId), 'User', {
    amount: amountKS,
    note,
  });

  return result;
}

module.exports = {
  resolveUser,
  warnUser,
  unwarnUser,
  banUser,
  unbanUser,
  bulkUnbanUsers,
  restrictUser,
  unrestrictUser,
  getUserInfo,
  listUsers,
  listBannedUsers,
  searchUsers,
  adjustBalance,
  ALL_RIGHTS,
};
