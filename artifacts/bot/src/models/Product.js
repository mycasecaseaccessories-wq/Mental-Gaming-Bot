const mongoose = require('mongoose');


// Phase 3: embedded variants. Independent price/stock/status; a variant never
// overwrites the parent product's price or stock. variantId is stable.
const productVariantSchema = new mongoose.Schema(
  {
    variantId: { type: String, required: true, trim: true, maxlength: 64 },
    name:      { type: String, required: true, trim: true, maxlength: 160 },
    sku:       { type: String, default: null, trim: true, maxlength: 64 },
    price:     { type: Number, required: true, min: 0 },
    originalPrice: { type: Number, default: null, min: 0 },
    // Admin-only: never exposed in public product responses.
    costPrice: { type: Number, default: null, min: 0 },
    stockCount: { type: Number, default: -1, comment: '-1 = unlimited' },
    status:    { type: String, enum: ['active', 'out_of_stock', 'coming_soon', 'hidden'], default: 'active' },
    sortOrder: { type: Number, default: 0 },
    supplierMappingId: { type: mongoose.Schema.Types.ObjectId, ref: 'SupplierProduct', default: null },
    imageUrl:  { type: String, default: null },
    attributes: { type: Map, of: String, default: {} },
  },
  { _id: false }
);

const productSchema = new mongoose.Schema(
  {
    name:     { type: String, required: true, trim: true },
    emoji:    { type: String, default: '', trim: true, maxlength: 16 },
    category: { type: String, required: true, trim: true },
    region:   { type: String, required: true, trim: true },

    productType: {
      type:    String,
      enum:    ['DirectTopup', 'DigitalCode'],
      default: 'DirectTopup',
      comment: 'DirectTopup = admin delivers manually | DigitalCode = code pulled from DB',
    },

    // Who supplies the product (independent of productType and deliveryMode).
    // Missing on legacy documents = 'OWN'.
    productSource: { type: String, enum: ['OWN', 'API', 'MANUAL_SUPPLIER'], default: 'OWN' },
    // Customer-facing GAME / DIGITAL class. null = not classified yet.
    productClass:  { type: String, enum: ['GAME', 'DIGITAL', null], default: null },

    baseCurrency: { type: String, enum: ['BRL', 'PHP', 'USD', 'MMK'], required: true },
    baseCost:     { type: Number, required: true, min: 0 },
    quantity:     { type: Number, default: 1 },

    profitMode:    { type: String, enum: ['percentage', 'fixedUnit'], default: 'percentage' },
    profitMargin:  { type: Number, default: 10, min: 0 },
    baseUnit:      { type: Number, default: null },
    baseProfitKS:  { type: Number, default: null },

    suggestedPrice: { type: Number, default: null },
    finalPrice:     { type: Number, required: true, min: 0 },

    stockCount:            { type: Number, default: -1, comment: '-1 = unlimited' },
    stockWarningThreshold: { type: Number, default: 5 },
    warrantyDays:          { type: Number, default: 0, min: 0, comment: '0 = no warranty' },
    warrantyNote:          { type: String, default: '' },
    accountSource:         { type: String, default: '', trim: true, comment: 'e.g. Own mail, ready-made account, redeem link, email invitation' },
    planDuration:          { type: String, default: '', trim: true, comment: 'Customer-facing plan duration, e.g. 1 Month, 1 Year, 3 Years' },
    accountType:           { type: String, default: '', trim: true, comment: 'Customer-facing account type or plan variant' },
    waitingTime:           { type: String, default: '', trim: true, comment: 'Optional customer-facing fulfilment estimate, e.g. Instant, 5 minutes, 1-3 hours' },
    refundPolicy: {
      type: String,
      enum: ['full', 'manual', 'none'],
      default: 'full',
      comment: 'full = auto full wallet refund, manual = admin review, none = no refund',
    },
    refundPolicyNote:      { type: String, default: '' },
    // null = unlimited qty per order (UI shows up to 10); 1 = no qty selector; N = max N per order
    maxQuantity:           { type: Number, default: null },

    pricingMode: { type: String, enum: ['Auto', 'Manual'], default: 'Auto' },
    isApiEnabled: { type: Boolean, default: false },
    isActive:     { type: Boolean, default: true },

    // ── Availability Status ───────────────────────────────────────────────────
    // 'active'       → orderable
    // 'out_of_stock' → visible, cannot order
    // 'coming_soon'  → visible, disabled, shows "Coming Soon" badge
    // 'hidden'       → not shown in mini app or shop listings
    status: {
      type:    String,
      enum:    ['active', 'out_of_stock', 'coming_soon', 'hidden'],
      default: 'active',
    },
    imageUrl:     { type: String, default: null },
    description:  { type: String, default: '' },

    // ── Flash Sale ───────────────────────────────────────────────────────────
    flashSalePrice:    { type: Number,  default: null },
    flashSaleStart:    { type: Date,    default: null },
    flashSaleEnd:      { type: Date,    default: null },
    flashSaleNotified: { type: Boolean, default: false },

    // ── Bundle ───────────────────────────────────────────────────────────────
    bundleGroup: {
      type:    String,
      default: null,
      comment: 'Products sharing same bundleGroup get 5% off when 2+ are bought',
    },

    // ── Catalog ───────────────────────────────────────────────────────────────
    catalogId: {
      type: mongoose.Schema.Types.ObjectId,
      ref: 'Catalog',
      default: null,
      index: true,
    },
    sortOrder: { type: Number, default: 0 },


    // ── Phase 3 admin product management (all additive/optional) ───────────
    sku:           { type: String, default: null, trim: true, maxlength: 64 },
    tags:          { type: [String], default: [] },
    galleryImages: { type: [String], default: [] },
    brand:         { type: String, default: '', trim: true, maxlength: 80 },
    supplierId:    { type: mongoose.Schema.Types.ObjectId, ref: 'Supplier', default: null, index: true },
    supplierMappingId: { type: mongoose.Schema.Types.ObjectId, ref: 'SupplierProduct', default: null },
    isFeatured:    { type: Boolean, default: false },
    isPopular:     { type: Boolean, default: false },
    isBestSeller:  { type: Boolean, default: false },
    isNewArrival:  { type: Boolean, default: false },
    isSpecialOffer:{ type: Boolean, default: false },
    originalPrice: { type: Number, default: null, min: 0 },
    // Admin-only cost. Never in publicProduct / customer responses.
    costPrice:     { type: Number, default: null, min: 0 },
    // Availability separation: internal stockCount vs supplier-side stock.
    // availabilitySource records which side admins manage from; checkout
    // behaviour is unchanged in this phase.
    supplierStockCount: { type: Number, default: null, comment: '-1 = unlimited, null = unknown' },
    availabilitySource: { type: String, enum: ['AUTO', 'INTERNAL', 'SUPPLIER'], default: 'AUTO' },
    variants:      { type: [productVariantSchema], default: [] },

    // ── Checkout field overrides (null = use catalog defaults) ────────────────
    checkoutFieldsOverride: {
      type: [{
        key:         { type: String, required: true },
        label:       { type: String, required: true },
        fieldType:   { type: String, enum: ['text', 'number', 'email', 'textarea'], default: 'text' },
        required:    { type: Boolean, default: true },
        placeholder: { type: String, default: '' },
        helpText:    { type: String, default: '' },
        sortOrder:   { type: Number, default: 0 },
      }],
      default: null,
      comment: 'null = inherit from catalog; [] = no fields required; array = override',
    },

    // Stash of a custom checkout override while the product is temporarily set to
    // "no fields" ([]), so toggling back restores the custom fields instead of losing them.
    previousCheckoutFieldsOverride: {
      type: mongoose.Schema.Types.Mixed,
      default: null,
    },

    // ── External API / Auto-Delivery ─────────────────────────────────────────
    // deliveryMode: 'Manual' = staff fulfils manually  |  'Auto' = sent via provider API
    deliveryMode: {
      type:    String,
      enum:    ['Manual', 'Auto'],
      default: 'Manual',
      index:   true,
    },
    apiProvider: {
      type:    String,
      default: null,
      comment: 'Provider slug: smileone | unipin | codashop',
    },
    apiProductSku: {
      type:    String,
      default: null,
      comment: "Provider's internal product ID / SKU",
    },
  },
  { timestamps: true, versionKey: false }
);

productSchema.index({ category: 1, isActive: 1 });
productSchema.index({ region: 1 });
productSchema.index({ baseCurrency: 1, pricingMode: 1 });
productSchema.index({ flashSaleEnd: 1 });
productSchema.index({ isActive: 1, status: 1, category: 1, name: 1 });
productSchema.index({ isActive: 1, status: 1, finalPrice: 1 });
// Partial: legacy products with missing/null sku must not collide.
productSchema.index({ sku: 1 }, { unique: true, partialFilterExpression: { sku: { $type: 'string' } } });

productSchema.methods.isInStock = function () {
  return this.stockCount === -1 || this.stockCount > 0;
};

productSchema.methods.isLowStock = function () {
  return this.stockCount !== -1 && this.stockCount > 0 && this.stockCount <= this.stockWarningThreshold;
};

productSchema.methods.getEffectivePrice = function () {
  const now = new Date();
  if (
    this.flashSalePrice &&
    this.flashSaleStart &&
    this.flashSaleEnd &&
    now >= this.flashSaleStart &&
    now <= this.flashSaleEnd
  ) {
    const msLeft = this.flashSaleEnd - now;
    return { price: this.flashSalePrice, isFlashSale: true, msLeft };
  }
  return { price: this.finalPrice, isFlashSale: false, msLeft: 0 };
};

module.exports = mongoose.model('Product', productSchema);
