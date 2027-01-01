/**
 * Outline VPN pure-logic tests: pricing/discount, trial eligibility,
 * expiry/usage status, notification windows, secret crypto round-trip.
 * No DB, no network (Outline API is exercised via VpnService pure helpers).
 */
const test = require('node:test');
const assert = require('node:assert/strict');

const Vpn = require('../src/services/VpnService');
const { encryptSecret, decryptSecret } = require('../src/utils/secretCrypto');

test('priceForMonths applies multi-month discounts', () => {
  const cfg = { discount3MonthsPct: 5, discount6MonthsPct: 10, discount12MonthsPct: 15 };
  assert.equal(Vpn.priceForMonths(4000, 1, cfg), 4000);
  assert.equal(Vpn.priceForMonths(4000, 3, cfg), 11400);
  assert.equal(Vpn.priceForMonths(4000, 6, cfg), 21600);
  assert.equal(Vpn.priceForMonths(4000, 12, cfg), 40800);
  assert.equal(Vpn.priceForMonths(6000, 12, {}), 61200); // defaults 15%
});

test('default plans match reference pricing', () => {
  const byName = Object.fromEntries(Vpn.DEFAULT_PLANS.map((p) => [p.name, p]));
  assert.equal(byName['100GB'].priceKs, 4000);
  assert.equal(byName['200GB'].priceKs, 7000);
  assert.equal(byName['500GB'].priceKs, 17000);
  assert.equal(byName['Unlimited (1 device)'].priceKs, 6000);
  assert.equal(byName['Unlimited (2 device)'].priceKs, 10000);
  assert.equal(byName['Unlimited (1 device)'].dataLimitGb, null);
});

test('trial is once per user and respects enabled flag', () => {
  assert.deepEqual(Vpn.trialEligibility({}, { enabled: true }), { ok: true, reason: '' });
  assert.equal(Vpn.trialEligibility({ vpnTrialClaimedAt: new Date() }, { enabled: true }).ok, false);
  assert.equal(Vpn.trialEligibility({}, { enabled: false }).reason, 'disabled');
});

test('keyStatusFor handles expiry and data exhaustion', () => {
  const now = new Date('2027-01-10T00:00:00Z');
  assert.equal(Vpn.keyStatusFor({ expiresAt: new Date('2027-01-09') }, now), 'expired');
  assert.equal(Vpn.keyStatusFor({ expiresAt: new Date('2027-02-01'), dataLimitGb: 5, usedBytes: 5 * Vpn.GB }, now), 'data_exhausted');
  assert.equal(Vpn.keyStatusFor({ expiresAt: new Date('2027-02-01'), dataLimitGb: 5, usedBytes: 1 * Vpn.GB }, now), 'active');
  assert.equal(Vpn.keyStatusFor({ status: 'revoked' }, now), 'revoked');
});

test('dueNotifications fires once per window', () => {
  const now = new Date('2027-01-10T00:00:00Z');
  const key = {
    expiresAt: new Date('2027-01-12T00:00:00Z'), // 2 days left
    dataLimitGb: 100, usedBytes: 85 * Vpn.GB,
  };
  assert.deepEqual(Vpn.dueNotifications(key, now).sort(), ['data80', 'expiry3d']);
  assert.deepEqual(
    Vpn.dueNotifications({ ...key, notifiedExpiry3d: true, notifiedData80: true }, now), []);
  const lastDay = { ...key, expiresAt: new Date('2027-01-10T12:00:00Z'), usedBytes: 0 };
  assert.ok(Vpn.dueNotifications(lastDay, now).includes('expiry1d'));
});

test('usageBar renders proportion', () => {
  assert.equal(Vpn.usageBar(0, 100), '░░░░░░░░░░');
  assert.equal(Vpn.usageBar(50 * Vpn.GB, 100), '▓▓▓▓▓░░░░░');
  assert.equal(Vpn.usageBar(999 * Vpn.GB, null), '▓▓▓▓▓▓▓▓▓▓');
});

test('secret crypto round-trips and passes plaintext through', () => {
  process.env.OUTLINE_ENCRYPTION_KEY = process.env.OUTLINE_ENCRYPTION_KEY || 'test-only-secret';
  const url = 'https://1.2.3.4:12345/secretpath';
  const enc = encryptSecret(url);
  assert.ok(enc.startsWith('enc:v1:'));
  assert.equal(decryptSecret(enc), url);
  assert.equal(decryptSecret(url), url);
  assert.equal(encryptSecret(enc), enc); // idempotent
});
