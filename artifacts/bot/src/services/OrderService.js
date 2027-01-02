/**
 * OrderService
 *
 * Central handler for order lifecycle:
 *   createOrder → completeOrder | cancelAndRefund
 *
 * Handles both product types:
 *   DirectTopup  → admin delivers manually
 *   DigitalCode  → code pulled from GameCode collection automatically
 */

const mongoose = require('mongoose');
const Order = require('../models/Order');
const Product = require('../models/Product');
const GameCode = require('../models/GameCode');
const User = require('../models/User');
const Promo = require('../models/Promo');
const AccountGiveawayClaim = require('../models/AccountGiveawayClaim');
const { debitKS, creditKS, creditCoin } = require('./WalletService');
const Transaction = require('../models/Transaction');
const { auditLog } = require('./logger');
const { resolveOrderVariant, variantReservationUnits, buildVariantStockDecrement, buildVariantStockRestore } = require('../../../../lib/product-core/variant');
const { config } = require('../../config/settings');

const LOW_STOCK_THRESHOLD = 5;
// Auto-expiry is intentionally disabled until an admin configures it.
// Set ORDER_RESERVATION_MINUTES to a positive integer only when expiry is enabled.
const configuredReservationMinutes = Number(process.env.ORDER_RESERVATION_MINUTES);
const RESERVATION_MINUTES = Number.isFinite(configuredReservationMinutes) && configuredReservationMinutes > 0
  ? Math.floor(configuredReservationMinutes)
  : null;

// ── Stock warning helper ─────────────────────────────────────────────────────
async function checkStockWarning(product, telegram) {
  const threshold = (typeof product.stockWarningThreshold === 'number' && product.stockWarningThreshold > 0)
    ? product.stockWarningThreshold
    : LOW_STOCK_THRESHOLD;
  if (product.productType === 'DigitalCode') {
    const available = await GameCode.countAvailable(product._id);
    if (available <= threshold && available > 0) {
      try {
        await telegram.sendMessage(
          config.bot.adminId,
          `⚠️ *Low Stock Warning*\n\n` +
          `📦 Product: *${product.name}*\n` +
          `🗂 Type: Digital Code\n` +
          `📉 Remaining Codes: *${available}*\n\n` +
          `_Add more codes with /addcodes_`,
          { parse_mode: 'Markdown' }
        );
      } catch (err) { console.warn('[OrderService] ignored error:', err.message); }
    }
    if (available === 0) return false;
  } else {
    if (product.stockCount !== -1 && product.stockCount <= threshold && product.stockCount > 0) {
      try {
        await telegram.sendMessage(
          config.bot.adminId,
          `⚠️ *Low Stock Warning*\n\n` +
          `📦 Product: *${product.name}*\n` +
          `📉 Units Left: *${product.stockCount}*`,
          { parse_mode: 'Markdown' }
        );
      } catch (err) { console.warn('[OrderService] ignored error:', err.message); }
    }
  }
  return true;
}

/**
 * A shop-giveaway coupon is a personal 100%-off code for exactly ONE unit
 * (one unit of stock was reserved at claim time). Redeeming it with
 * quantity > 1 would hand out the extra units free without reserving or
 * decrementing stock for them — reject anything but quantity 1.
 */
function assertGiveawayCouponQuantity(giveawayClaim, quantity) {
  if (giveawayClaim && quantity !== 1) {
    const err = new Error('Giveaway coupon can only be used for quantity 1. Please order 1 unit with this coupon.');
    err.code = 'GIVEAWAY_COUPON_QTY';
    throw err;
  }
}

// ── Create order (deducts wallet atomically) ─────────────────────────────────
async function createOrder(telegramId, productId, { gameId = null, zoneId = null, gameName = null, promoCode = null, promoDiscount = 0, tierDiscount = 0, tierDiscountPct = 0, finalAmount = null, expectedUnitPrice = null, checkoutData = [], quantity = 1, idempotencyKey = null, variantId = null } = {}) {
  const user = await User.findByTelegramId(telegramId);
  if (!user) throw new Error('User not found');

  // Idempotent retry: same key returns the existing order, no second debit
  // (unique partial index is the race backstop; see catch below).
  if (idempotencyKey) {
    const existing = await Order.findOne({ userId: user._id, idempotencyKey });
    if (existing) {
      const existingProduct = await Product.findById(existing.productId);
      return { order: existing, product: existingProduct, user, duplicate: true };
    }
  }

  const product = await Product.findById(productId);
  if (!product || !product.isActive || product.status === 'hidden') throw new Error('Product not available');
  if (product.status === 'coming_soon') throw new Error('This product is coming soon');
  if (product.status === 'out_of_stock') throw new Error('Product is out of stock');

  const requestedQuantity = Math.max(1, Math.floor(Number(quantity) || 1));
  if (product.maxQuantity && requestedQuantity > product.maxQuantity) {
    throw new Error(`Maximum quantity for this product is ${product.maxQuantity}`);
  }

  // Variant checkout (Phase 5): a selected variant charges its own price and
  // reserves its own stock; the parent product's price/stock/flash sale do
  // not apply. No variant = original flow, unchanged.
  const variant = resolveOrderVariant(product, variantId, requestedQuantity);
  let effectivePrice;
  if (variant) {
    effectivePrice = variant.price;
  } else {
    if (!product.isInStock()) throw new Error('Product is out of stock');
    if (product.stockCount !== -1 && requestedQuantity > product.stockCount) {
      throw new Error(`Only ${product.stockCount} left in stock`);
    }
    effectivePrice = product.getEffectivePrice().price;
  }
  // Stale-price guard: if the live price moved since the customer saw the
  // confirmation screen, refuse and let them re-confirm at the new price
  // instead of silently charging the old (or a manipulated) amount.
  if (expectedUnitPrice !== null && Number(expectedUnitPrice) !== effectivePrice) {
    const err = new Error(`Price changed: now ${effectivePrice.toLocaleString()} KS. Please review and order again.`);
    err.code = 'PRICE_CHANGED';
    err.currentUnitPrice = effectivePrice;
    throw err;
  }
  const amount = finalAmount !== null ? finalAmount : effectivePrice * requestedQuantity;
  if (!Number.isFinite(amount) || amount < 0) throw new Error('Invalid order amount');
  // Discounts can only reduce the price — never charge above list price.
  if (amount > effectivePrice * requestedQuantity) throw new Error('Invalid order amount');
  const reservationExpiresAt = RESERVATION_MINUTES
    ? new Date(Date.now() + RESERVATION_MINUTES * 60_000)
    : null;

  if (user.balanceKS < amount) {
    throw new Error(`Insufficient balance. You have ${user.balanceKS.toLocaleString()} KS but need ${amount.toLocaleString()} KS.`);
  }

  const session = await mongoose.startSession();
  session.startTransaction();

  let order;
  let chargedUser = user;
  try {
    // Giveaway shop coupons reserve finite stock at CLAIM time. If this order is
    // redeeming one of those coupons, atomically consume the reservation instead
    // of decrementing product stock a second time. Normal orders keep the usual
    // last-unit-safe stock reservation below.
    let usedGiveawayReservation = false;
    if (promoCode) {
      const promo = await Promo.findOne({ code: String(promoCode).toUpperCase().trim() }).session(session);
      if (promo) {
        // Is this coupon a shop-giveaway coupon? (Claim exists for it —
        // covers both the reserved-stock and unlimited-stock cases.)
        const giveawayClaim = await AccountGiveawayClaim.findOne({ couponId: promo._id })
          .select('_id shopStockReserved shopStockConsumed')
          .session(session)
          .lean();
        // 100% coupon + multi-qty = free extra units. Reject before any
        // reservation is consumed; the transaction abort leaves the claim
        // untouched so the winner can retry with quantity 1.
        assertGiveawayCouponQuantity(giveawayClaim, requestedQuantity);
        if (giveawayClaim?.shopStockReserved && !giveawayClaim.shopStockConsumed) {
          const claimed = await AccountGiveawayClaim.findOneAndUpdate(
            {
              _id: giveawayClaim._id,
              shopStockReserved: true,
              shopStockConsumed: false,
            },
            { $set: { shopStockConsumed: true } },
            { new: true, session }
          );
          usedGiveawayReservation = !!claimed;
        }
      }
    }

    const reservationUnits = variant
      ? variantReservationUnits(variant, requestedQuantity, usedGiveawayReservation)
      : (product.stockCount === -1 || usedGiveawayReservation ? 0 : requestedQuantity);
    if (variant) {
      // Atomic variant-stock reservation (also re-validates the variant is
      // still active/orderable at commit time). Unlimited variants hold no
      // units but still re-check availability through the same filter.
      const dec = buildVariantStockDecrement(product._id, variant.variantId, requestedQuantity);
      const reserved = await Product.updateOne(dec.filter, dec.update, { session });
      if (reserved.matchedCount !== 1) throw new Error('Variant stock changed; please retry');
    } else if (reservationUnits > 0) {
      const reserved = await Product.findOneAndUpdate(
        {
          _id: product._id, isActive: true,
          // Re-check status at reservation time (admin may have hidden /
          // closed the product after the initial read) — Mini App parity.
          status: { $nin: ['hidden', 'coming_soon', 'out_of_stock'] },
          stockCount: { $gte: reservationUnits },
        },
        { $inc: { stockCount: -reservationUnits } },
        { new: true, session }
      );
      if (!reserved) throw new Error('Product stock changed; please retry');
    }

    chargedUser = await User.findOneAndUpdate(
      { _id: user._id, balanceKS: { $gte: amount } },
      { $inc: { balanceKS: -amount }, $set: { lastActive: new Date() } },
      { new: true, session }
    );
    if (!chargedUser) throw new Error('Balance changed, please retry');

    order = await Order.create([{
      userId: user._id,
      productId: product._id,
      productType: product.productType,
      amount,
      originalAmount: effectivePrice * requestedQuantity,
      quantity: requestedQuantity,
      unitPrice: effectivePrice,
      variantId: variant ? variant.variantId : null,
      variantName: variant ? variant.name : null,
      reservationUnits,
      reservationExpiresAt,
      promoCode,
      promoDiscount,
      tierDiscount,
      tierDiscountPct,
      gameId,
      zoneId,
      gameName,
      checkoutData,
      ...(idempotencyKey ? { idempotencyKey } : {}),
      status: 'Pending',
    }], { session });
    order = order[0];

    // Append-only Purchase ledger entry in the same transaction as the
    // wallet deduction — deterministic txId makes retries idempotent and
    // gives the customer a quotable payment reference.
    const purchaseTxId = `ORD-${order._id}`;
    if (amount > 0) {
      await Transaction.create([{
        userId: user._id,
        type: 'Purchase',
        wallet: 'KS',
        amount: -amount,
        balanceBefore: chargedUser.balanceKS + amount,
        balanceAfter: chargedUser.balanceKS,
        txId: purchaseTxId,
        status: 'Completed',
        note: `Order #${order._id.toString().slice(-8).toUpperCase()} — ${product.name}`,
      }], { session });
    }
    await Order.updateOne({ _id: order._id }, { $set: { transactionId: purchaseTxId } }, { session });
    order.transactionId = purchaseTxId;

    await session.commitTransaction();
  } catch (err) {
    await session.abortTransaction();
    // Concurrent duplicate with the same idempotency key: the unique index
    // rejected our insert and the transaction aborted (no money moved) —
    // return the winner's order.
    if (err && err.code === 11000 && idempotencyKey) {
      const existing = await Order.findOne({ userId: user._id, idempotencyKey });
      if (existing) return { order: existing, product, user, duplicate: true };
    }
    throw err;
  } finally {
    session.endSession();
  }

  await auditLog(telegramId, 'ORDER_CREATED', order._id.toString(), 'Order', {
    product: product.name,
    amount,
    productType: product.productType,
  });

  return { order, product, user: chargedUser };
}

// ── Mark order as Processing ──────────────────────────────────────────────────
async function markProcessing(orderId, adminId) {
  const order = await Order.findOneAndUpdate(
    { _id: orderId, status: 'Pending' },
    { $set: { status: 'Processing' }, $push: { statusHistory: { status: 'Processing', at: new Date(), byAdminId: adminId } } },
    { new: true },
  ).populate('userId').populate('productId');
  if (!order) {
    const existing = await Order.findById(orderId).select('status');
    if (!existing) throw new Error('Order not found');
    throw new Error(`Cannot mark Processing — order is ${existing.status}`);
  }

  await auditLog(adminId, 'ORDER_MARK_PROCESSING', orderId, 'Order', {});
  return order;
}

// ── Complete order — admin triggered ─────────────────────────────────────────
async function completeOrder(orderId, adminId, deliveredData, telegram) {
  const order = await Order.findById(orderId).populate('userId').populate('productId');
  if (!order) throw new Error('Order not found');
  if (!['Pending', 'Processing'].includes(order.status)) throw new Error(`Order is already ${order.status}`);

  let finalDelivery = deliveredData;

  // Auto-pull codes for DigitalCode products — one code per unit ordered.
  const pulledCodes = [];
  if (order.productType === 'DigitalCode' && !deliveredData) {
    const qty = Math.max(1, order.orderQuantity || 1);
    for (let i = 0; i < qty; i += 1) {
      const gameCode = await GameCode.pullCode(order.productId._id);
      if (!gameCode) {
        // Not enough codes: return every pulled code to stock, fail cleanly.
        for (const pulled of pulledCodes) {
          await GameCode.findByIdAndUpdate(pulled._id, { isUsed: false, usedAt: null, usedBy: null }).catch(() => {});
        }
        throw new Error(`Only ${pulledCodes.length}/${qty} digital codes available. Add codes with /addcodes.`);
      }
      await GameCode.findByIdAndUpdate(gameCode._id, { usedBy: order._id });
      pulledCodes.push(gameCode);
    }
    finalDelivery = pulledCodes.map((c) => c.code).join('\n');
  }

  // Atomic claim: only one of complete/cancel can win the transition.
  const claimed = await Order.findOneAndUpdate(
    { _id: orderId, status: { $in: ['Pending', 'Processing'] } },
    {
      $set: { status: 'Success', deliveredData: finalDelivery, processedBy: adminId },
      $push: { statusHistory: { status: 'Success', at: new Date(), byAdminId: adminId, note: 'Delivered' } },
    },
    { new: true },
  ).populate('userId').populate('productId');
  if (!claimed) {
    // Lost the race (e.g. cancelled first): return a pulled code to stock.
    for (const pulled of pulledCodes) {
      await GameCode.findByIdAndUpdate(pulled._id, { isUsed: false, usedAt: null, usedBy: null }).catch(() => {});
    }
    const existing = await Order.findById(orderId).select('status');
    throw new Error(`Order is already ${existing ? existing.status : 'gone'}`);
  }
  Object.assign(order, claimed.toObject ? claimed.toObject() : claimed);

  // Stock warning after completion
  if (telegram && order.productId) {
    await checkStockWarning(order.productId, telegram);
  }

  await auditLog(adminId, 'ORDER_COMPLETED', orderId, 'Order', { productType: order.productType });

  // ── Notifications + Tier recalc (non-blocking) ─────────────────────────────
  setImmediate(async () => {
    try {
      const NotificationService = require('./NotificationService');
      const TierService         = require('./TierService');
      const telegramId = order.userId?.telegramId;
      if (telegramId) {
        await NotificationService.notifyOrderCompleted(telegramId, {
          orderId:     order._id,
          productName: order.productId?.name || 'Unknown',
          amount:      order.amount,
        });
      }
      await TierService.recalcUserTiers(order.userId._id);
      // MC cashback (if enabled)
      const PromoPerksService = require('./PromoPerksService');
      await PromoPerksService.giveCashback(order, telegram);
      // Live feed notification
      if (telegram) {
        const LiveFeedService = require('./LiveFeedService');
        await LiveFeedService.postPurchase(telegram, {
          user:        order.userId,
          productId:  order.productId?._id,
          productName: order.productId?.name || 'Unknown',
          qty:          order.orderQuantity || 1,
          eventKey:     `purchase:${order._id}`,
        }).catch(() => {});
      }
    } catch (e) {
      console.error('[OrderService] post-complete hooks error:', e.message);
    }
  });

  return order;
}

// ── Cancel & Refund ───────────────────────────────────────────────────────────
async function cancelAndRefund(orderId, adminId, reason) {
  // Atomic claim Pending/Processing→Cancelled: exactly one caller refunds,
  // even under double-tap or admin+customer cancelling simultaneously.
  const order = await Order.findOneAndUpdate(
    { _id: orderId, status: { $in: ['Pending', 'Processing'] } },
    {
      $set: { status: 'Cancelled', cancelReason: reason, processedBy: adminId },
      $push: { statusHistory: { status: 'Cancelled', at: new Date(), byAdminId: adminId, note: reason } },
    },
    { new: true },
  ).populate('userId').populate('productId');
  if (!order) {
    const existing = await Order.findById(orderId).select('status');
    if (!existing) throw new Error('Order not found');
    throw new Error(`Order is already ${existing.status}`);
  }

  try {
    // Deterministic refund reference: a retry can never refund twice.
    if (order.amount > 0) {
      const { transaction } = await creditKS(order.userId._id, order.amount, {
        type: 'Refund',
        note: `Refund for cancelled order #${String(orderId).slice(-8).toUpperCase()}`,
        txId: `REFUND-${order._id}`,
      });
      await Order.updateOne({ _id: order._id }, { $set: { refundTransactionId: transaction.txId } });
      order.refundTransactionId = transaction.txId;
    } else if (order.amount === 0 && order.coinCost > 0) {
      // Coin-reward redemption (amount 0, MC spent in coinCost): refund the
      // coins. Deterministic txId — creditCoin is idempotent on it, so a
      // retry after a partial failure can never refund twice.
      const coinTxId = `REFUND-COIN-${order._id}`;
      await creditCoin(order.userId._id, order.coinCost, {
        type: 'Refund',
        note: `Coin refund for cancelled order #${String(orderId).slice(-8).toUpperCase()}`,
        txId: coinTxId,
      });
      await Order.updateOne({ _id: order._id }, { $set: { refundTransactionId: coinTxId } });
      order.refundTransactionId = coinTxId;
    }
  } catch (err) {
    // Refund failed — restore the order so it can be retried/completed;
    // never leave a cancelled order with the customer's money taken.
    await Order.updateOne(
      { _id: order._id, status: 'Cancelled' },
      { $set: { status: 'Pending', cancelReason: null } },
    ).catch((e) => console.error('[OrderService] cancel rollback failed', orderId, e.message));
    throw err;
  }

  // Release reserved stock exactly once. Variant orders restore variant
  // stock (and never fall back to parent stock: an unlimited-variant order
  // holds 0 units and must not inflate the parent count).
  const releasedUnits = order.variantId
    ? (order.reservationUnits > 0 ? order.reservationUnits : 0)
    : (order.reservationUnits > 0
      ? order.reservationUnits
      : (order.productId && order.productId.stockCount !== -1 ? 1 : 0));
  const released = await Order.findOneAndUpdate(
    { _id: order._id, reservationReleasedAt: null },
    { $set: { reservationReleasedAt: new Date(), reservationExpiresAt: null } },
    { new: true },
  );
  if (released && order.productId && releasedUnits > 0) {
    if (order.variantId) {
      const restore = buildVariantStockRestore(order.productId._id, order.variantId, releasedUnits);
      await Product.updateOne(restore.filter, restore.update);
    } else {
      await Product.findByIdAndUpdate(order.productId._id, { $inc: { stockCount: releasedUnits } });
    }
  }

  await auditLog(adminId, 'ORDER_CANCELLED_REFUNDED', orderId, 'Order', { reason, refundAmount: order.amount });

  setImmediate(async () => {
    try {
      const NotificationService = require('./NotificationService');
      const telegramId = order.userId?.telegramId;
      if (telegramId) {
        await NotificationService.notifyOrderCancelled(telegramId, {
          orderId: order._id,
          productName: order.productId?.name || 'Unknown',
          reason,
        });
        await NotificationService.notifyRefundCompleted(telegramId, {
          orderId: order._id,
          productName: order.productId?.name || 'Unknown',
          amount: order.amount,
        });
      }
    } catch (e) {
      console.error('[OrderService] cancel notification error:', e.message);
    }
  });

  return order;
}

// ── Expire stale reservations and refund unpaid orders ─────────────────────────
async function expirePendingOrders({ limit = 100 } = {}) {
  const cutoff = new Date();
  const candidates = await Order.find({
    status: 'Pending',
    reservationExpiresAt: { $ne: null, $lte: cutoff },
  }).select('_id').sort({ reservationExpiresAt: 1 }).limit(limit).lean();

  let expired = 0;
  let failed = 0;
  for (const candidate of candidates) {
    const session = await mongoose.startSession();
    session.startTransaction();
    try {
      const order = await Order.findOneAndUpdate(
        { _id: candidate._id, status: 'Pending', reservationExpiresAt: { $ne: null, $lte: cutoff } },
        {
          $set: {
            status: 'Cancelled',
            cancelReason: 'Reservation expired before payment completion',
            reservationReleasedAt: new Date(),
            reservationExpiresAt: null,
          },
          $push: {
            statusHistory: {
              status: 'Cancelled',
              at: new Date(),
              note: 'Reservation expired before payment completion',
            },
          },
        },
        { new: true, session }
      );
      if (!order) {
        await session.abortTransaction();
        continue;
      }

      if (order.reservationUnits > 0) {
        if (order.variantId) {
          const restore = buildVariantStockRestore(order.productId, order.variantId, order.reservationUnits);
          await Product.updateOne(restore.filter, restore.update, { session });
        } else {
          await Product.findOneAndUpdate(
            { _id: order.productId },
            { $inc: { stockCount: order.reservationUnits } },
            { session }
          );
        }
      }

      if (order.amount > 0) {
        const { transaction } = await creditKS(order.userId, order.amount, {
          type: 'Refund',
          note: `Expired reservation refund for order #${order._id.toString().slice(-8).toUpperCase()}`,
          txId: `REFUND-${order._id}`,
          session,
        });
        await Order.updateOne({ _id: order._id }, { $set: { refundTransactionId: transaction.txId } }, { session });
      }

      await session.commitTransaction();
      expired++;
      await auditLog('system', 'ORDER_RESERVATION_EXPIRED', order._id.toString(), 'Order', {
        refundAmount: order.amount,
        releasedUnits: order.reservationUnits,
      });
    } catch (err) {
      failed++;
      await session.abortTransaction().catch(() => {});
      console.error(`[OrderService] reservation expiry failed for ${candidate._id}:`, err.message);
    } finally {
      await session.endSession();
    }
  }
  return { expired, failed, scanned: candidates.length };
}

// ── Pull digital code (for preview) ──────────────────────────────────────────
async function peekDigitalStock(productId) {
  return GameCode.countAvailable(productId);
}

// ── Add digital codes (admin) ─────────────────────────────────────────────────
async function addDigitalCodes(productId, codes, adminId) {
  const unique = [...new Set(codes.map((code) => code.trim()).filter(Boolean))];
  const docs = unique.map((code) => ({ productId, code, addedBy: adminId }));
  let inserted = [];
  try {
    inserted = await GameCode.insertMany(docs, { ordered: false });
  } catch (err) {
    // Unique code index: duplicates in the batch / already stocked are
    // rejected while the rest insert (ordered:false). Report what landed.
    if (err && (err.code === 11000 || err.name === 'MongoBulkWriteError')) {
      inserted = err.insertedDocs || [];
    } else throw err;
  }

  // Sync stockCount on product
  const available = await GameCode.countAvailable(productId);
  await Product.findByIdAndUpdate(productId, { stockCount: available });

  await auditLog(adminId, 'ADD_DIGITAL_CODES', productId.toString(), 'Product', {
    count: inserted.length,
  });

  return inserted.length;
}

module.exports = {
  assertGiveawayCouponQuantity,
  createOrder,
  markProcessing,
  completeOrder,
  cancelAndRefund,
  checkStockWarning,
  peekDigitalStock,
  addDigitalCodes,
  expirePendingOrders,
};
