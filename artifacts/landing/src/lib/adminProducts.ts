// Phase 3 Admin Product Management — typed client for the MANAGER+ admin API.
// Base paths (mounted in api-server behind telegramAuth + adminAuth + MANAGER):
//   /admin/product-management/*  (dashboard, products, categories, variants,
//                                 pricing, stock, ordering, csv, activity)
//   /admin/supply/*              (Phase 2 suppliers + supplier-mappings)
// Cost fields are permission-gated server-side: they are only rendered when
// the API actually returns them. Secrets are never returned or sent; a
// supplier credential is referenced by env-var name (credentialRef) only.
import { api, ApiError } from "@/lib/api";

export const PM = "/admin/product-management";
export const SUPPLY = "/admin/supply";

export const PRODUCT_SOURCES = ["OWN", "API", "MANUAL_SUPPLIER"] as const;
export const PRODUCT_CLASSES = ["GAME", "DIGITAL"] as const;
export const PRODUCT_TYPES = ["DirectTopup", "DigitalCode"] as const;
export const DELIVERY_MODES = ["Manual", "Auto"] as const;
export const PRODUCT_STATUSES = ["active", "out_of_stock", "coming_soon", "hidden"] as const;
export const AVAILABILITY_SOURCES = ["AUTO", "INTERNAL", "SUPPLIER"] as const;
export const MERCHANDISING_FLAGS = [
  "isFeatured", "isPopular", "isBestSeller", "isNewArrival", "isSpecialOffer",
] as const;
export const SUPPLIER_TYPES = ["API", "MANUAL"] as const;
export const SUPPLIER_STATUSES = ["ACTIVE", "INACTIVE", "MAINTENANCE", "DISABLED"] as const;
export const CURRENCIES = ["MMK", "USD", "BRL", "PHP"] as const;
export const CAPABILITIES = ["TOPUP", "DIGITAL_CODE", "BALANCE", "PRICE_SYNC", "STOCK_SYNC", "VERIFY_PLAYER"] as const;
export const AUTH_TYPES = ["NONE", "API_KEY", "BEARER", "HMAC", "BASIC"] as const;
export const AVAILABILITY = ["AVAILABLE", "UNAVAILABLE", "UNKNOWN", "MAINTENANCE"] as const;
export const MAPPING_STATUSES = ["ACTIVE", "INACTIVE"] as const;
export const PRICING_MODES = ["FIXED", "COST_PLUS", "PERCENTAGE_MARKUP", "FIXED_MARKUP"] as const;
export const SORTS = [
  ["sortOrder", "Sort order"], ["name", "Name A–Z"], ["-name", "Name Z–A"],
  ["price", "Price low–high"], ["-price", "Price high–low"],
  ["-createdAt", "Newest"], ["createdAt", "Oldest"],
  ["stock", "Stock low–high"], ["-stock", "Stock high–low"],
] as const;

export type ProductSource = (typeof PRODUCT_SOURCES)[number];
export type ProductClass = (typeof PRODUCT_CLASSES)[number];
export type MerchandisingFlag = (typeof MERCHANDISING_FLAGS)[number];

export const FLAG_LABELS: Record<MerchandisingFlag, string> = {
  isFeatured: "Featured", isPopular: "Popular", isBestSeller: "Best seller",
  isNewArrival: "New arrival", isSpecialOffer: "Special offer",
};

export interface Variant {
  variantId: string; name: string; sku: string | null; price: number;
  originalPrice: number | null; costPrice?: number | null;
  stockCount: number; status: string; sortOrder: number;
  supplierMappingId: string | null; imageUrl: string | null;
  attributes: Record<string, string>;
}

export interface AdminProduct {
  id: string; name: string; sku: string | null; brand: string;
  tags: string[]; galleryImages: string[];
  category: string; catalogId: string | null; region: string; emoji: string;
  description: string; imageUrl: string | null;
  productSource: ProductSource; productClass: ProductClass | null;
  productType: string; deliveryMode: string;
  supplierId: string | null; supplierMappingId: string | null;
  finalPrice: number; originalPrice: number | null; flashSalePrice: number | null;
  costPrice?: number | null; baseCost?: number | null; baseCurrency?: string | null;
  stockCount: number; supplierStockCount: number | null;
  availabilitySource: string; stockWarningThreshold: number;
  status: string; isActive: boolean; sortOrder: number;
  accountSource: string; planDuration: string; accountType: string;
  waitingTime: string; warrantyDays: number; warrantyNote: string;
  maxQuantity: number | null; variants: Variant[];
  isFeatured: boolean; isPopular: boolean; isBestSeller: boolean;
  isNewArrival: boolean; isSpecialOffer: boolean;
  createdAt: string | null; updatedAt: string | null;
  mappings?: Mapping[];
}

export interface Category {
  id: string; name: string; description: string; emoji: string; icon: string;
  imageUrl: string | null; parentCategoryId: string | null;
  productClass: ProductClass | null; sortOrder: number; isActive: boolean;
  productCount: number | null;
}

export interface SupplierBalance {
  amount: string | null; currency: string | null; updatedAt: string | null;
  status: string; stale: boolean; effectiveStatus: string; mock: boolean;
}

export interface Supplier {
  supplierId: string; code: string; name: string; supplierType: string;
  status: string; supportedCurrencies: string[]; supportedCapabilities: string[];
  apiBaseUrl: string | null; authType: string;
  connectionStatus: string | null; lastSuccessfulConnectionAt: string | null;
  lastError: string | null; hasCredentialRef: boolean;
  mappedCount?: number; activeMappingCount?: number;
  // Phase 7 framework (mock adapter only; no real supplier connection yet).
  isMock?: boolean; adapter?: string; credentialRefMasked?: string | null;
  apiVersion?: string | null; accountIdentifier?: string | null;
  timeoutMs?: number;
  retry?: { maxAttempts: number; baseDelayMs: number; maxDelayMs: number };
  balance?: SupplierBalance;
  lastConnectionAttemptAt?: string | null;
}

export interface TestConnectionResult {
  ok: boolean; mock: boolean; status: string; message: string;
  errorCode?: string; source?: string; capabilities: string[];
  lastSuccessfulConnectionAt: string | null; checkedAt: string;
}

export interface BalanceResult {
  ok?: boolean; mock: boolean; status?: string; adapterStatus?: string;
  message?: string; source?: string; balance: SupplierBalance;
}

export interface SyncPreviewItem {
  externalProductId: string; externalSku: string; externalVariantId: string;
  name: string; cost: string | null; currency: string | null;
  availability: string; action: string; mappingId: string | null; changes: string[];
}

export interface SyncPreview {
  ok: boolean; mock: boolean; status: string; message: string; source?: string;
  summary: { total: number; new: number; unchanged: number; changed: number; duplicate: number; invalid: number };
  items: SyncPreviewItem[]; errors: { index: number; error: string }[];
}

export interface SyncResult {
  ok: boolean; mock: boolean; status: string; message: string; source?: string;
  results: Record<string, unknown>[]; errors: { index: number; error: string }[];
}

export interface SupplierApiLog {
  id: string; supplierId: string; supplierCode: string | null;
  type: string; status: string; isMock: boolean;
  httpStatus: number | null; durationMs: number | null;
  errorCode: string | null; errorMessage: string | null;
  requestSummary: Record<string, unknown>; responseSummary: Record<string, unknown>;
  actorId: number | null; createdAt: string | null;
}

export interface OrderPrepDraft {
  status: string; submitted: boolean; mock: boolean;
  supplierId: string; supplierCode: string; adapter: string;
  mappingId: string; productId: string;
  externalProductId: string; externalSku: string;
  externalVariantId: string; internalVariantId: string | null;
  quantity: number; unitCost: string; currency: string; estimatedCost: string;
  accountIdentifier: string | null; preparedAt: string; warnings: string[];
}

export interface Mapping {
  id: string; productId: string; supplierId: string;
  externalProductId: string; externalSku: string; supplierProductName: string;
  supplierCost: string; supplierCurrency: string; availability: string;
  status: string; lastSyncedAt: string | null;
  metadata: Record<string, unknown> | null;
  // Phase 7 variant mapping + cost-sync bookkeeping.
  externalVariantId?: string; internalVariantId?: string | null;
  previousCost?: string | null;
  costChange?: { amount: string | null; percent: string | null; changedAt: string | null };
  syncStatus?: string;
  costHistory?: { cost: string; currency: string; previousCost: string | null; source: string; changedAt: string }[];
}

export interface Dashboard {
  products: {
    total: number;
    byClass: { GAME: number; DIGITAL: number; unclassified: number };
    bySource: { OWN: number; API: number; MANUAL_SUPPLIER: number };
    byStatus: { active: number; hidden: number; out_of_stock: number; coming_soon: number };
    stock: { out: number; low: number; unlimited: number };
    withVariants: number; missingSku: number; missingImage: number;
    flags: Record<string, number>;
  };
  categories: { total: number; active: number };
  suppliers: { total: number; active: number };
  mappings: { active: number };
}

export interface PricingRule {
  mode: string; fixedPrice: string | null; percent: string | null;
  amount: string | null; updatedAt?: string | null;
}

export interface PriceHistoryItem {
  id: string; field: string; oldPrice: number | null; newPrice: number | null;
  source: string | null; actor: string | null; createdAt: string | null;
}

export interface ActivityItem {
  id: string; adminId: unknown; action: string; targetId: string | null;
  targetType: string | null; details: Record<string, unknown>;
  timestamp: string | null;
}

export interface Paged<T> { items: T[]; total: number; page: number; pages: number; limit?: number }

export function qs(params: Record<string, string | number | boolean | undefined | null>): string {
  const sp = new URLSearchParams();
  for (const [k, v] of Object.entries(params)) {
    if (v === undefined || v === null || v === "") continue;
    sp.set(k, String(v));
  }
  const s = sp.toString();
  return s ? `?${s}` : "";
}

/** Defensive: accept {items:[...]} or a bare array from any list endpoint. */
export function asPaged<T>(data: unknown): Paged<T> {
  if (Array.isArray(data)) return { items: data as T[], total: data.length, page: 1, pages: 1 };
  const d = (data ?? {}) as Partial<Paged<T>>;
  const items = Array.isArray(d.items) ? d.items : [];
  return {
    items, total: typeof d.total === "number" ? d.total : items.length,
    page: typeof d.page === "number" ? d.page : 1,
    pages: typeof d.pages === "number" ? d.pages : 1, limit: d.limit,
  };
}

export function errMsg(err: unknown): string {
  if (err instanceof ApiError) {
    if (err.status === 404) return "Not available yet (404) — the backend endpoint may not be deployed.";
    if (err.status === 403) return "Forbidden — manager role required.";
    return err.message;
  }
  return err instanceof Error ? err.message : "Something went wrong";
}

/** True only when the API returned a cost value (server permission gate). */
export const hasCost = (v: number | null | undefined): v is number =>
  typeof v === "number" && Number.isFinite(v);

export const pmApi = {
  dashboard: () => api.get<Dashboard>(`${PM}/dashboard`),
  products: (params: Record<string, string | number | undefined>) =>
    api.get<unknown>(`${PM}/products${qs(params)}`).then((d) => asPaged<AdminProduct>(d)),
  product: (id: string) => api.get<AdminProduct>(`${PM}/products/${id}`),
  createProduct: (body: Record<string, unknown>) =>
    api.post<{ ok: boolean; id: string; supplierMappingId?: string }>(`${PM}/products`, body),
  patchProduct: (id: string, body: Record<string, unknown>) =>
    api.patch<AdminProduct>(`${PM}/products/${id}`, body),
  stock: (id: string, body: Record<string, unknown>) =>
    api.post<{ ok: boolean; warnings: string[] }>(`${PM}/products/${id}/stock`, body),
  pricingRule: (id: string) =>
    api.get<{ rule: PricingRule | null }>(`${PM}/products/${id}/pricing-rule`),
  savePricingRule: (id: string, body: Record<string, unknown>) =>
    api.put<{ rule: PricingRule }>(`${PM}/products/${id}/pricing-rule`, body),
  applyPrice: (id: string, mappingId?: string) =>
    api.post<{ ok: boolean; price: number; previousPrice: number }>(
      `${PM}/products/${id}/apply-price`, { confirm: true, ...(mappingId ? { mappingId } : {}) }),
  priceHistory: (id: string) =>
    api.get<unknown>(`${PM}/products/${id}/price-history`).then((d) => asPaged<PriceHistoryItem>(d)),
  variants: (id: string) =>
    api.get<unknown>(`${PM}/products/${id}/variants`).then((d) => asPaged<Variant>(d)),
  createVariant: (id: string, body: Record<string, unknown>) =>
    api.post<unknown>(`${PM}/products/${id}/variants`, body).then((d) => asPaged<Variant>(d)),
  patchVariant: (id: string, variantId: string, body: Record<string, unknown>) =>
    api.patch<unknown>(`${PM}/products/${id}/variants/${encodeURIComponent(variantId)}`, body)
      .then((d) => asPaged<Variant>(d)),
  deleteVariant: (id: string, variantId: string) =>
    api.del<unknown>(`${PM}/products/${id}/variants/${encodeURIComponent(variantId)}`)
      .then((d) => asPaged<Variant>(d)),
  categories: () => api.get<unknown>(`${PM}/categories`).then((d) => asPaged<Category>(d)),
  createCategory: (body: Record<string, unknown>) =>
    api.post<{ ok: boolean; id: string }>(`${PM}/categories`, body),
  patchCategory: (id: string, body: Record<string, unknown>) =>
    api.patch<Category>(`${PM}/categories/${id}`, body),
  categoryVisibility: (id: string, hide: boolean) =>
    api.post<{ ok: boolean; isActive: boolean }>(`${PM}/categories/${id}/${hide ? "hide" : "activate"}`, {}),
  deleteCategory: (id: string) => api.del<{ ok: boolean }>(`${PM}/categories/${id}`),
  moveProducts: (id: string, productIds: string[]) =>
    api.post<{ ok: boolean; moved: number; requested: number }>(
      `${PM}/categories/${id}/move-products`, { productIds }),
  orderingBulk: (items: Record<string, unknown>[]) =>
    api.post<{ ok: boolean; updated: number; missing: string[] }>(`${PM}/ordering/bulk`, { items }),
  exportCsv: (kind: "products" | "categories" | "variants") =>
    api.download(`${PM}/export/${kind}.csv`, `${kind}.csv`),
  importPreview: (csv: string, mode: string) =>
    api.post<ImportPreview>(`${PM}/import/products/preview`, { csv, mode }),
  importApply: (csv: string, mode: string) =>
    api.post<ImportApply>(`${PM}/import/products/apply`, { csv, mode, confirm: true }),
  activity: (params: Record<string, string | number | undefined>) =>
    api.get<unknown>(`${PM}/activity${qs(params)}`).then((d) => asPaged<ActivityItem>(d)),
};

export interface ImportPreview {
  mode: string;
  summary: { total: number; create: number; update: number; error: number };
  errors: { rowNumber: number; error: string }[];
  creates: { rowNumber: number; name: string; sku: string | null }[];
  updates: { rowNumber: number; id: string; fields: string[] }[];
}
export interface ImportApply {
  ok: boolean;
  applied: { rowNumber: number; action: string; id: string }[];
  failed: { rowNumber: number; error: string }[];
}

export const supplyApi = {
  suppliers: () => api.get<unknown>(`${SUPPLY}/suppliers`).then((d) => asPaged<Supplier>(d)),
  createSupplier: (body: Record<string, unknown>) => api.post<Supplier>(`${SUPPLY}/suppliers`, body),
  patchSupplier: (id: string, body: Record<string, unknown>) =>
    api.patch<Supplier>(`${SUPPLY}/suppliers/${id}`, body),
  supplierStatus: (id: string, activate: boolean) =>
    api.post<Supplier>(`${SUPPLY}/suppliers/${id}/${activate ? "activate" : "disable"}`, {}),
  mappings: (params: Record<string, string | number | undefined>) =>
    api.get<unknown>(`${SUPPLY}/supplier-mappings${qs(params)}`).then((d) => asPaged<Mapping>(d)),
  productMappings: (productId: string) =>
    api.get<unknown>(`${SUPPLY}/products/${productId}/mappings`).then((d) => asPaged<Mapping>(d)),
  createMapping: (body: Record<string, unknown>) =>
    api.post<Mapping>(`${SUPPLY}/supplier-mappings`, body),
  patchMapping: (id: string, body: Record<string, unknown>) =>
    api.patch<Mapping>(`${SUPPLY}/supplier-mappings/${id}`, body),
  disableMapping: (id: string) => api.post<Mapping>(`${SUPPLY}/supplier-mappings/${id}/disable`, {}),
  checkDuplicate: (supplierId: string, externalProductId: string, externalSku: string, externalVariantId?: string) =>
    api.get<{ duplicate: boolean; duplicateReason?: string | null; mapping: Mapping | null }>(
      `${SUPPLY}/supplier-mappings/check-duplicate${qs({ supplierId, externalProductId, externalSku, externalVariantId })}`),
  // Phase 7 framework endpoints. Only a MOCK supplier can succeed; others
  // return explicit NOT_CONFIGURED / UNSUPPORTED (never a fake success).
  testConnection: (id: string) =>
    api.post<TestConnectionResult>(`${SUPPLY}/suppliers/${id}/test-connection`, {}),
  balance: (id: string) => api.get<BalanceResult>(`${SUPPLY}/suppliers/${id}/balance`),
  refreshBalance: (id: string) =>
    api.post<BalanceResult>(`${SUPPLY}/suppliers/${id}/balance/refresh`, {}),
  syncPreview: (id: string, externalProducts?: Record<string, unknown>[]) =>
    api.post<SyncPreview>(`${SUPPLY}/suppliers/${id}/sync/preview`,
      externalProducts ? { externalProducts } : {}),
  syncCosts: (id: string, items?: Record<string, unknown>[]) =>
    api.post<SyncResult>(`${SUPPLY}/suppliers/${id}/sync/costs`, items ? { items } : {}),
  syncAvailability: (id: string, items?: Record<string, unknown>[]) =>
    api.post<SyncResult>(`${SUPPLY}/suppliers/${id}/sync/availability`, items ? { items } : {}),
  apiLogs: (params: Record<string, string | number | undefined>) =>
    api.get<unknown>(`${SUPPLY}/supplier-api-logs${qs(params)}`).then((d) => asPaged<SupplierApiLog>(d)),
  orderPrep: (id: string, body: Record<string, unknown>) =>
    api.post<{ draft: OrderPrepDraft }>(`${SUPPLY}/suppliers/${id}/order-prep`, body),
  mappingHistory: (id: string) =>
    api.get<{ mappingId: string; costHistory: NonNullable<Mapping["costHistory"]>;
      activity: { id: string; action: string; timestamp: string | null }[] }>(
      `${SUPPLY}/supplier-mappings/${id}/history`),
  pricePreview: (productId: string, mappingId?: string) =>
    api.get<{ price: number }>(`${SUPPLY}/products/${productId}/price-preview${qs({ mappingId })}`),
  availability: (productId: string) =>
    api.get<{ productSource: string; state: string; internalStock: number | null; supplierAvailability: string | null }>(
      `${SUPPLY}/products/${productId}/availability`),
};
