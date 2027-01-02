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
    lastError:    { type: String, default: null },
  },
  { timestamps: true, versionKey: false, collection: 'suppliers' }
);

module.exports = mongoose.model('Supplier', supplierSchema);
