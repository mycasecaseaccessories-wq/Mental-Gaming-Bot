const mongoose = require('mongoose');

// Phase 7 supplier API log (raw `supplierapilogs` collection, written by the
// API server; model here so bot backup covers it — see BackupService list).
// SANITIZED ONLY: never store secrets, credential values, auth headers or raw
// supplier payloads here. requestSummary/responseSummary are small allow-listed
// summaries (counts, ids, statuses) with secret-shaped keys redacted by the
// API route before insert. Mock-adapter calls are flagged isMock: true and
// status MOCK_SUCCESS so they can never be mistaken for a real connection.
const supplierApiLogSchema = new mongoose.Schema(
  {
    supplierId:   { type: mongoose.Schema.Types.ObjectId, ref: 'Supplier', required: true, index: true },
    supplierCode: { type: String, default: null, trim: true },
    type: {
      type: String,
      enum: ['TEST_CONNECTION', 'BALANCE', 'PRODUCT_SYNC_PREVIEW', 'COST_SYNC', 'AVAILABILITY_SYNC', 'ORDER_PREP', 'MAPPING'],
      required: true,
    },
    status: {
      type: String,
      enum: ['SUCCESS', 'MOCK_SUCCESS', 'ERROR', 'NOT_CONFIGURED', 'UNSUPPORTED', 'RATE_LIMITED', 'TIMEOUT'],
      required: true,
    },
    isMock:       { type: Boolean, default: false },
    httpStatus:   { type: Number, default: null },
    durationMs:   { type: Number, default: null },
    attempt:      { type: Number, default: 1 },
    errorCode:    { type: String, default: null },
    errorMessage: { type: String, default: null }, // sanitized, truncated
    requestSummary:  { type: mongoose.Schema.Types.Mixed, default: {} },
    responseSummary: { type: mongoose.Schema.Types.Mixed, default: {} },
    actorId:      { type: Number, default: null }, // admin telegram id
  },
  { timestamps: true, versionKey: false, collection: 'supplierapilogs' }
);

supplierApiLogSchema.index({ supplierId: 1, createdAt: -1 });
supplierApiLogSchema.index({ type: 1, createdAt: -1 });
supplierApiLogSchema.index({ status: 1, createdAt: -1 });

module.exports = mongoose.model('SupplierApiLog', supplierApiLogSchema);
