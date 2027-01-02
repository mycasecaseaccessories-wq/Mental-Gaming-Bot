import { initDataString } from "./telegram";

const API_ORIGIN = (import.meta.env.VITE_API_URL ?? "").replace(/\/+$/, "");
const API_BASE = `${API_ORIGIN}/api/store`;

function websiteLoginData(): string {
  if (typeof window === "undefined") return "";
  return window.localStorage.getItem("telegram-login-data") || "";
}

export class ApiError extends Error {
  status: number;
  data: unknown;
  constructor(message: string, status: number, data?: unknown) {
    super(message);
    this.status = status;
    this.data = data;
  }
}

async function request<T>(
  path: string,
  init: RequestInit = {}
): Promise<T> {
  const headers = new Headers(init.headers);
  headers.set("Accept", "application/json");
  if (init.body && !headers.has("Content-Type")) {
    headers.set("Content-Type", "application/json");
  }
  const initData = initDataString();
  if (initData) headers.set("X-Telegram-Init-Data", initData);
  const loginData = websiteLoginData();
  if (!initData && loginData) headers.set("X-Telegram-Login", loginData);

  // Dev-mode fallback when running in plain browser preview outside Telegram.
  if (!initData && import.meta.env.DEV) {
    const devId = localStorage.getItem("dev-telegram-id");
    const devName = localStorage.getItem("dev-telegram-name");
    if (devId) {
      headers.set("X-Dev-Telegram-Id", devId);
      if (devName) headers.set("X-Dev-Telegram-Name", devName);
    }
  }

  const res = await fetch(`${API_BASE}${path}`, { ...init, headers, signal: init.signal ?? AbortSignal.timeout(30_000) });
  const text = await res.text();
  let data: unknown = null;
  try { data = text ? JSON.parse(text) : null; } catch { /* noop */ }

  if (!res.ok) {
    const msg = (data && typeof data === "object" && "error" in (data as Record<string, unknown>))
      ? String((data as Record<string, unknown>)["error"])
      : `Request failed (${res.status})`;
    throw new ApiError(msg, res.status, data);
  }
  return data as T;
}

async function download(path: string, fallbackName: string): Promise<void> {
  const headers = new Headers();
  const initData = initDataString();
  if (initData) headers.set("X-Telegram-Init-Data", initData);
  const loginData = websiteLoginData();
  if (!initData && loginData) headers.set("X-Telegram-Login", loginData);
  if (!initData && import.meta.env.DEV) {
    const devId = localStorage.getItem("dev-telegram-id");
    const devName = localStorage.getItem("dev-telegram-name");
    if (devId) {
      headers.set("X-Dev-Telegram-Id", devId);
      if (devName) headers.set("X-Dev-Telegram-Name", devName);
    }
  }

  const res = await fetch(`${API_BASE}${path}`, { headers, signal: AbortSignal.timeout(30_000) });
  if (!res.ok) {
    let msg = `Request failed (${res.status})`;
    try {
      const data = await res.json();
      if (data && typeof data === "object" && "error" in data) msg = String(data.error);
    } catch { /* noop */ }
    throw new ApiError(msg, res.status);
  }

  const blob = await res.blob();
  const disposition = res.headers.get("Content-Disposition") ?? "";
  const match = /filename="?([^"]+)"?/.exec(disposition);
  const name = match?.[1] ?? fallbackName;

  const url = URL.createObjectURL(blob);
  const a = document.createElement("a");
  a.href = url;
  a.download = name;
  document.body.appendChild(a);
  a.click();
  a.remove();
  URL.revokeObjectURL(url);
}

/** Fetch an authenticated binary resource and open it in a new tab. */
async function openBlob(path: string): Promise<void> {
  const headers = new Headers();
  const initData = initDataString();
  if (initData) headers.set("X-Telegram-Init-Data", initData);
  const loginData = websiteLoginData();
  if (!initData && loginData) headers.set("X-Telegram-Login", loginData);
  if (!initData && import.meta.env.DEV) {
    const devId = localStorage.getItem("dev-telegram-id");
    if (devId) headers.set("X-Dev-Telegram-Id", devId);
  }
  const res = await fetch(`${API_BASE}${path}`, { headers, signal: AbortSignal.timeout(30_000) });
  if (!res.ok) throw new ApiError(`Request failed (${res.status})`, res.status);
  const url = URL.createObjectURL(await res.blob());
  window.open(url, "_blank");
  setTimeout(() => URL.revokeObjectURL(url), 60_000);
}

export const api = {
  get:      <T>(p: string)                    => request<T>(p),
  post:     <T>(p: string, body: unknown, headers?: Record<string, string>) => request<T>(p, { method: "POST", body: JSON.stringify(body), headers }),
  put:      <T>(p: string, body: unknown)     => request<T>(p, { method: "PUT",   body: JSON.stringify(body) }),
  patch:    <T>(p: string, body: unknown)     => request<T>(p, { method: "PATCH", body: JSON.stringify(body) }),
  del:      <T>(p: string)                    => request<T>(p, { method: "DELETE" }),
  postForm: <T>(p: string, form: FormData)    => request<T>(p, { method: "POST",  body: form }),
  download,
  openBlob,
};

// ── Types ─────────────────────────────────────────────────────────────────
export interface Me {
  id: string;
  telegramId: number;
  username: string | null;
  firstName: string | null;
  balanceKS: number;
  balanceCoin: number;
  totalDeposited: number;
  tier: "Silver" | "Gold" | "Platinum";
  language: "en" | "mm";
  theme: "light" | "dark" | "auto";
  photoUrl: string | null;
  tierDiscountPct: number;
  lifetimeTier: "Bronze" | "Silver" | "Gold" | "Platinum" | "Diamond";
  activeTier: "Bronze" | "Silver" | "Gold" | "Platinum" | "Diamond";
  lifetimeSpend: number;
  yearlySpend: number;
}

export interface Banner {
  id: string;
  title: string;
  subtitle: string | null;
  imageUrl: string | null;
  targetType: "shop" | "category" | "product" | "url" | "none";
  targetId: string | null;
  buttonText: string | null;
  startAt?: string | null;
  endAt: string | null;
  priority: number;
}

export interface Notification {
  id: string;
  type: string;
  title: string;
  body: string | null;
  imageUrl: string | null;
  targetType: string;
  targetId: string | null;
  isRead: boolean;
  at: string | null;
}

export interface NotificationsResponse {
  unreadCount: number;
  notifications: Notification[];
}

export interface PopularResponse {
  popular: Product[];
  recent: Product[];
}

export interface FeatureGates {
  totalUsers: number;
  unlockTarget: number;
  allUnlocked: boolean;
  gates: Record<string, boolean>;
}

export interface McConfig {
  enabled: boolean;
  exchangeRate: number;
  minRedeem: number;
  maxDiscountPct: number;
}

export interface CheckoutField {
  key: string;
  label: string;
  fieldType: "text" | "number" | "email" | "textarea";
  required: boolean;
  placeholder?: string;
  helpText?: string;
  sortOrder?: number;
}

export interface CheckoutDataEntry {
  key: string;
  label: string;
  value: string;
}

/** Phase 4 shop classes. `null`/absent = not classified yet (legacy rows). */
export type ProductClass = "GAME" | "DIGITAL";
export type Availability = "in_stock" | "out_of_stock" | "coming_soon";

export interface Catalog {
  id: string;
  name: string;
  description?: string;
  emoji?: string;
  icon?: string;
  imageUrl: string | null;
  sortOrder: number;
  parentCategoryId: string | null;
  productClass?: ProductClass | null;
  checkoutFields: CheckoutField[];
  productCount: number;
  /** Own count + every descendant's (root catalogs from GET /catalogs). */
  totalProductCount?: number;
  subCatalogs?: Catalog[];
}

export interface CatalogDetail {
  id: string;
  name: string;
  description?: string;
  emoji?: string;
  icon?: string;
  imageUrl: string | null;
  sortOrder?: number;
  parentCategoryId?: string | null;
  productClass?: ProductClass | null;
  checkoutFields: CheckoutField[];
  productCount?: number;
  subCatalogs: Catalog[];
  products: Product[];
  total?: number;
  page?: number;
  limit?: number;
  hasMore?: boolean;
}

export interface Product {
  id: string;
  name: string;
  category: string;
  region: string;
  productType: "DirectTopup" | "DigitalCode";
  price: number;
  effectivePrice: number;
  onSale: boolean;
  flashSaleEnd: string | null;
  maxQuantity?: number | null;
  inStock: boolean;
  stockCount?: number;
  // Legacy customer-facing field from the public API. The shop UI does not
  // render it: where an account came from is not a buying detail.
  accountSource?: string;
  planDuration?: string;
  accountType?: string;
  warrantyDays?: number;
  warrantyNote?: string;
  waitingTime?: string;
  imageUrl: string | null;
  description: string;
  catalogId: string | null;
  sortOrder: number;
  checkoutFields: CheckoutField[] | null;
  status: "active" | "out_of_stock" | "coming_soon" | "hidden";
  // ── Phase 4 additive fields (optional so older API responses still type) ──
  productClass?: ProductClass | null;
  brand?: string;
  emoji?: string;
  sku?: string | null;
  tags?: string[];
  galleryImages?: string[];
  /** Real compare-at price; null unless genuinely above `price`. */
  originalPrice?: number | null;
  /** Real discount vs the compare-at price; null when there is none. */
  discountPct?: number | null;
  availability?: Availability;
  isFeatured?: boolean;
  isPopular?: boolean;
  isBestSeller?: boolean;
  isNewArrival?: boolean;
  isSpecialOffer?: boolean;
  hasVariants?: boolean;
  variantCount?: number;
  priceFrom?: number | null;
  createdAt?: string | null;
  updatedAt?: string | null;
}

/**
 * Selectable product variant (Phase 5). When a product has variants the
 * customer must pick one: checkout sends its variantId to POST /orders and
 * the variant's own price/stock apply. Only `inStock` variants (active with
 * stock, -1 = unlimited) can be selected.
 */
export interface ProductVariant {
  variantId: string;
  name: string;
  sku: string | null;
  price: number;
  originalPrice: number | null;
  stockCount: number;
  inStock: boolean;
  status: string;
  sortOrder: number;
  imageUrl: string | null;
  attributes: Record<string, string>;
}

/** GET /products/:id — product + resolved checkout config + related. */
export interface ProductDetail extends Product {
  variants?: ProductVariant[];
  related?: Product[];
  catalog?: Catalog | null;
  parentCatalog?: Catalog | null;
}

export interface Category { name: string; count: number; }
export type Facet = Category;

export interface ProductFacets {
  brands: Facet[];
  regions: Facet[];
  productClasses: Facet[];
  priceRange: { min: number; max: number } | null;
}

export interface ShopResponse {
  products: Product[];
  categories: Category[];
  facets?: ProductFacets;
  total?: number;
  page?: number;
  limit?: number;
  hasMore?: boolean;
}
export interface CatalogsResponse { catalogs: Catalog[]; }

/** Flag-backed home sections (GET /sections). Empty = nothing flagged. */
export type SectionKey =
  | "flashSale" | "featured" | "popular" | "bestSeller" | "newArrival" | "specialOffer";
export interface SectionsResponse {
  sections: Partial<Record<SectionKey, Product[]>>;
}

export type ProductSort =
  | "default" | "sortOrder" | "newest" | "price_asc" | "price_desc" | "name";

export interface ProductQuery {
  search?: string;
  productClass?: ProductClass;
  catalogId?: string;
  subcategoryId?: string;
  includeChildren?: boolean;
  category?: string;
  brand?: string;
  region?: string;
  productType?: Product["productType"];
  minPrice?: number;
  maxPrice?: number;
  availability?: Availability | "all";
  section?: SectionKey;
  sort?: ProductSort;
  page?: number;
  limit?: number;
}

/** Build a GET /products path from typed params; empty values are dropped. */
export function productsPath(q: ProductQuery = {}): string {
  const params = new URLSearchParams();
  const set = (key: string, value: string | number | undefined) => {
    if (value === undefined || value === "") return;
    params.set(key, String(value));
  };
  set("search", q.search?.trim());
  set("productClass", q.productClass);
  set("catalogId", q.catalogId);
  set("subcategoryId", q.subcategoryId);
  if (q.includeChildren) params.set("includeChildren", "1");
  set("category", q.category);
  set("brand", q.brand);
  set("region", q.region);
  set("productType", q.productType);
  set("minPrice", q.minPrice);
  set("maxPrice", q.maxPrice);
  if (q.availability && q.availability !== "all") set("availability", q.availability);
  set("section", q.section);
  if (q.sort && q.sort !== "default") set("sort", q.sort);
  set("page", q.page);
  set("limit", q.limit);
  const qs = params.toString();
  return qs ? `/products?${qs}` : "/products";
}

export type OrderStatus = "Pending" | "Processing" | "Success" | "Cancelled" | "Refunded";

export interface OrderSummary {
  id: string;
  shortId: string;
  productName: string;
  productImage: string | null;
  amount: number;
  status: OrderStatus;
  gameId: string | null;
  zoneId: string | null;
  checkoutData?: CheckoutDataEntry[];
  quantity?: number;
  variantId?: string | null;
  variantName?: string | null;
  timestamp: string;
}

export interface OrderStatusEntry {
  status: OrderStatus;
  at: string;
  note?: string | null;
}

export interface OrderDetail {
  id: string;
  shortId: string;
  product: Product | null;
  amount: number;
  originalAmount: number | null;
  tierDiscount: number;
  status: OrderStatus;
  gameId: string | null;
  zoneId: string | null;
  checkoutData?: CheckoutDataEntry[];
  quantity?: number;
  unitPrice?: number | null;
  variantId?: string | null;
  variantName?: string | null;
  catalogName?: string | null;
  statusHistory?: OrderStatusEntry[];
  timestamp: string;
  notes: string;
}

export interface WalletResponse {
  balanceKS: number;
  balanceCoin: number;
  tier: "Silver" | "Gold" | "Platinum";
  totalDeposited: number;
  history: {
    id: string;
    type: string;
    wallet: "KS" | "Coin";
    amount: number;
    status: string;
    paymentMethod: string | null;
    description: string | null;
    at: string | null;
  }[];
}

export interface PaymentMethod {
  id: string;
  label: string;
  shortCode?: string;
  emoji?: string;
  accountName: string;
  accountNumber: string;
  status?: "Online" | "Busy" | "Offline";
}

export interface PromoPreview {
  code: string;
  discountType: "Flat" | "Percentage";
  value: number;
  discount: number;
  minOrderAmount: number;
  description: string;
}

export interface SavedAddress {
  id: string;
  gameName: string;
  gameId: string;
  zoneId: string | null;
  nickname: string | null;
  isDefault: boolean;
}

export interface Faq {
  faqId: string;
  question: string;
  answer: string;
  tags: string[];
  category: string;
  videoUrl: string | null;
  videoCaption: string | null;
  viewCount: number;
}

export interface PublicReview {
  id: string;
  rating: number;
  comment: string;
  productName: string;
  author: string;
  createdAt: string | null;
}

export interface ReviewStats {
  avgRating: number;
  rated: number;
  fiveStars: number;
}

export interface MyReview {
  orderId: string;
  productName: string;
  rating: number | null;
  comment: string | null;
  isPublic: boolean;
  createdAt: string | null;
}

export interface RatableOrder {
  orderId: string;
  productName: string;
  date: string | null;
}

// ── Coin Rewards & Redeem Codes ─────────────────────────────────────────────
export interface RewardCouponSummary {
  discountType: "Flat" | "Percentage" | null;
  value: number | null;
  minOrder: number;
}

export interface RewardItem {
  id: string;
  name: string;
  description: string;
  imageUrl: string | null;
  coinPrice: number;
  rewardType: "product" | "coupon";
  productName: string | null;
  coupon: RewardCouponSummary | null;
  checkoutFields: CheckoutField[];
  stockCount: number;
  perUserLimit: number;
  redeemedByUser: number;
  canRedeem: boolean;
}

export interface RewardItemsResponse {
  coinBalance: number;
  items: RewardItem[];
}

export interface RedeemCodePreview {
  code: string;
  description: string;
  rewardType: "product" | "coupon";
  productName: string | null;
  coupon: RewardCouponSummary | null;
  checkoutFields: CheckoutField[];
}

export interface GrantedCoupon {
  code: string;
  discountType: "Flat" | "Percentage";
  value: number;
  minOrderAmount: number;
  expiryDate: string | null;
}

export interface RedeemResult {
  type: "coupon" | "product";
  coupon?: GrantedCoupon;
  order?: { id: string; shortId: string; productName: string; status: string };
  newBalanceCoin?: number;
}

// ── Outline VPN (mirrors bot 🌐 Outline VPN hub) ─────────────────────────────
export interface VpnServer { id: string; name: string; region: string; flag: string; isOnline: boolean; loadPercent: number }
export interface VpnPlan {
  id: string; name: string; priceKs: number;
  dataLimitGb: number | null; deviceLimit: number | null;
  prices: Record<string, { total: number; discountPct: number }>;
}
export interface VpnKey {
  id: string; accessUrl: string; isFree: boolean; status: string;
  dataLimitGb: number | null; usedBytes: number; usedGb: number;
  expiresAt: string | null; daysLeft: number | null;
  server: { id: string; name: string; region: string; flag: string } | null;
  plan: { id: string; name: string; priceKs: number } | null;
}
export interface VpnHub {
  walletKs: number;
  trial: { enabled: boolean; dataLimitGb: number; durationDays: number; claimed: boolean };
  discounts: Record<string, number>;
  servers: VpnServer[];
  plans: VpnPlan[];
  keys: VpnKey[];
}
