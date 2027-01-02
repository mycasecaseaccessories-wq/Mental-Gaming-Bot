const mongoose = require('mongoose');

const userSchema = new mongoose.Schema(
  {
    telegramId: { type: Number, required: true, unique: true },
    username:   { type: String, default: null },
    first_name: { type: String, default: null },

    // ── Dual Wallet ──────────────────────────────────────────────────────────
    balanceKS:      { type: Number, default: 0, min: 0 },
    balanceCoin:    { type: Number, default: 0, min: 0 },
    totalDeposited: { type: Number, default: 0, min: 0 },
    // Unrecovered chargeback/refund shortfall: balances floor at 0 and the
    // remainder is recorded here as debt (never a negative balance).
    // REQUIRES OWNER DECISION: whether/how debt is collected from FUTURE
    // credits (offset next top-up? coin bonuses/commissions? purchases
    // blocked while in debt? expiry/forgiveness? manual admin clear?) is
    // not defined anywhere in code, so nothing auto-offsets it today.
    // Available balance at reversal time IS collected (partial debit);
    // only the shortfall lands here. Do not invent an offset rule.
    debtKS:         { type: Number, default: 0, min: 0 },
    debtCoin:       { type: Number, default: 0, min: 0 },
    // Idempotency guards applied atomically (same single-document update)
    // with top-up credits / wallet reversals, so a crash + retry/sweeper
    // can never move the same money twice.
    // RETENTION: do NOT prune. A guard is the only exactly-once record for
    // the KS top-up credit (its ledger row is the top-up itself) and for
    // reversal debit/debt splits; a chargeback webhook can be retried
    // arbitrarily late, and pruning would let it debit again. Growth is
    // ~3-4 short ids per top-up. Pruning needs an owner-approved retention
    // window longer than any webhook/sweeper retry horizon, or a move to
    // a separate guard collection — neither exists yet.
    appliedWalletTxIds: { type: [String], default: [] },
    // Split of the most recent wallet reversal (debit vs debt), written in
    // the same atomic update as the reversal itself for crash-safe retry.
    // Single slot: an older reversal's retry recovers its split from the
    // ledger + Transaction reversalDebt* fields instead (WalletService).
    walletReversalAudit: { type: mongoose.Schema.Types.Mixed, default: null },
    // Per-txId debit/debt split for debitCoinOrDebt (referral reversal),
    // written atomically with the debit so retries recover the exact split.
    walletDebitAudit: { type: mongoose.Schema.Types.Mixed, default: null },

    membershipTier: { type: String, enum: ['Silver', 'Gold', 'Platinum'], default: 'Silver' },

    // ── Dual Tier System (based on completed order spending) ─────────────────
    lifetimeTier:  { type: String, default: 'Bronze' },
    activeTier:    { type: String, default: 'Bronze' },
    lifetimeSpend: { type: Number, default: 0, min: 0, comment: 'All-time completed order spend (KS)' },
    yearlySpend:   { type: Number, default: 0, min: 0, comment: 'Last 365 days completed order spend (KS)' },

    // ── Spin Wheel ───────────────────────────────────────────────────────────
    lastSpinAt: { type: Date, default: null },
    // Banked "Free Spin" prizes. Claimed atomically ($inc -1, guarded > 0)
    // before the daily free spin; winning one increments this instead of
    // nulling lastSpinAt (which raced with the daily-limit claim).
    freeSpinTickets: { type: Number, default: 0, min: 0 },

    // ── Daily Check-In ───────────────────────────────────────────────────────
    checkInStreak:   { type: Number, default: 0, min: 0 },
    longestStreak:   { type: Number, default: 0, min: 0 },
    totalCheckIns:   { type: Number, default: 0, min: 0 },
    lastCheckInDate: { type: String, default: null },

    // ── Moderation ───────────────────────────────────────────────────────────
    warningsCount:     { type: Number, default: 0, min: 0 },
    restrictedRights:  { type: [String], default: [] },
    restrictedUntil:   { type: Date, default: null },
    restrictionReason: { type: String, default: null },
    isBlocked:         { type: Boolean, default: false },

    // ── Referral ─────────────────────────────────────────────────────────────
    referralCode: { type: String, default: null },

    // ── Attribution Analytics ─────────────────────────────────────────────────
    // Tracks where the user came from on first join (never overwritten after set).
    joinSource: {
      type: String,
      enum:    ['direct', 'referral', 'channel', 'share', 'unknown'],
      default: 'unknown',
      index:   true,
      comment: 'How the user first found the bot',
    },
    joinRef: {
      type:    String,
      default: null,
      comment: 'referral code | channel post ID | product ID | null',
    },
    joinTag: {
      type:    String,
      default: null,
      maxlength: 64,
      comment: 'Optional first-touch campaign/source tag for referral analytics',
    },

    // ── Onboarding ────────────────────────────────────────────────────────────
    onboardingDone: {
      type:    Boolean,
      default: false,
      comment: 'True after user completes or skips the first-time tour',
    },
    onboardingBonusClaimed: {
      type:    Boolean,
      default: false,
      comment: 'True once the 100 MC welcome bonus has been credited',
    },

    // ── Outline VPN free trial (once per user) ───────────────────────────────
    vpnTrialClaimedAt: { type: Date, default: null },

    // ── Birthday Gift ────────────────────────────────────────────────────────
    birthdayMonth: { type: Number, default: null, min: 1, max: 12 },
    birthdayDay:   { type: Number, default: null, min: 1, max: 31 },
    lastBirthdayGiftYear: { type: Number, default: null, comment: 'Year the birthday MC gift was last credited' },

    // ── Win-back ─────────────────────────────────────────────────────────────
    lastWinbackAt: { type: Date, default: null, comment: 'When the last win-back bonus was sent' },

    // ── Preferences ──────────────────────────────────────────────────────────
    theme:    { type: String, enum: ['light', 'dark', 'auto'], default: 'auto' },
    language: { type: String, enum: ['en', 'mm'], default: 'en' },
    joinDate:   { type: Date, default: Date.now },
    lastActive: { type: Date, default: Date.now },
  },
  { timestamps: true, versionKey: false }
);

// ── Indexes ───────────────────────────────────────────────────────────────────
// Partial (NOT sparse): a sparse unique index still indexes documents whose
// referralCode is explicitly null. Because the schema applies `default: null`,
// every new user is created with referralCode === null, so the FIRST such user
// occupies the single allowed null slot and every subsequent signup fails with a
// duplicate-key error (E11000) — findOrCreate then returns null and the user is
// never saved (invisible to admin, uncounted, "press /start first" on buttons).
// A partial index only enforces uniqueness when referralCode is an actual string,
// so nulls/missing are never indexed.
userSchema.index(
  { referralCode: 1 },
  { unique: true, partialFilterExpression: { referralCode: { $type: 'string' } } }
);

userSchema.methods.hasRight = function (right) {
  return !this.restrictedRights.includes(right);
};

userSchema.methods.recalcTier = function () {
  const d = this.totalDeposited || 0;
  if (d >= 2_000_000)    this.membershipTier = 'Platinum';
  else if (d >= 500_000) this.membershipTier = 'Gold';
  else                   this.membershipTier = 'Silver';
};

userSchema.statics.findByTelegramId = function (telegramId) {
  return this.findOne({ telegramId });
};

userSchema.statics.findOrCreate = async function (telegramId, username, firstName) {
  // Always coerce to Number — Telegram IDs are always numeric
  const numId = Number(telegramId);

  // Step 1 — find by number OR string (handles legacy docs stored as string)
  let user = await this.findOne({ $or: [{ telegramId: numId }, { telegramId: String(telegramId) }] });

  if (user) {
    // Normalise type in background if stored as string
    if (typeof user.telegramId !== 'number') {
      this.updateOne({ _id: user._id }, { $set: { telegramId: numId, lastActive: new Date() } }).catch(() => {});
    } else {
      const patch = { lastActive: new Date() };
      if (username)  patch.username   = username;
      if (firstName) patch.first_name = firstName;
      this.updateOne({ _id: user._id }, { $set: patch }).catch(() => {});
    }
    return user;
  }

  // Step 2 — not found; create
  try {
    user = await this.create({
      telegramId: numId,
      username:   username   || null,
      first_name: firstName  || null,
      lastActive: new Date(),
    });
    return user;
  } catch (createErr) {
    console.error('[User] create error for', numId, ':', createErr.code, createErr.message);
    // Duplicate key — race condition; try both forms again
    if (createErr.code === 11000) {
      return this.findOne({ $or: [{ telegramId: numId }, { telegramId: String(telegramId) }] });
    }
    return null;
  }
};

module.exports = mongoose.model('User', userSchema);
