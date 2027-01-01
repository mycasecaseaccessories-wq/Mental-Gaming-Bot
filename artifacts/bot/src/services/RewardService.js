/**
 * RewardService
 *
 * Central handler for the Coin Rewards redemption catalog (RewardItem) and the
 * app-style Redeem Code system (RedeemCode). Both grant ONE of two reward types:
 *
 *   product → creates a coin-paid Order (amount 0) routed through the normal
 *             fulfillment pipeline (admin delivers / DigitalCode auto-pull).
 *   coupon  → issues a personal Promo restricted to the redeemer.
 *
 * Coins are the ONLY spend currency for reward items (balanceCoin / MC).
 * Redeem codes are free — the code itself is the payment.
 */

const crypto = require('crypto');
const mongoose = require('mongoose');
const RewardItem = require('../models/RewardItem');
const RedeemCode = require('../models/RedeemCode');
const Promo = require('../models/Promo');
const Product = require('../models/Product');
const Order = require('../models/Order');
const User = require('../models/User');
const { debitCoin, creditCoin } = require('./WalletService');
const { resolveCheckoutFields } = require('../utils/checkoutFields');
const { auditLog } = require('./logger');

// ── Personal coupon code generator ────────────────────────────────────────────
// Crypto-random (never Math.random). Uniqueness is enforced by the Promo.code
// unique index; issuePersonalCoupon retries on duplicate-key (11000) instead
// of a racy exists()-then-create check.
const COUPON_ALPHABET = 'ABCDEFGHJKLMNPQRSTUVWXYZ23456789'; // no 0/O/1/I
function genCouponCode() {
  let rand = '';
  for (let i = 0; i < 8; i++) {
    rand += COUPON_ALPHABET[crypto.randomInt(COUPON_ALPHABET.length)];
  }
  return `RW${rand}`;
}

// ── Restriction gate (service-level backstop; mirrors checkRestrictions /
// PenaltyService.isRestricted semantics: blocked, 'all', or 'rewards') ───────
function assertRewardsAllowed(user) {
  const rights = (user && user.restrictedRights) || [];
  if (!user || user.isBlocked || rights.includes('all') || rights.includes('rewards')) {
    const err = new Error('🚫 Your Reward Features rights are suspended.');
    err.code = 'restricted:rewards';
    throw err;
  }
}

// Reload the actor so restriction/balance checks use current state, not a
// possibly stale caller-held document. Falls back to the passed doc only when
// the model cannot reload (e.g. unit-test stubs).
async function freshActor(user) {
  if (user && user._id && typeof User.findById === 'function') {
    const fresh = await User.findById(user._id).catch(() => null);
    if (fresh) return fresh;
  }
  return user;
}

function asObjectId(id) {
  if (typeof id === 'string' && mongoose.isValidObjectId(id)) {
    return new mongoose.Types.ObjectId(id);
  }
  return id;
}

// $expr counting array entries belonging to this user (per-user limit guard
// evaluated inside the atomic update, not from a stale read).
function userEntryCountExpr(arrayField, userId) {
  return {
    $size: {
      $filter: {
        input: { $ifNull: [`$${arrayField}`, []] },
        as: 'entry',
        cond: { $eq: ['$$entry.userId', asObjectId(userId)] },
      },
    },
  };
}

async function safeAudit(...args) {
  // auditLog already swallows its own errors; never let auditing turn a
  // completed grant into a caller-visible failure (which invites a retry).
  try { await auditLog(...args); } catch { /* ignore */ }
}

/**
 * Issue a personal (restricted) discount coupon to a user.
 * @returns the created Promo document
 */
async function issuePersonalCoupon(user, { discountType, value, minOrder = 0, expiryDays = null }, { source = 'reward', adminId = null } = {}) {
  if (!['Flat', 'Percentage'].includes(discountType)) throw new Error('Invalid coupon discount type');
  if (!(value > 0)) throw new Error('Coupon value must be positive');

  const expiryDate = expiryDays ? new Date(Date.now() + expiryDays * 86400000) : null;

  let lastErr;
  for (let attempt = 0; attempt < 8; attempt++) {
    try {
      return await Promo.create({
        code: genCouponCode(),
        discountType,
        value,
        maxUses: 1,
        expiryDate,
        minOrderAmount: minOrder || 0,
        restrictedToUserId: user._id,
        createdBy: adminId,
        description: `Reward coupon (${source})`,
      });
    } catch (err) {
      if (!err || err.code !== 11000) throw err;
      lastErr = err; // code collision — regenerate and retry
    }
  }
  throw lastErr || new Error('Could not generate a unique coupon code');
}

/**
 * Create a coin-paid redemption Order for a product reward.
 * Debits MC first, then creates the Order (Pending). Refunds MC on failure.
 * @returns the created Order document
 */
async function createRedemptionOrder(user, product, { checkoutData = [], coinCost = 0, source = 'reward_item', debitTxId = null, refundTxId = null } = {}) {
  let stockReserved = false;
  let coinDebited = false;

  try {
    if (product.stockCount !== -1) {
      const reserved = await Product.findOneAndUpdate(
        { _id: product._id, isActive: true, stockCount: { $gte: 1 } },
        { $inc: { stockCount: -1 } },
        { new: true }
      );
      if (!reserved) throw new Error('Product is out of stock');
      stockReserved = true;
    }

    if (coinCost > 0) {
      await debitCoin(user._id, coinCost, { type: 'Debit', note: `Coin reward: ${product.name}`, txId: debitTxId || undefined });
      coinDebited = true;
    }

    const order = await Order.create({
      userId: user._id,
      productId: product._id,
      productType: product.productType,
      amount: 0,
      originalAmount: 0,
      quantity: 1,
      paidWith: 'coin',
      coinCost,
      rewardSource: source,
      catalogId: product.catalogId || null,
      checkoutData,
      status: 'Pending',
      statusHistory: [{ status: 'Pending', at: new Date(), note: `Coin redemption (${coinCost} MC)` }],
    });

    stockReserved = false;
    return order;
  } catch (err) {
    if (stockReserved) {
      await Product.findByIdAndUpdate(product._id, { $inc: { stockCount: 1 } }).catch(() => {});
    }
    if (coinDebited) {
      await creditCoin(user._id, coinCost, { type: 'Refund', note: 'Reward redemption failed — coin refund', txId: refundTxId || undefined }).catch(() => {});
    }
    throw err;
  }
}

// ── Reward grant shape helpers (shared by RewardItem + RedeemCode) ────────────
function grantSpecFrom(doc) {
  if (doc.rewardType === 'coupon') {
    return {
      type: 'coupon',
      discountType: doc.couponDiscountType,
      value: doc.couponValue,
      minOrder: doc.couponMinOrder || 0,
      expiryDays: doc.couponExpiryDays || null,
    };
  }
  return { type: 'product', productId: doc.productId };
}

// ── Reward Item redemption ────────────────────────────────────────────────────

/**
 * Validate whether a user may redeem a reward item.
 * @returns { ok:true, item } | { ok:false, error }
 */
async function checkRewardItem(user, rewardItemId) {
  const item = await RewardItem.findById(rewardItemId).populate('productId');
  if (!item) return { ok: false, error: 'Reward not found.' };
  if (!item.isRedeemable()) return { ok: false, error: 'This reward is not available right now.' };

  if (item.perUserLimit > 0 && item.userRedeemCount(user._id) >= item.perUserLimit) {
    return { ok: false, error: 'You have reached the redemption limit for this reward.' };
  }
  if (user.balanceCoin < item.coinPrice) {
    return { ok: false, error: `Not enough Mental Coins. You have ${user.balanceCoin.toLocaleString()} MC but need ${item.coinPrice.toLocaleString()} MC.` };
  }
  if (item.rewardType === 'product') {
    const product = item.productId;
    if (!product || product.isActive === false || product.status === 'hidden') {
      return { ok: false, error: 'The linked product is no longer available.' };
    }
    if (!product.isInStock()) return { ok: false, error: 'The linked product is out of stock.' };
  }
  return { ok: true, item };
}

/**
 * Atomically reserve one redemption of a reward item BEFORE granting.
 * Single conditional update enforces, at write time (not from a stale read):
 *   status active, stock unlimited (-1) or > 0, per-user limit (0 = unlimited)
 * and records the redemption with a unique entryId so a failed grant can roll
 * back exactly this reservation. The pipeline update keeps unlimited stock at
 * -1 while decrementing finite stock.
 * @returns {{ entryId, item } | null} null when no longer redeemable
 */
async function reserveRewardItem(item, user) {
  const entryId = crypto.randomUUID();
  const now = new Date();
  const filter = {
    _id: item._id,
    status: 'active',
    $or: [{ stockCount: -1 }, { stockCount: { $gt: 0 } }],
  };
  if (item.perUserLimit > 0) {
    filter.$expr = {
      $lt: [userEntryCountExpr('redeemedBy', user._id), item.perUserLimit],
    };
  }
  const reserved = await RewardItem.findOneAndUpdate(
    filter,
    [
      {
        $set: {
          redeemCount: { $add: [{ $ifNull: ['$redeemCount', 0] }, 1] },
          stockCount: {
            $cond: [{ $eq: ['$stockCount', -1] }, -1, { $subtract: ['$stockCount', 1] }],
          },
          redeemedBy: {
            $concatArrays: [
              { $ifNull: ['$redeemedBy', []] },
              [{ userId: asObjectId(user._id), at: now, entryId }],
            ],
          },
          updatedAt: now,
        },
      },
    ],
    { new: true }
  );
  return reserved ? { entryId, item: reserved } : null;
}

/**
 * Roll back a reservation made by reserveRewardItem. Guarded by entryId, so
 * it is idempotent and never touches another redemption's entry/counters.
 */
async function rollbackRewardItemReservation(itemId, entryId) {
  const now = new Date();
  await RewardItem.updateOne(
    { _id: itemId, 'redeemedBy.entryId': entryId },
    [
      {
        $set: {
          redeemCount: { $max: [0, { $subtract: [{ $ifNull: ['$redeemCount', 0] }, 1] }] },
          stockCount: {
            $cond: [{ $eq: ['$stockCount', -1] }, -1, { $add: ['$stockCount', 1] }],
          },
          redeemedBy: {
            $filter: {
              input: { $ifNull: ['$redeemedBy', []] },
              as: 'entry',
              cond: { $ne: ['$$entry.entryId', entryId] },
            },
          },
          updatedAt: now,
        },
      },
    ]
  );
}

/**
 * Record a successful reward-item redemption (stock/limit bookkeeping).
 * Legacy export kept for signature compatibility: redeemCouponItem /
 * redeemProductItem now reserve atomically BEFORE granting and do not call
 * this. External callers that grant out-of-band may still record here.
 */
async function recordRewardItemRedemption(item, user) {
  const now = new Date();
  await RewardItem.updateOne({ _id: item._id }, [
    {
      $set: {
        redeemCount: { $add: [{ $ifNull: ['$redeemCount', 0] }, 1] },
        stockCount: {
          $cond: [{ $eq: ['$stockCount', -1] }, -1, { $subtract: ['$stockCount', 1] }],
        },
        redeemedBy: {
          $concatArrays: [
            { $ifNull: ['$redeemedBy', []] },
            [{ userId: asObjectId(user._id), at: now, entryId: crypto.randomUUID() }],
          ],
        },
        updatedAt: now,
      },
    },
  ]);
}

// Reserve, or throw the most specific current reason (re-checked fresh).
async function reserveRewardItemOrThrow(user, item) {
  const reservation = await reserveRewardItem(item, user);
  if (reservation) return reservation;
  const recheck = await checkRewardItem(user, item._id).catch(() => null);
  throw new Error(
    recheck && !recheck.ok
      ? recheck.error
      : 'This reward is not available right now.'
  );
}

/**
 * Redeem a COUPON reward item (immediate, no field collection).
 * Reserve-first: stock/limit are claimed atomically, then coins are debited
 * (skipped when coinPrice is 0), then the coupon is issued. Any failure after
 * the reservation refunds the debit (if made) and rolls the reservation back.
 * @returns { promo, item }
 */
async function redeemCouponItem(user, item) {
  const actor = await freshActor(user);
  assertRewardsAllowed(actor);
  const check = await checkRewardItem(actor, item._id || item);
  if (!check.ok) throw new Error(check.error);
  const rw = check.item;
  if (rw.rewardType !== 'coupon') throw new Error('This reward is not a coupon.');

  const { entryId } = await reserveRewardItemOrThrow(actor, rw);

  let debited = false;
  try {
    if (rw.coinPrice > 0) {
      await debitCoin(actor._id, rw.coinPrice, {
        type: 'Debit',
        note: `Coin reward: ${rw.name}`,
        txId: `reward-item:${entryId}:debit`,
      });
      debited = true;
    }
    const promo = await issuePersonalCoupon(actor, grantSpecFrom(rw), { source: 'reward_item' });
    await safeAudit(actor.telegramId, 'REWARD_REDEEM_COUPON', rw._id.toString(), 'RewardItem', { name: rw.name, coinPrice: rw.coinPrice, code: promo.code });
    return { promo, item: rw };
  } catch (err) {
    if (debited) {
      await creditCoin(actor._id, rw.coinPrice, {
        type: 'Refund',
        note: 'Reward coupon failed — coin refund',
        txId: `reward-item:${entryId}:refund`,
      }).catch((e) => console.error('[RewardService] coupon refund failed', entryId, e.message));
    }
    await rollbackRewardItemReservation(rw._id, entryId).catch((e) =>
      console.error('[RewardService] reward reservation rollback failed', entryId, e.message));
    throw err;
  }
}

/**
 * Complete a PRODUCT reward item redemption after checkout fields are collected.
 * Reserve-first (as redeemCouponItem); createRedemptionOrder handles the coin
 * debit/product stock and refunds its own debit on failure — here we only roll
 * back the reward-item reservation if the grant fails.
 * @returns { order, item, product }
 */
async function redeemProductItem(user, item, checkoutData = []) {
  const actor = await freshActor(user);
  assertRewardsAllowed(actor);
  const check = await checkRewardItem(actor, item._id || item);
  if (!check.ok) throw new Error(check.error);
  const rw = check.item;
  if (rw.rewardType !== 'product') throw new Error('This reward is not a product.');

  const { entryId } = await reserveRewardItemOrThrow(actor, rw);

  try {
    const product = rw.productId;
    const order = await createRedemptionOrder(actor, product, {
      checkoutData,
      coinCost: rw.coinPrice,
      source: 'reward_item',
      debitTxId: `reward-item:${entryId}:debit`,
      refundTxId: `reward-item:${entryId}:refund`,
    });
    await safeAudit(actor.telegramId, 'REWARD_REDEEM_PRODUCT', rw._id.toString(), 'RewardItem', { name: rw.name, coinPrice: rw.coinPrice, orderId: order._id.toString() });
    return { order, item: rw, product };
  } catch (err) {
    await rollbackRewardItemReservation(rw._id, entryId).catch((e) =>
      console.error('[RewardService] reward reservation rollback failed', entryId, e.message));
    throw err;
  }
}

// ── Redeem Code ───────────────────────────────────────────────────────────────

/**
 * Validate a loaded redeem-code doc for a user (does NOT consume it).
 * @returns { ok:true, code } | { ok:false, error }
 */
function validateRedeemCode(user, code) {
  if (!code) return { ok: false, error: 'Invalid redeem code.' };
  if (!code.isValid()) return { ok: false, error: 'This code has expired or is no longer active.' };
  if (code.perUserLimit > 0 && code.userUseCount(user._id) >= code.perUserLimit) {
    return { ok: false, error: 'You have already redeemed this code.' };
  }
  if (code.rewardType === 'product') {
    const product = code.productId;
    if (!product || product.isActive === false || product.status === 'hidden') {
      return { ok: false, error: 'The linked product is no longer available.' };
    }
    if (!product.isInStock()) return { ok: false, error: 'The linked product is out of stock.' };
  }
  return { ok: true, code };
}

/**
 * Validate a redeem code for a user (does NOT consume it).
 * @returns { ok:true, code } | { ok:false, error }
 */
async function checkRedeemCode(user, codeStr) {
  const code = await RedeemCode.findOne({ code: String(codeStr || '').toUpperCase().trim() }).populate('productId');
  return validateRedeemCode(user, code);
}

/**
 * Resolve a redeem-code reference: a loaded doc, a code string, or a doc _id
 * (rewardScene passes sess.id, the _id — looking that up as a code string
 * never matched). Code-string lookup wins for 24-hex strings.
 */
async function checkRedeemCodeRef(user, ref) {
  if (ref && typeof ref === 'object' && ref.code) {
    return checkRedeemCode(user, ref.code);
  }
  const byCode = await checkRedeemCode(user, ref);
  const idRef = typeof ref === 'string' ? ref : ref && ref._id;
  if (byCode.ok || !idRef || !mongoose.isValidObjectId(String(idRef))) {
    return byCode;
  }
  const byId = await RedeemCode.findById(idRef).populate('productId');
  return byId ? validateRedeemCode(user, byId) : byCode;
}

/**
 * Atomically consume one use of a redeem code BEFORE granting.
 * Single conditional update enforces, at write time: isActive, not expired,
 * total uses below maxUses (null = unlimited), per-user limit (any positive
 * value; 0 = unlimited). The use is recorded with a unique entryId so a
 * failed grant rolls back exactly this use.
 * @returns {{ entryId, code } | null} null when no longer redeemable
 */
async function consumeRedeemCode(code, user) {
  const entryId = crypto.randomUUID();
  const now = new Date();
  const conditions = [
    // expiryDate null/missing = never expires; >= now mirrors isValid()
    // (a code expiring exactly now is still valid).
    { $or: [{ expiryDate: null }, { expiryDate: { $gte: now } }] },
    {
      $expr: {
        $or: [
          { $eq: [{ $ifNull: ['$maxUses', null] }, null] },
          { $lt: [{ $ifNull: ['$currentUses', 0] }, '$maxUses'] },
        ],
      },
    },
  ];
  if (code.perUserLimit > 0) {
    conditions.push({
      $expr: { $lt: [userEntryCountExpr('usedBy', user._id), code.perUserLimit] },
    });
  }
  const consumed = await RedeemCode.findOneAndUpdate(
    { _id: code._id, isActive: true, $and: conditions },
    [
      {
        $set: {
          currentUses: { $add: [{ $ifNull: ['$currentUses', 0] }, 1] },
          usedBy: {
            $concatArrays: [
              { $ifNull: ['$usedBy', []] },
              [{ userId: asObjectId(user._id), at: now, entryId }],
            ],
          },
          updatedAt: now,
        },
      },
    ],
    { new: true }
  );
  return consumed ? { entryId, code: consumed } : null;
}

/**
 * Roll back a use consumed by consumeRedeemCode. Guarded by entryId, so it
 * pulls only that entry and is idempotent.
 */
async function rollbackRedeemCodeUse(codeId, entryId) {
  const now = new Date();
  await RedeemCode.updateOne(
    { _id: codeId, 'usedBy.entryId': entryId },
    [
      {
        $set: {
          currentUses: { $max: [0, { $subtract: [{ $ifNull: ['$currentUses', 0] }, 1] }] },
          usedBy: {
            $filter: {
              input: { $ifNull: ['$usedBy', []] },
              as: 'entry',
              cond: { $ne: ['$$entry.entryId', entryId] },
            },
          },
          updatedAt: now,
        },
      },
    ]
  );
}

/**
 * Record a redeem-code use (usage bookkeeping).
 * Legacy export kept for signature compatibility: redeemCouponCode /
 * redeemProductCode now consume atomically BEFORE granting and do not call
 * this. External callers that grant out-of-band may still record here.
 */
async function recordRedeemCodeUse(code, user) {
  const now = new Date();
  await RedeemCode.updateOne({ _id: code._id }, [
    {
      $set: {
        currentUses: { $add: [{ $ifNull: ['$currentUses', 0] }, 1] },
        usedBy: {
          $concatArrays: [
            { $ifNull: ['$usedBy', []] },
            [{ userId: asObjectId(user._id), at: now, entryId: crypto.randomUUID() }],
          ],
        },
        updatedAt: now,
      },
    },
  ]);
}

// Consume, or throw the most specific current reason (re-checked fresh).
async function consumeRedeemCodeOrThrow(user, code) {
  const consumption = await consumeRedeemCode(code, user);
  if (consumption) return consumption;
  const recheck = await checkRedeemCode(user, code.code).catch(() => null);
  throw new Error(
    recheck && !recheck.ok
      ? recheck.error
      : 'This code has expired or is no longer active.'
  );
}

/**
 * Redeem a COUPON-type code (immediate). Consume-first; a failed grant rolls
 * the consumption back so the code is not burned.
 * @returns { promo, code }
 */
async function redeemCouponCode(user, code) {
  const actor = await freshActor(user);
  assertRewardsAllowed(actor);
  const check = await checkRedeemCodeRef(actor, code);
  if (!check.ok) throw new Error(check.error);
  const rc = check.code;
  if (rc.rewardType !== 'coupon') throw new Error('This code does not grant a coupon.');

  const { entryId } = await consumeRedeemCodeOrThrow(actor, rc);

  try {
    const promo = await issuePersonalCoupon(actor, grantSpecFrom(rc), { source: 'redeem_code' });
    await safeAudit(actor.telegramId, 'REDEEM_CODE_COUPON', rc._id.toString(), 'RedeemCode', { code: rc.code, issued: promo.code });
    return { promo, code: rc };
  } catch (err) {
    await rollbackRedeemCodeUse(rc._id, entryId).catch((e) =>
      console.error('[RewardService] redeem-code rollback failed', entryId, e.message));
    throw err;
  }
}

/**
 * Complete a PRODUCT-type code redemption after fields are collected.
 * Consume-first; a failed grant rolls the consumption back.
 * @returns { order, code, product }
 */
async function redeemProductCode(user, code, checkoutData = []) {
  const actor = await freshActor(user);
  assertRewardsAllowed(actor);
  const check = await checkRedeemCodeRef(actor, code);
  if (!check.ok) throw new Error(check.error);
  const rc = check.code;
  if (rc.rewardType !== 'product') throw new Error('This code does not grant a product.');

  const { entryId } = await consumeRedeemCodeOrThrow(actor, rc);

  try {
    const product = rc.productId;
    const order = await createRedemptionOrder(actor, product, { checkoutData, coinCost: 0, source: 'redeem_code' });
    await safeAudit(actor.telegramId, 'REDEEM_CODE_PRODUCT', rc._id.toString(), 'RedeemCode', { code: rc.code, orderId: order._id.toString() });
    return { order, code: rc, product };
  } catch (err) {
    await rollbackRedeemCodeUse(rc._id, entryId).catch((e) =>
      console.error('[RewardService] redeem-code rollback failed', entryId, e.message));
    throw err;
  }
}

// ── Listings (customer) ───────────────────────────────────────────────────────
async function listActiveRewardItems() {
  return RewardItem.find({ status: 'active' }).sort({ sortOrder: 1, createdAt: -1 }).populate('productId');
}

module.exports = {
  // coupons
  issuePersonalCoupon,
  createRedemptionOrder,
  resolveCheckoutFields,
  grantSpecFrom,
  // reward items
  checkRewardItem,
  redeemCouponItem,
  redeemProductItem,
  recordRewardItemRedemption,
  reserveRewardItem,
  rollbackRewardItemReservation,
  listActiveRewardItems,
  // redeem codes
  checkRedeemCode,
  redeemCouponCode,
  redeemProductCode,
  recordRedeemCodeUse,
  consumeRedeemCode,
  rollbackRedeemCodeUse,
  genCouponCode,
};
