const mongoose = require('mongoose');

// Phase 2 supplier registry (raw `suppliers` collection). Model added in
// Phase 3 so the bot backup covers it. Secrets are never stored here:
// credentialRef only names an environment variable.
const supplierSchema = new mongoose.Schema(
  {
    code:         { type: String, required: true, trim: true, lowercase: true, unique: true },
    name:         { type: String, required: true, trim: true },
    supplierType: { type: String, enum: ['API', 'MANUAL'], required: true },
    status:       { type: String, enum: ['ACTIVE', 'INACTIVE', 'MAINTENANCE', 'DISABLED'], default: 'INACTIVE' },
    supportedCurrencies:   { type: [String], default: ['MMK'] },
    supportedCapabilities: { type: [String], default: [] },
    apiBaseUrl:   { type: String, default: null },
    authType:     { type: String, enum: ['NONE', 'API_KEY', 'BEARER', 'HMAC', 'BASIC'], default: 'NONE' },
    credentialRef:{ type: String, default: null },
    connectionStatus: { type: String, default: 'NOT_TESTED' },
    lastSuccessfulConnectionAt: { type: Date, default: null },
    lastConnectionAttemptAt: { type: Date, default: null },
    lastError:    { type: String, default: null },
    // Phase 7 supplier API integration framework (additive, no migration).
    // isMock suppliers use the clearly-labelled mock adapter only; no real
    // supplier call is ever made for them. accountIdentifier is a non-secret
    // account id/label — secrets still live only in the credentialRef env var.
    isMock:       { type: Boolean, default: false },
    apiVersion:   { type: String, default: null, trim: true },
    accountIdentifier: { type: String, default: null, trim: true },
    timeoutMs:    { type: Number, default: 10000, min: 1000, max: 60000 },
    retry: {
      type: new mongoose.Schema(
        {
          maxAttempts: { type: Number, default: 2, min: 0, max: 5 },
          baseDelayMs: { type: Number, default: 500, min: 0, max: 10000 },
          maxDelayMs:  { type: Number, default: 5000, min: 0, max: 30000 },
        },
        { _id: false }
      ),
      default: () => ({}),
    },
    // Last known balance (decimal string). status: UNKNOWN (never fetched),
    // OK, STALE (old value kept), UNSUPPORTED (no adapter/capability),
    // MOCK (mock-adapter value, not real money).
    balance: {
      type: new mongoose.Schema(
        {
          amount:    { type: String, default: null },
          currency:  { type: String, default: null },
          updatedAt: { type: Date, default: null },
          status:    { type: String, enum: ['UNKNOWN', 'OK', 'STALE', 'UNSUPPORTED', 'MOCK'], default: 'UNKNOWN' },
        },
        { _id: false }
      ),
      default: () => ({}),
    },
  },
  { timestamps: true, versionKey: false, collection: 'suppliers' }
);

module.exports = mongoose.model('Supplier', supplierSchema);
