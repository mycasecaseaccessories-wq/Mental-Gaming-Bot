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
    availability: { type: String, enum: ['AVAILABLE', 'UNAVAILABLE', 'UNKNOWN'], default: 'UNKNOWN' },
    status:       { type: String, enum: ['ACTIVE', 'INACTIVE'], default: 'ACTIVE' },
    lastSyncedAt: { type: Date, default: null },
    metadata:     { type: mongoose.Schema.Types.Mixed, default: {} },
  },
  { timestamps: true, versionKey: false, collection: 'supplierproducts' }
);

supplierProductSchema.index({ supplierId: 1, externalProductId: 1, externalSku: 1 }, { unique: true });

module.exports = mongoose.model('SupplierProduct', supplierProductSchema);
