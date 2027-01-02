'use strict';
/**
 * Variant checkout rules shared by the Telegram bot and the Mini App API.
 *
 * A variant is an embedded sub-document on the product with its own price,
 * stock and status (Phase 3). Checkout with a variant charges the variant
 * price and reserves variant stock — never the parent product's. Products
 * without a selected variant keep the original single-product flow exactly.
 *
 * Supplier fields on a variant (costPrice, supplierMappingId) are never
 * read here, so nothing in this module can leak them to customers.
 */

const VARIANT_ID_RE = /^[A-Za-z0-9][A-Za-z0-9._-]{0,63}$/;

class VariantError extends Error {
  constructor(status, code, message) {
    super(message);
    this.status = status;
    this.code = code;
  }
}

/**
 * Resolve a customer-selected variant for checkout.
 * Returns null when no variant was selected (legacy/main-product flow).
 * Throws VariantError (400 invalid id, 409 unavailable) otherwise.
 */
function resolveOrderVariant(product, variantId, quantity = 1) {
  if (variantId === null || variantId === undefined || variantId === '') return null;
  if (typeof variantId !== 'string' || !VARIANT_ID_RE.test(variantId)) {
    throw new VariantError(400, 'VARIANT_INVALID', 'Invalid variant');
  }
  const qty = Math.max(1, Math.floor(Number(quantity) || 1));
  const variants = product && Array.isArray(product.variants) ? product.variants : [];
  const variant = variants.find((v) => v && v.variantId === variantId);
  if (!variant || variant.status === 'hidden') {
    throw new VariantError(409, 'VARIANT_UNAVAILABLE', 'This variant is no longer available');
  }
  if (variant.status === 'coming_soon') {
    throw new VariantError(409, 'VARIANT_COMING_SOON', 'This variant is coming soon');
  }
  // Missing status = active (legacy docs; display layers already treat it so).
  if (variant.status != null && variant.status !== '' && variant.status !== 'active' && variant.status !== 'out_of_stock') {
    throw new VariantError(409, 'VARIANT_UNAVAILABLE', 'This variant is no longer available');
  }
  const price = Number(variant.price);
  if (!Number.isFinite(price) || price < 0) {
    throw new VariantError(409, 'VARIANT_PRICE_UNAVAILABLE', 'Variant price unavailable');
  }
  const stockCount = typeof variant.stockCount === 'number' ? variant.stockCount : -1;
  if (variant.status === 'out_of_stock' || stockCount === 0) {
    throw new VariantError(409, 'VARIANT_OUT_OF_STOCK', 'This variant is out of stock');
  }
  if (stockCount !== -1 && qty > stockCount) {
    throw new VariantError(409, 'VARIANT_INSUFFICIENT_STOCK', `Only ${stockCount} left in stock for this variant`);
  }
  return {
    variantId: variant.variantId,
    name: typeof variant.name === 'string' ? variant.name : '',
    price,
    originalPrice: typeof variant.originalPrice === 'number' ? variant.originalPrice : null,
    stockCount,
  };
}

/**
 * Finite variant-stock units an order holds. Unlimited variants (-1) and
 * giveaway-reserved orders hold none — the giveaway claim already reserved
 * its unit at claim time, so decrementing again would double-count.
 */
function variantReservationUnits(variant, quantity, usedGiveawayReservation = false) {
  if (!variant || usedGiveawayReservation) return 0;
  if (variant.stockCount === -1) return 0;
  return Math.max(1, Math.floor(Number(quantity) || 1));
}

// Aggregation-pipeline update adjusting one embedded variant's finite stock.
// Unlimited (-1) variants are left untouched so they stay unlimited.
function variantStockPipeline(variantId, delta) {
  return [{
    $set: {
      variants: {
        $map: {
          input: { $ifNull: ['$variants', []] },
          as: 'v',
          in: {
            $cond: [
              {
                $and: [
                  { $eq: ['$$v.variantId', variantId] },
                  { $ne: ['$$v.stockCount', -1] },
                ],
              },
              { $mergeObjects: ['$$v', { stockCount: { $add: ['$$v.stockCount', delta] } }] },
              '$$v',
            ],
          },
        },
      },
    },
  }];
}

/**
 * Atomic variant-stock reservation: matches only while the product is
 * orderable and the variant is active with enough stock (or unlimited),
 * so concurrent checkouts cannot oversell the last units. Apply with
 * updateOne(filter, update, { session }) and require matchedCount === 1.
 */
function buildVariantStockDecrement(productId, variantId, quantity) {
  const qty = Math.max(1, Math.floor(Number(quantity) || 1));
  return {
    filter: {
      _id: productId,
      isActive: true,
      status: { $nin: ['hidden', 'coming_soon', 'out_of_stock'] },
      variants: {
        $elemMatch: {
          variantId,
          status: { $nin: ['hidden', 'coming_soon', 'out_of_stock'] },
          $or: [{ stockCount: -1 }, { stockCount: { $gte: qty } }],
        },
      },
    },
    update: variantStockPipeline(variantId, -qty),
  };
}

/**
 * Restore variant stock on cancel/refund/expiry. No status gate: the units
 * go back even if an admin has since hidden the product or variant. A
 * deleted variant simply matches nothing.
 */
function buildVariantStockRestore(productId, variantId, units) {
  const qty = Math.max(0, Math.floor(Number(units) || 0));
  return {
    filter: { _id: productId, variants: { $elemMatch: { variantId } } },
    update: variantStockPipeline(variantId, qty),
  };
}

module.exports = {
  VariantError,
  resolveOrderVariant,
  variantReservationUnits,
  buildVariantStockDecrement,
  buildVariantStockRestore,
};
