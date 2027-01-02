const mongoose = require('mongoose');

// Selling-price history (raw `pricehistories` collection). Model added in
// Phase 3 for backup coverage.
const priceHistorySchema = new mongoose.Schema(
  {
    productId: { type: mongoose.Schema.Types.ObjectId, ref: 'Product', required: true, index: true },
    field:     { type: String, required: true },
    oldPrice:  { type: Number, default: null },
    newPrice:  { type: Number, default: null },
    source:    { type: String, default: 'admin_api' },
    actor:     { type: String, default: 'unknown' },
  },
  { timestamps: { createdAt: true, updatedAt: false }, versionKey: false, collection: 'pricehistories' }
);

module.exports = mongoose.model('PriceHistory', priceHistorySchema);
