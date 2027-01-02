const mongoose = require('mongoose');

// Phase 2 pricing rule (raw `pricingrules` collection), one per product.
// Model added in Phase 3 for backup coverage. Rules only preview/apply on
// explicit admin action; they never change finalPrice automatically.
const pricingRuleSchema = new mongoose.Schema(
  {
    productId: { type: mongoose.Schema.Types.ObjectId, ref: 'Product', required: true, unique: true },
    mode:      { type: String, enum: ['FIXED', 'COST_PLUS', 'PERCENTAGE_MARKUP', 'FIXED_MARKUP'], required: true },
    fixedPrice:{ type: String, default: null },
    percent:   { type: String, default: null },
    amount:    { type: String, default: null },
    updatedBy: { type: Number, default: null },
  },
  { timestamps: true, versionKey: false, collection: 'pricingrules' }
);

module.exports = mongoose.model('PricingRule', pricingRuleSchema);
