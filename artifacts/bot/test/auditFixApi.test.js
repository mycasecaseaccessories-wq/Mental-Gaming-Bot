const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');

// Final-audit API fixes — static regression checks over the API server
// TypeScript sources (the bot test runner cannot import TS, so these pin
// the security-critical wiring the same way phase6Security.test.js does).

const repoRoot = path.join(__dirname, '..', '..', '..');
const read = (p) => fs.readFileSync(path.join(repoRoot, p), 'utf8');

const promoLib = read('artifacts/api-server/src/lib/promo.ts');
const store = read('artifacts/api-server/src/routes/store.ts');
const admin = read('artifacts/api-server/src/routes/admin.ts');
const topupRewards = read('artifacts/api-server/src/lib/topupRewards.ts');
const gameCodeModel = read('artifacts/bot/src/models/GameCode.js');

test('API promo validation enforces scope and per-user limit (bot parity)', () => {
  assert.match(promoLib, /promoAppliesToProduct/);
  assert.match(promoLib, /scope === "category"/);
  assert.match(promoLib, /scope === "product"/);
  assert.match(promoLib, /perUserLimit \|\| 1/);
  assert.match(promoLib, /userUseCount >= perUserLimit/);
  // Order placement passes the product scope into validation…
  assert.match(store, /validatePromo\(rawPromo, u\._id, totalFinalAmount, \{/);
  assert.match(store, /productId: product\._id,\s+category: product\.category/);
  // …and the atomic consume filter re-enforces scope + per-user count.
  assert.match(store, /scopeType: \{ \$nin: \["category", "product"\] \}/);
  assert.match(store, /\$ifNull: \["\$perUserLimit", 1\]/);
  // The old single-use consume guard must be gone (it broke perUserLimit>1).
  assert.doesNotMatch(store, /"usedBy\.userId": \{ \$ne: u\._id \}/);
});

test('giveaway coupon is quantity-1 only and consumes its stock reservation', () => {
  assert.match(store, /accountgiveawayclaims/);
  assert.match(store, /giveawayClaim && quantity !== 1/);
  assert.match(store, /Giveaway coupon can only be used for quantity 1/);
  assert.match(store, /shopStockReserved: true,\s+shopStockConsumed: false/);
  assert.match(store, /usedGiveawayReservation/);
});

test('Mini App order placement is one transaction and persists reservationUnits', () => {
  assert.match(store, /session\.withTransaction/);
  assert.match(store, /reservationUnits,\s+reservationReleasedAt: null/);
  // No-variant branch keeps the original reservation rule verbatim;
  // variant orders reserve via the shared variant helper.
  assert.match(
    store,
    /const reservationUnits = variant\s+\? core\.variantReservationUnits\(variant, quantity, usedGiveawayReservation\)\s+: product\.stockCount === -1 \|\| usedGiveawayReservation\s+\? 0\s+: quantity;/
  );
  // No best-effort compensation path remains.
  assert.doesNotMatch(store, /runCompensation/);
});

test('admin cancel cannot touch delivered orders and refund failure is retryable', () => {
  assert.match(admin, /order\.status === "Success" && status !== "Success"/);
  assert.match(admin, /A delivered \(Success\) order cannot be changed or refunded/);
  assert.match(admin, /refundPending/);
  assert.match(admin, /isRefundRetry/);
  assert.match(admin, /REFUND-\$\{order\._id\.toString\(\)\}/);
  assert.match(admin, /existingRefund/);
  // reservationUnits authoritative (incl. 0), quantity only as legacy fallback.
  assert.match(admin, /typeof oExt\.reservationUnits === "number"/);
  assert.match(admin, /reservationReleasedAt: null/);
});

test('digital code delivery issues quantity codes, unique index declared', () => {
  assert.match(admin, /for \(let i = 0; i < qty; i\+\+\)/);
  assert.match(admin, /issuedCodes\.join\("\\n"\)/);
  assert.match(admin, /Not enough digital codes available/);
  assert.match(admin, /uniq_gamecode_code/);
  assert.match(gameCodeModel, /unique: true/);
});

test('gateway settings and financial export are OWNER-only', () => {
  assert.match(admin, /function requireOwner/);
  assert.match(admin, /router\.get\("\/admin\/gateways", telegramAuth, adminAuth, requireOwner,/);
  assert.match(admin, /router\.put\("\/admin\/gateways", telegramAuth, adminAuth, requireOwner,/);
  assert.match(admin, /router\.get\("\/admin\/export", telegramAuth, adminAuth, requireOwner,/);
});

test('top-up approve parity: configured bonus rate, happy hour, coupon, referral', () => {
  // Bonus rate read from gameconfigs, not hardcoded in admin.ts.
  assert.doesNotMatch(admin, /COIN_BONUS_RATE/);
  assert.match(topupRewards, /getCollection<\{[^}]*\}>\("gameconfigs"\)/s);
  assert.match(topupRewards, /coinBonusRateSilver/);
  assert.match(admin, /calcCoinBonus\(amountKS, newTier\)/);
  assert.match(admin, /happyHourBonusMC\(amountKS\)/);
  assert.match(admin, /grantTopupCoupon\(adminTid, user\._id, amountKS, sourceTxId\)/);
  assert.match(admin, /processTopupCommission\(user\._id, amountKS, sourceTxId\)/);
  // Referral money semantics: deterministic txIds + claim-first + budget.
  assert.match(topupRewards, /referral:commission:\$\{topupTxId\}/);
  assert.match(topupRewards, /referral:welcome:/);
  assert.match(topupRewards, /reserveReferralBudget/);
  assert.match(topupRewards, /"commissionHistory\.txId": \{ \$ne: topupTxId \}/);
});
