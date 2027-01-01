const mongoose = require('mongoose');

const transactionSchema = new mongoose.Schema(
  {
    userId: {
      type: mongoose.Schema.Types.ObjectId,
      ref: 'User',
      required: true,
    },
    type: {
      type: String,
      enum: ['Topup', 'Purchase', 'Refund', 'Bonus', 'Debit', 'AdminCredit', 'AdminDebit'],
      required: true,
    },
    wallet: {
      type: String,
      enum: ['KS', 'Coin'],
      required: true,
    },
    amount: {
      type: Number,
      required: true,
      comment: 'Positive = credit, Negative = debit',
    },
    balanceBefore: {
      type: Number,
      required: true,
    },
    balanceAfter: {
      type: Number,
      required: true,
    },
    txId: {
      type: String,
      unique: true,
      sparse: true,
      comment: 'Unique reference ID — prevents duplicate processing',
    },
    status: {
      type: String,
      enum: ['Pending', 'Completed', 'Rejected'],
      default: 'Completed',
    },
    paymentMethod: {
      type: String,
      default: null,
      comment: 'e.g. KPay, Wave, AYA Pay',
    },
    screenshotUrl: {
      type: String,
      default: null,
      comment: 'Telegram file_id of payment screenshot',
    },
    screenshotHash: {
      type: String,
      default: null,
      index: true,
      comment: 'MD5 of file_id — used for Telegram-side duplicate screenshot detection',
    },
    screenshotContentHash: {
      type: String,
      default: null,
      index: true,
      comment: 'SHA-256 of uploaded image bytes — Mini App duplicate detection before admin notification',
    },
    note: {
      type: String,
      default: '',
    },
    processedBy: {
      type: Number,
      default: null,
      comment: 'Admin Telegram ID who approved/rejected',
    },
    rejectionReason: {
      type: String,
      default: null,
    },
    reversalTxId: {
      type: String,
      default: null,
      index: true,
      comment: 'Referral commission reversal ledger transaction linked to a refunded/charged-back top-up',
    },
    reversedAt: {
      type: Date,
      default: null,
    },
    reversalReason: {
      type: String,
      default: null,
    },
    // Top-up approval completion tracking (crash recovery): a top-up is
    // claimed Pending->Completed first (approvalClaimedAt), then credited
    // (creditAppliedAt), then bonus/coupon completion (completionAppliedAt).
    // Completed + approvalClaimedAt + missing later stamps = claimed but
    // not fully credited; the sweeper finishes it exactly once. Legacy
    // Completed rows have no approvalClaimedAt and are assumed credited.
    approvalClaimedAt: { type: Date, default: null, index: true },
    creditAppliedAt: { type: Date, default: null },
    completionAppliedAt: { type: Date, default: null },
    bonusCoins: { type: Number, default: null },
    happyHourCoins: { type: Number, default: null },
    topupCouponCode: { type: String, default: null },
    // Wallet (KS/bonus/totalDeposited) reversal for refund/chargeback,
    // separate from reversalTxId above (referral commission reversal).
    walletReversalTxId: { type: String, default: null, index: true },
    walletReversedAt: { type: Date, default: null },
    reversalDebtKS: { type: Number, default: 0 },
    reversalDebtCoin: { type: Number, default: 0 },
    timestamp: {
      type: Date,
      default: Date.now,
      index: true,
    },
  },
  { versionKey: false }
);

transactionSchema.index({ userId: 1, status: 1 });
transactionSchema.index({ userId: 1, type: 1, timestamp: -1 });
transactionSchema.index({ userId: 1, timestamp: -1 });
transactionSchema.index({ type: 1, status: 1, timestamp: -1 });
transactionSchema.index(
  { userId: 1 },
  {
    unique: true,
    partialFilterExpression: { type: 'Topup', status: 'Pending' },
    name: 'uniq_pending_topup_per_user',
  }
);

transactionSchema.statics.isDuplicate = async function (txId) {
  if (!txId) return false;
  const existing = await this.findOne({ txId });
  return !!existing;
};

transactionSchema.statics.hasPendingTopup = async function (userId) {
  const pending = await this.findOne({ userId, type: 'Topup', status: 'Pending' });
  return !!pending;
};

module.exports = mongoose.model('Transaction', transactionSchema);
