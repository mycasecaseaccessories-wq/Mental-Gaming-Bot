const mongoose = require('mongoose');

// Phase 2 supplier-product mapping (raw `supplierproducts` collection).
// Model added in Phase 3 for backup coverage. Mappings never overwrite
// product data; supplierCost is an admin-only decimal string.
const supplierProductSchema = new mongoose.Schema(
  {
    productId:  { type: mongoose.Schema.Types.ObjectId, ref: 'Product', required: true, index: true },
    supplierId: { type: mongoose.Schema.Types.ObjectId, ref: 'Supplier', required: true },
    externalProductId: { type: String, required: true, trim: true },
    externalSku:       { type: String, default: '', trim: true },
    supplierProductName: { type: String, required: true, trim: true },
    supplierCost:      { type: String, required: true },
    supplierCurrency:  { type: String, required: true },
    availability: { type: String, enum: ['AVAILABLE', 'UNAVAILABLE', 'UNKNOWN', 'MAINTENANCE'], default: 'UNKNOWN' },
    status:       { type: String, enum: ['ACTIVE', 'INACTIVE'], default: 'ACTIVE' },
    lastSyncedAt: { type: Date, default: null },
    // Phase 7 (additive): variant-level mapping + cost-sync bookkeeping.
    // externalVariantId is the supplier's variant id ('' = product-level);
    // internalVariantId is our embedded product variantId (null = product).
    externalVariantId: { type: String, default: '', trim: true },
    internalVariantId: { type: String, default: null, trim: true },
    previousCost: { type: String, default: null },
    costChange: {
      type: new mongoose.Schema(
        {
          amount:    { type: String, default: null }, // signed decimal string
          percent:   { type: String, default: null }, // signed, 2dp; null if prev 0
          changedAt: { type: Date, default: null },
        },
        { _id: false }
      ),
      default: () => ({}),
    },
    // Capped by the API route (latest 50). Cost only — never selling price.
    costHistory: {
      type: [new mongoose.Schema(
        {
          cost:         { type: String, required: true },
          currency:     { type: String, required: true },
          previousCost: { type: String, default: null },
          source:       { type: String, default: 'MANUAL' }, // MANUAL|COST_SYNC|MOCK_SYNC
          changedBy:    { type: Number, default: null },
          changedAt:    { type: Date, default: Date.now },
        },
        { _id: false }
      )],
      default: [],
    },
    syncStatus: { type: String, enum: ['NEVER_SYNCED', 'OK', 'ERROR', 'STALE', 'UNSUPPORTED', 'MOCK'], default: 'NEVER_SYNCED' },
    metadata:     { type: mongoose.Schema.Types.Mixed, default: {} },
  },
  { timestamps: true, versionKey: false, collection: 'supplierproducts' }
);

supplierProductSchema.index({ supplierId: 1, externalProductId: 1, externalSku: 1 }, { unique: true });
// Variant-aware lookup (non-unique: the legacy unique index above is kept
// as-is to avoid a migration; the API enforces variant duplicates with 409).
supplierProductSchema.index({ supplierId: 1, externalProductId: 1, externalVariantId: 1 });
supplierProductSchema.index({ productId: 1, internalVariantId: 1 });

module.exports = mongoose.model('SupplierProduct', supplierProductSchema);
