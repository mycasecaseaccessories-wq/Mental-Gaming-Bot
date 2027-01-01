/**
 * AccountGiveawayClaim — one claim record per user per giveaway.
 * Created FIRST (claim-record-first pattern) so the unique index blocks
 * double-claims even under concurrent taps; rolled back if delivery fails.
 */
const mongoose = require('mongoose');

const accountGiveawayClaimSchema = new mongoose.Schema(
  {
    giveawayId: {
      type: mongoose.Schema.Types.ObjectId,
      ref: 'AccountGiveaway',
      required: true,
    },
    telegramId: {
      type: Number,
      required: true,
    },
    credentialId: {
      type: mongoose.Schema.Types.ObjectId,
      ref: 'AccountCredential',
      default: null,
    },
    // Multi-slot (shared/invite) account claims record the per-buyer sale here.
    slotId: {
      type: mongoose.Schema.Types.ObjectId,
      ref: 'AccountSlot',
      default: null,
    },
    // Shop-product claims hand out a personal 100%-off coupon instead of stock.
    couponId: {
      type: mongoose.Schema.Types.ObjectId,
      ref: 'Promo',
      default: null,
    },
    // Finite shop stock is reserved at giveaway-claim time so coupons can never
    // be minted beyond physical stock. OrderService consumes this reservation
    // instead of decrementing stock a second time.
    shopStockReserved: { type: Boolean, default: false },
    shopStockConsumed: { type: Boolean, default: false },
    // Delivery lifecycle: 'pending' = claim recorded, delivery in flight;
    // 'delivered' = credential/slot/coupon handed out. Rollback paths DELETE
    // the claim (rather than persisting 'failed') so the unique
    // {giveawayId, telegramId} index never blocks a legitimate retry;
    // 'failed' remains in the enum for a future sweeper/stats tooling.
    status: {
      type: String,
      enum: ['pending', 'delivered', 'failed'],
      default: 'pending',
      index: true,
    },
    deliveredAt: { type: Date, default: null },
    // 1-based position in the quota at claim time (claimedCount after the
    // atomic increment) — FCFS order proof for stats/support.
    quotaSeq: { type: Number, default: null },
    // Snapshots so participant lists/CSV survive product renames/deletion
    // and username changes.
    productTitle: { type: String, default: null },
    kind: { type: String, enum: ['account', 'shop', null], default: null },
    username: { type: String, default: null },
  },
  { timestamps: true, versionKey: false }
);

accountGiveawayClaimSchema.index({ giveawayId: 1, telegramId: 1 }, { unique: true });
// Sweeper support: find orphaned in-flight claims by age.
accountGiveawayClaimSchema.index({ status: 1, createdAt: 1 });

module.exports = mongoose.model('AccountGiveawayClaim', accountGiveawayClaimSchema);
