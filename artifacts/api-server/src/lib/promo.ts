import { ObjectId } from "mongodb";
import { getCollection } from "./mongodb";

export interface PromoDoc {
  _id: ObjectId;
  code: string;
  discountType: "Flat" | "Percentage";
  value: number;
  maxUses: number | null;
  currentUses: number;
  expiryDate: Date | null;
  minOrderAmount: number;
  usedBy: Array<{ userId: ObjectId; usedAt: Date }>;
  isActive: boolean;
  restrictedToUserId?: ObjectId | null;
  description?: string;
  // Bot Promo model fields (shared `promos` collection). Legacy docs may
  // lack them; defaults mirror the Mongoose schema (perUserLimit 1,
  // scopeType 'all').
  perUserLimit?: number;
  scopeType?: "all" | "category" | "product";
  scopeCategories?: string[];
  scopeProducts?: ObjectId[];
  source?: string;
}

export interface PromoProductScope {
  productId?: ObjectId | string | null;
  category?: string | null;
}

export function calcPromoDiscount(promo: PromoDoc, amount: number): number {
  if (!Number.isFinite(amount) || amount <= 0) return 0;
  if (!Number.isFinite(promo.value)) return 0;
  const raw =
    promo.discountType === "Flat"
      ? promo.value
      : Math.floor((promo.value / 100) * amount);
  // Discount is always clamped to 0..amount (no negative or over-total).
  return Math.max(0, Math.min(raw, amount));
}

/** Mirrors bot Promo.appliesToProduct exactly (models/Promo.js). */
export function promoAppliesToProduct(
  promo: PromoDoc,
  product: PromoProductScope = {}
): boolean {
  const scope = promo.scopeType || "all";
  if (scope === "all") return true;
  if (scope === "category") {
    if (!product.category) return false;
    return (promo.scopeCategories || []).some(
      (c) => c.toLowerCase() === String(product.category).toLowerCase()
    );
  }
  if (scope === "product") {
    if (!product.productId) return false;
    return (promo.scopeProducts || []).some(
      (p) => p.toString() === product.productId!.toString()
    );
  }
  return true;
}

/** Mirrors bot PromoService.scopeText. */
export function promoScopeText(promo: PromoDoc): string {
  if (!promo.scopeType || promo.scopeType === "all") return "All products";
  if (promo.scopeType === "category") {
    return (promo.scopeCategories || []).join(", ") || "selected categories";
  }
  return "selected products";
}

export interface PromoValidation {
  valid: boolean;
  error?: string;
  promo?: PromoDoc;
  discount?: number;
}

// Mirrors bot PromoService.validatePromo — same rules, same collection.
// `product` enforces scope (product/category) when provided; order
// placement MUST pass it, otherwise a product-scoped code (e.g. a
// giveaway 100%-off coupon) could be spent on any product. The per-user
// limit is a count check (perUserLimit), not a single-use check.
export async function validatePromo(
  code: string,
  userId: ObjectId,
  amount: number,
  product: PromoProductScope | null = null
): Promise<PromoValidation> {
  const promos = await getCollection<PromoDoc>("promos");
  const promo = await promos.findOne({ code: code.toUpperCase().trim() });
  if (!promo) return { valid: false, error: "Invalid promo code." };
  if (!promo.isActive) {
    return { valid: false, error: "This promo code is no longer active." };
  }
  if (promo.restrictedToUserId && promo.restrictedToUserId.toString() !== userId.toString()) {
    return { valid: false, error: "This promo code is not available for your account." };
  }
  if (promo.expiryDate && new Date() > new Date(promo.expiryDate)) {
    return { valid: false, error: "This promo code has expired." };
  }
  if (promo.maxUses !== null && promo.currentUses >= promo.maxUses) {
    return { valid: false, error: "This promo code has reached its usage limit." };
  }
  const perUserLimit = promo.perUserLimit || 1;
  const userUseCount = (promo.usedBy || []).filter(
    (u) => u.userId?.toString() === userId.toString()
  ).length;
  if (userUseCount >= perUserLimit) {
    return {
      valid: false,
      error:
        perUserLimit > 1
          ? `You have already used this code ${perUserLimit} times (the limit).`
          : "You have already used this promo code.",
    };
  }
  if (product && !promoAppliesToProduct(promo, product)) {
    return { valid: false, error: `This code only applies to: ${promoScopeText(promo)}.` };
  }
  if (amount < (promo.minOrderAmount || 0)) {
    return {
      valid: false,
      error: `Minimum order amount for this promo is ${(promo.minOrderAmount || 0).toLocaleString()} KS.`,
    };
  }
  return { valid: true, promo, discount: calcPromoDiscount(promo, amount) };
}
