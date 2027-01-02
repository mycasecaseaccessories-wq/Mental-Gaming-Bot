import crypto from "node:crypto";
import { Router, type IRouter, type Request, type Response } from "express";
import { GridFSBucket, ObjectId, type Filter, type WithId } from "mongodb";
import multer from "multer";
import { getClient, getCollection, getDb } from "../lib/mongodb";
import { telegramAuth, type StoreUser } from "../middlewares/telegramAuth";
import { deleteMessage, sendMessage, sendPhoto } from "../lib/telegramApi";
import { logger } from "../lib/logger";
import { validatePromo, calcPromoDiscount, type PromoDoc } from "../lib/promo";
import { safePublicImageUrl } from "../lib/publicImageUrl";
import * as core from "../../../../lib/product-core/index.js";

const upload = multer({
  storage: multer.memoryStorage(),
  limits: { fileSize: 6 * 1024 * 1024 }, // 6 MB — Telegram photo cap
  fileFilter: (_req, file, cb) => {
    if (/^image\/(png|jpe?g|webp)$/i.test(file.mimetype)) cb(null, true);
    else cb(new Error("Only PNG, JPEG, or WebP images allowed"));
  },
});

function md5Hex(s: string): string {
  return crypto.createHash("md5").update(s).digest("hex");
}

function adminChatId(): number | null {
  const raw = process.env["ADMIN_ID"];
  if (!raw) return null;
  const n = Number(raw);
  return Number.isFinite(n) ? n : null;
}

const router: IRouter = Router();
let idempotencyIndexEnsured: Promise<void> | null = null;

// Store browsing is public; only account, wallet, order, and notification
// operations need Telegram identity. Keeping this split here prevents a
// missing bot token from turning the whole storefront into a 500 page.
const PUBLIC_STORE_PATH = /^\/(?:catalogs(?:\/[^/]+)?|products(?:\/[^/]+)?|media\/[^/]+|flashsale|sections|payment-methods|banners|popular|feature-gates|mc\/config)$/;
router.use((req, res, next) => {
  if (PUBLIC_STORE_PATH.test(req.path)) return next();
  return telegramAuth(req, res, next);
});

// ── Types mirroring bot Mongoose models ─────────────────────────────────────

interface CheckoutFieldDef {
  key: string;
  label: string;
  fieldType: "text" | "number" | "email" | "textarea";
  required: boolean;
  placeholder?: string;
  helpText?: string;
  sortOrder?: number;
}

interface CatalogDoc {
  _id: ObjectId;
  name: string;
  description?: string;
  emoji?: string;
  icon?: string;
  productClass?: "GAME" | "DIGITAL" | null;
  imageUrl: string | null;
  sortOrder: number;
  isActive: boolean;
  parentCategory?: ObjectId | null;  // MongoDB field name (bot uses this)
  checkoutFields?: CheckoutFieldDef[]; // may be missing on legacy docs
}

interface ProductDoc {
  _id: ObjectId;
  name: string;
  category: string;
  region: string;
  productType: "DirectTopup" | "DigitalCode";
  finalPrice: number;
  flashSalePrice: number | null;
  flashSaleStart: Date | null;
  flashSaleEnd: Date | null;
  stockCount: number;
  isActive: boolean;
  status?: "active" | "out_of_stock" | "coming_soon" | "hidden";
  maxQuantity?: number | null;
  imageUrl: string | null;
  description: string;
  catalogId?: ObjectId | null;
  sortOrder?: number;
  accountSource?: string;
  planDuration?: string;
  accountType?: string;
  warrantyDays?: number;
  warrantyNote?: string;
  waitingTime?: string;
  checkoutFieldsOverride?: CheckoutFieldDef[] | null;
  // Phase 3/4 customer-facing fields. Internal fields that also live on the
  // document are deliberately not declared here: public shaping allow-lists.
  productClass?: "GAME" | "DIGITAL" | null;
  brand?: string;
  emoji?: string;
  sku?: string | null;
  tags?: string[];
  galleryImages?: string[];
  originalPrice?: number | null;
  isFeatured?: boolean;
  isPopular?: boolean;
  isBestSeller?: boolean;
  isNewArrival?: boolean;
  isSpecialOffer?: boolean;
  variants?: Array<Record<string, unknown>>;
  createdAt?: Date;
  updatedAt?: Date;
}

interface BannerDoc {
  _id: ObjectId;
  title: string;
  subtitle: string | null;
  imageUrl: string | null;
  targetType: "shop" | "category" | "product" | "url" | "none";
  targetId: string | null;
  buttonText: string | null;
  startAt: Date | null;
  endAt: Date | null;
  isActive: boolean;
  priority: number;
}

interface NotificationDoc {
  _id: ObjectId;
  userId: ObjectId;
  telegramId: number;
  type: string;
  title: string;
  body: string | null;
  imageUrl: string | null;
  targetType: string;
  targetId: string | null;
  isRead: boolean;
  readAt: Date | null;
  createdAt?: Date;
}

interface SystemStatusDoc {
  _id: string;
  featureGateEnabled?: boolean;
  unlockTargetUsers?: number;
  manuallyUnlockedFeatures?: string[];
  manuallyLockedFeatures?: string[];
  mcRedeemEnabled?: boolean;
  mcExchangeRate?: number;
  mcMinRedeem?: number;
  mcMaxDiscountPct?: number;
}

interface OrderDoc {
  _id: ObjectId;
  userId: ObjectId;
  productId: ObjectId;
  amount: number;
  originalAmount: number | null;
  tierDiscount: number;
  tierDiscountPct: number;
  status: "Pending" | "Processing" | "Success" | "Cancelled" | "Refunded";
  productType: "DirectTopup" | "DigitalCode";
  gameId: string | null;
  zoneId: string | null;
  gameName: string | null;
  catalogId?: ObjectId | null;
  catalogName?: string | null;
  promoCode?: string | null;
  promoDiscount?: number;
  quantity?: number;
  unitPrice?: number | null;
  variantId?: string | null;
  variantName?: string | null;
  reservationUnits?: number;
  reservationReleasedAt?: Date | null;
  deliveredData?: string | null;
  idempotencyKey?: string;
  transactionId?: string | null;
  balanceAfter?: number;
  checkoutData?: Array<{ key: string; label: string; value: string }>;
  statusHistory?: Array<{ status: OrderDoc['status']; at: Date; note?: string | null }>;
  timestamp: Date;
  notes: string;
}

interface TxDoc {
  _id: ObjectId;
  userId: ObjectId;
  type: string;
  wallet: "KS" | "Coin";
  amount: number;
  balanceBefore: number;
  balanceAfter: number;
  status: "Pending" | "Completed" | "Rejected";
  paymentMethod: string | null;
  description?: string;
  note?: string;
  txId?: string;
  screenshotUrl?: string | null;
  screenshotHash?: string | null;
  screenshotContentHash?: string | null;
  createdAt?: Date;
  timestamp?: Date;
}

function shortCodeFor(method: string): string {
  const m = method.toUpperCase();
  if (m === "KPAY" || m === "KBZPAY") return "KPAY";
  if (m === "WAVE" || m === "WAVEPAY") return "WAVE";
  if (m === "AYA" || m === "AYAPAY") return "AYA";
  if (m === "CB" || m === "CBPAY") return "CB";
  return m;
}

async function ensureUniqueTxId(
  txs: Awaited<ReturnType<typeof getCollection<TxDoc>>>
): Promise<string> {
  for (let i = 0; i < 5; i++) {
    const id = "TX" + crypto.randomBytes(6).toString("hex").toUpperCase();
    const existing = await txs.findOne({ txId: id });
    if (!existing) return id;
  }
  throw new Error("Could not generate unique txId");
}

// ── Helpers ────────────────────────────────────────────────────────────────

function effectivePrice(p: ProductDoc): number {
  const now = Date.now();
  const flash = p.flashSalePrice;
  // A flash price only counts when it is a real discount: 0 < flash < final.
  if (
    typeof flash === "number" &&
    Number.isFinite(flash) &&
    flash > 0 &&
    Number.isFinite(p.finalPrice) &&
    flash < p.finalPrice &&
    p.flashSaleStart &&
    p.flashSaleEnd &&
    new Date(p.flashSaleStart).getTime() <= now &&
    new Date(p.flashSaleEnd).getTime() >= now
  ) {
    return flash;
  }
  return p.finalPrice;
}

function escapeRegExp(s: string): string {
  return s.replace(/[.*+?^${}()|[\]\\]/g, "\\$&");
}

function tierDiscountPct(tier: StoreUser["membershipTier"]): number {
  if (tier === "Platinum") return 5;
  if (tier === "Gold") return 2;
  return 0;
}

function publicProduct(p: ProductDoc) {
  // Allow-list shaping lives in lib/product-core/public.js (unit-tested for
  // leak prevention). Only customer-facing fields are copied out of the
  // document; internal fields on the same record never reach this response.
  // Image URLs go through safePublicImageUrl so Telegram file URLs that
  // embed the bot token are dropped from every public payload.
  return core.publicProductView(p, { sanitizeImageUrl: safePublicImageUrl });
}

function safeId(s: string): ObjectId | null {
  return ObjectId.isValid(s) ? new ObjectId(s) : null;
}

// Product and catalog images are public, immutable assets; only the signed
// Admin portal can create them in the corresponding GridFS bucket.
router.get("/media/:id", async (req: Request, res: Response) => {
  const id = safeId(String(req.params["id"] ?? ""));
  if (!id) {
    res.status(400).json({ error: "Invalid media id" });
    return;
  }
  try {
    const db = await getDb();
    const file = await db.collection("adminImages.files").findOne({ _id: id });
    const metadata = file?.["metadata"] as Record<string, unknown> | undefined;
    const contentType = metadata?.["contentType"];
    if (!file || !["image/webp", "image/png", "image/jpeg"].includes(String(contentType))) {
      res.status(404).json({ error: "Image not found" });
      return;
    }
    res.setHeader("Content-Type", String(contentType));
    res.setHeader("Content-Length", String(file["length"]));
    res.setHeader("Content-Disposition", "inline");
    res.setHeader("X-Content-Type-Options", "nosniff");
    res.setHeader("Cache-Control", "public, max-age=31536000, immutable");
    const bucket = new GridFSBucket(db, { bucketName: "adminImages" });
    const stream = bucket.openDownloadStream(id);
    stream.on("error", (err) => {
      logger.error({ err, mediaId: id.toString() }, "admin image download error");
      if (!res.headersSent) res.status(404).json({ error: "Image not found" });
      else res.destroy(err);
    });
    stream.pipe(res);
  } catch (err) {
    logger.error({ err, mediaId: id.toString() }, "admin image read error");
    if (!res.headersSent) res.status(500).json({ error: "Could not read image" });
  }
});

function asUser(req: Request): StoreUser {
  return req.storeUser as StoreUser;
}

// ── GET /me ────────────────────────────────────────────────────────────────

router.get("/me", (req: Request, res: Response) => {
  const u = asUser(req) as StoreUser & {
    lifetimeTier?: string;
    activeTier?: string;
    lifetimeSpend?: number;
    yearlySpend?: number;
  };
  res.json({
    id: u._id.toString(),
    telegramId: u.telegramId,
    username: u.username,
    firstName: u.first_name,
    balanceKS: u.balanceKS,
    balanceCoin: u.balanceCoin,
    totalDeposited: u.totalDeposited,
    tier: u.membershipTier,
    language: u.language,
    theme: (u as StoreUser).theme ?? "auto",
    photoUrl: req.tgUser?.photo_url || null,
    tierDiscountPct: tierDiscountPct(u.membershipTier),
    lifetimeTier:  u.lifetimeTier  ?? "Bronze",
    activeTier:    u.activeTier    ?? "Bronze",
    lifetimeSpend: u.lifetimeSpend ?? 0,
    yearlySpend:   u.yearlySpend   ?? 0,
  });
});

// ── PATCH /me — update user preferences (language + theme) ───────────────────
// Writes to the shared `users` doc so the bot honors the same preferences.
router.patch("/me", async (req: Request, res: Response) => {
  const u = asUser(req);
  const body = (req.body ?? {}) as { language?: string; theme?: string };

  const update: Record<string, unknown> = {};
  if (body.language !== undefined) {
    if (body.language !== "en" && body.language !== "mm") {
      res.status(400).json({ error: "language must be 'en' or 'mm'" });
      return;
    }
    update["language"] = body.language;
  }
  if (body.theme !== undefined) {
    if (!["light", "dark", "auto"].includes(body.theme)) {
      res.status(400).json({ error: "theme must be 'light', 'dark', or 'auto'" });
      return;
    }
    update["theme"] = body.theme;
  }

  if (Object.keys(update).length === 0) {
    res.status(400).json({ error: "Nothing to update" });
    return;
  }
  update["updatedAt"] = new Date();

  const users = await getCollection<StoreUser>("users");
  await users.updateOne({ _id: u._id }, { $set: update });

  res.json({
    ok: true,
    language: (update["language"] as string) ?? u.language,
    theme: (update["theme"] as string) ?? (u as StoreUser).theme ?? "auto",
  });
});

// ── GET /catalogs ──────────────────────────────────────────────────────────

router.get("/catalogs", async (req: Request, res: Response) => {
  // Optional ?productClass=GAME|DIGITAL: root catalogs classified as that
  // class (their sub-catalogs ride along). Unclassified catalogs only appear
  // in the unfiltered list until an admin classifies them.
  const classQ = req.query["productClass"] ?? req.query["class"];
  if (classQ !== undefined && classQ !== "GAME" && classQ !== "DIGITAL") {
    res.status(400).json({ error: "Invalid productClass filter" });
    return;
  }
  const catalogs = await getCollection<CatalogDoc>("catalogs");
  const docs = await catalogs
    .find({ isActive: true })
    .sort({ sortOrder: 1, name: 1 })
    .toArray();

  // Count products per catalog — match by catalogId OR by category name (legacy products without catalogId)
  const products = await getCollection<ProductDoc>("products");
  const countMap = new Map<string, number>();
  for (const cat of docs) {
    const n = await products.countDocuments({
      isActive: true,
      status: { $nin: ["hidden"] },
      $or: [
        { catalogId: cat._id },
        { catalogId: { $in: [null, undefined] }, category: cat.name },
      ],
    });
    countMap.set(cat._id.toString(), n);
  }

  // Build sub-catalog map (parentId → children)
  const subMap = new Map<string, typeof docs>();
  for (const c of docs) {
    if (c.parentCategory) {
      const pid = c.parentCategory.toString();
      if (!subMap.has(pid)) subMap.set(pid, []);
      subMap.get(pid)!.push(c);
    }
  }

  const toItem = (c: (typeof docs)[0]) =>
    core.publicCatalogView(c, {
      sanitizeImageUrl: safePublicImageUrl,
      productCount: countMap.get(c._id.toString()) ?? 0,
    });
  // Own count plus every descendant's, so a root tile can show a real total.
  const totalCount = (c: (typeof docs)[0]): number =>
    (countMap.get(c._id.toString()) ?? 0) +
    (subMap.get(c._id.toString()) ?? []).reduce((sum, sub) => sum + totalCount(sub), 0);

  // Only root catalogs (no parent) at top level; include sub-catalog counts
  const rootDocs = docs.filter(
    (c) => !c.parentCategory && (classQ === undefined || c.productClass === classQ)
  );
  res.json({
    catalogs: rootDocs.map((c) => ({
      ...core.publicCatalogView(c, {
        sanitizeImageUrl: safePublicImageUrl,
        productCount: countMap.get(c._id.toString()) ?? 0,
        totalProductCount: totalCount(c),
      }),
      subCatalogs: (subMap.get(c._id.toString()) ?? []).map(toItem),
    })),
  });
});

// ── GET /catalogs/:id ──────────────────────────────────────────────────────

router.get("/catalogs/:id", async (req: Request, res: Response) => {
  const id = safeId(String(req.params["id"] ?? ""));
  if (!id) { res.status(400).json({ error: "Bad catalog id" }); return; }

  const catalogs = await getCollection<CatalogDoc>("catalogs");
  const cat = await catalogs.findOne({ _id: id, isActive: true });
  if (!cat) { res.status(404).json({ error: "Catalog not found" }); return; }

  // Sub-catalogs of this catalog
  const subDocs = await catalogs
    .find({ parentCategory: id, isActive: true })
    .sort({ sortOrder: 1, name: 1 })
    .toArray();

  const products = await getCollection<ProductDoc>("products");
  // Match by catalogId OR by category name (for legacy products without catalogId).
  // Backend pagination/sorting via the shared public query builder; defaults
  // keep the old behaviour (first 200 in admin order).
  const { sort, page, limit } = core.buildPublicProductQuery({
    sort: typeof req.query["sort"] === "string" ? req.query["sort"] : "sortOrder",
    page: req.query["page"],
    limit: req.query["limit"],
  });
  const productFilter = {
    isActive: true,
    status: { $nin: ["hidden"] },
    $or: [
      { catalogId: id },
      { catalogId: { $in: [null, undefined] }, category: cat.name },
    ],
  } as Filter<ProductDoc>;
  const total = await products.countDocuments(productFilter);
  const productDocs = await products
    .find(productFilter)
    .sort(sort)
    .skip((page - 1) * limit)
    .limit(limit)
    .toArray();

  // Real sub-catalog product counts, counted the same way as GET /catalogs.
  const subCounts = await Promise.all(
    subDocs.map((sub) =>
      products.countDocuments({
        isActive: true,
        status: { $nin: ["hidden"] },
        $or: [
          { catalogId: sub._id },
          { catalogId: { $in: [null, undefined] }, category: sub.name },
        ],
      })
    )
  );

  // Resolve effective checkout fields: own → parent (guard legacy docs
  // that may not have checkoutFields at all).
  let effectiveFields: CheckoutFieldDef[] = Array.isArray(cat.checkoutFields)
    ? cat.checkoutFields
    : [];
  if (!effectiveFields.length && cat.parentCategory) {
    const parent = await catalogs.findOne({ _id: cat.parentCategory });
    if (Array.isArray(parent?.checkoutFields) && parent.checkoutFields.length) {
      effectiveFields = parent.checkoutFields;
    }
  }

  res.json({
    ...core.publicCatalogView(cat, {
      sanitizeImageUrl: safePublicImageUrl,
      productCount: total,
    }),
    // Effective fields (own, else inherited from parent) — this is the
    // checkout config the Mini App renders for products in this catalog.
    checkoutFields: core.publicCheckoutFields(effectiveFields) ?? [],
    subCatalogs: subDocs.map((s, i) =>
      core.publicCatalogView(s, {
        sanitizeImageUrl: safePublicImageUrl,
        productCount: subCounts[i] ?? 0,
      })
    ),
    products: productDocs.map(publicProduct),
    total,
    page,
    limit,
    hasMore: page * limit < total,
  });
});

// ── GET /products ──────────────────────────────────────────────────────────
// Public catalog browsing. Legacy params keep their meaning (category,
// catalogId, search, inStock, sort=price_asc|price_desc|name, page, limit);
// Phase 4 adds productClass, subcategoryId, includeChildren, brand, region,
// productType, minPrice/maxPrice, availability, section and the sortOrder /
// newest sorts. Query construction lives in lib/product-core/public.js.

router.get("/products", async (req: Request, res: Response) => {
  const products = await getCollection<ProductDoc>("products");
  const catalogs = await getCollection<CatalogDoc>("catalogs");

  // Resolve a catalog/subcategory scope: the catalog itself, optionally its
  // descendant sub-catalogs, plus legacy category-string matches.
  let catalogMatch: { ids: ObjectId[]; names: string[] } | null = null;
  const catalogIdQ = req.query["catalogId"] ?? req.query["subcategoryId"];
  if (catalogIdQ !== undefined && catalogIdQ !== "") {
    const catalogId = typeof catalogIdQ === "string" ? safeId(catalogIdQ) : null;
    if (!catalogId) return res.status(400).json({ error: "Bad catalog id" });
    const cat = await catalogs.findOne({ _id: catalogId, isActive: true });
    if (!cat) {
      catalogMatch = { ids: [catalogId], names: [] };
    } else {
      const ids = [cat._id];
      const names = [cat.name];
      if (req.query["includeChildren"] === "1" || req.query["includeChildren"] === "true") {
        const all = await catalogs
          .find({ isActive: true }, { projection: { name: 1, parentCategory: 1 } })
          .toArray();
        const descendants = new Set(core.descendantIds(all, cat._id.toString()));
        for (const c of all) {
          if (descendants.has(c._id.toString())) {
            ids.push(c._id);
            names.push(c.name);
          }
        }
      }
      catalogMatch = { ids, names };
    }
  }

  // Searching a category/subcategory name finds its products too.
  let searchCatalogIds: ObjectId[] = [];
  const searchQ = req.query["search"];
  if (typeof searchQ === "string" && searchQ.trim()) {
    const pattern = escapeRegExp(searchQ.trim().slice(0, 80));
    const matched = await catalogs
      .find(
        { isActive: true, name: { $regex: pattern, $options: "i" } },
        { projection: { _id: 1 } }
      )
      .limit(50)
      .toArray();
    searchCatalogIds = matched.map((c) => c._id);
  }

  let built;
  try {
    built = core.buildPublicProductQuery(req.query as Record<string, unknown>, {
      toId: (v: string) => new ObjectId(v),
      catalogMatch,
      searchCatalogIds,
    });
  } catch (err) {
    const e = err as { status?: number; message?: string };
    return res.status(e.status ?? 400).json({ error: e.message ?? "Bad query" });
  }
  const { filter, sort, page, limit } = built;

  const total = await products.countDocuments(filter);
  const docs = await products
    .find(filter)
    .sort(sort)
    .skip((page - 1) * limit)
    .limit(limit)
    .toArray();

  // Facets over all visible products (unfiltered, like `categories` always
  // was), so the Mini App can render real filter options with counts.
  const allActive = await products
    .find(
      { isActive: true, status: { $nin: ["hidden"] } },
      { projection: { category: 1, brand: 1, region: 1, productClass: 1, finalPrice: 1 } }
    )
    .toArray();
  const facet = (pick: (p: (typeof allActive)[0]) => string | null | undefined) => {
    const map = new Map<string, number>();
    for (const p of allActive) {
      const v = pick(p)?.trim();
      if (v) map.set(v, (map.get(v) || 0) + 1);
    }
    return [...map.entries()]
      .sort((a, b) => b[1] - a[1] || a[0].localeCompare(b[0]))
      .map(([name, count]) => ({ name, count }));
  };
  const categories = facet((p) => p.category);
  const prices = allActive
    .map((p) => p.finalPrice)
    .filter((v) => typeof v === "number" && Number.isFinite(v));

  return res.json({
    products: docs.map(publicProduct),
    categories,
    facets: {
      brands: facet((p) => p.brand),
      regions: facet((p) => p.region),
      productClasses: facet((p) => p.productClass),
      priceRange: prices.length
        ? { min: Math.min(...prices), max: Math.max(...prices) }
        : null,
    },
    total,
    page,
    limit,
    hasMore: page * limit < total,
  });
});

// ── GET /products/:id ──────────────────────────────────────────────────────
// Detail = public product + resolved checkout config + display variants +
// related products + its catalog breadcrumb. ?relatedLimit=0..20 (default 8).

router.get("/products/:id", async (req: Request, res: Response) => {
  const id = safeId(String(req.params["id"] ?? ""));
  if (!id) return res.status(400).json({ error: "Bad product id" });

  const products = await getCollection<ProductDoc>("products");
  const p = await products.findOne({ _id: id, isActive: true, status: { $nin: ["hidden"] } });
  if (!p) return res.status(404).json({ error: "Product not found" });

  const catalogs = await getCollection<CatalogDoc>("catalogs");
  const cat = p.catalogId ? await catalogs.findOne({ _id: p.catalogId }) : null;
  const parent = cat?.parentCategory
    ? await catalogs.findOne({ _id: cat.parentCategory })
    : null;

  // Resolve checkout fields: product override → catalog → parent catalog → null.
  // This resolved config is what the Mini App renders at checkout.
  let resolvedFields: CheckoutFieldDef[] | null = null;
  if (p.checkoutFieldsOverride != null && Array.isArray(p.checkoutFieldsOverride)) {
    resolvedFields = p.checkoutFieldsOverride;
  } else if (cat?.checkoutFields?.length) {
    resolvedFields = cat.checkoutFields;
  } else if (parent?.checkoutFields?.length) {
    resolvedFields = parent.checkoutFields;
  }

  const relatedRaw = Number(req.query["relatedLimit"]);
  const relatedLimit =
    Number.isInteger(relatedRaw) && relatedRaw >= 0 ? Math.min(20, relatedRaw) : 8;
  const relatedDocs = relatedLimit
    ? await products
        .find({
          _id: { $ne: id },
          isActive: true,
          status: { $nin: ["hidden"] },
          $or: [
            ...(p.catalogId ? [{ catalogId: p.catalogId }] : []),
            { category: p.category },
          ],
        } as Filter<ProductDoc>)
        .sort({ sortOrder: 1, name: 1, _id: 1 })
        .limit(relatedLimit)
        .toArray()
    : [];

  return res.json({
    ...publicProduct(p),
    checkoutFields: core.publicCheckoutFields(resolvedFields),
    // Selectable at checkout: POST /orders accepts variantId (Phase 5).
    variants: core.publicVariantViews(p, { sanitizeImageUrl: safePublicImageUrl }),
    related: relatedDocs.map(publicProduct),
    catalog: cat
      ? core.publicCatalogView(cat, { sanitizeImageUrl: safePublicImageUrl })
      : null,
    parentCatalog: parent
      ? core.publicCatalogView(parent, { sanitizeImageUrl: safePublicImageUrl })
      : null,
  });
});

// ── GET /flashsale ─────────────────────────────────────────────────────────
// Live flash-sale window only. ?limit=1..50 (default 20), soonest-ending first.

router.get("/flashsale", async (req: Request, res: Response) => {
  const products = await getCollection<ProductDoc>("products");
  const limitRaw = Number(req.query["limit"]);
  const limit =
    Number.isInteger(limitRaw) && limitRaw >= 1 ? Math.min(50, limitRaw) : 20;
  const filter = {
    isActive: true,
    status: { $nin: ["hidden"] },
    ...core.flashSaleClause(new Date()),
  } as Filter<ProductDoc>;
  const [total, docs] = await Promise.all([
    products.countDocuments(filter),
    products
      .find(filter)
      .sort({ flashSaleEnd: 1, sortOrder: 1, name: 1, _id: 1 })
      .limit(limit)
      .toArray(),
  ]);
  res.json({ products: docs.map(publicProduct), total });
});

// ── GET /sections ──────────────────────────────────────────────────────────
// Home sections backed only by real merchandising flags / the live flash
// window: flashSale, featured, popular, bestSeller, newArrival,
// specialOffer. Unflagged sections return [] — never invented picks.
// ?limit=1..50 per section (default 10). Order-derived trending is /popular.

router.get("/sections", async (req: Request, res: Response) => {
  const products = await getCollection<ProductDoc>("products");
  const limitRaw = Number(req.query["limit"]);
  const limit =
    Number.isInteger(limitRaw) && limitRaw >= 1 ? Math.min(50, limitRaw) : 10;
  const now = new Date();
  const sections: Record<string, ReturnType<typeof publicProduct>[]> = {};
  await Promise.all(
    core.PUBLIC_SECTIONS.map(async (section) => {
      const filter = {
        isActive: true,
        status: { $nin: ["hidden"] },
        ...core.sectionClause(section.key, now),
      } as Filter<ProductDoc>;
      const docs = await products
        .find(filter)
        .sort(
          section.key === "flashSale"
            ? { flashSaleEnd: 1, sortOrder: 1, name: 1, _id: 1 }
            : { sortOrder: 1, name: 1, _id: 1 }
        )
        .limit(limit)
        .toArray();
      sections[section.key] = docs.map(publicProduct);
    })
  );
  res.json({ sections });
});

// ── POST /orders ───────────────────────────────────────────────────────────
// body: { productId, variantId?, checkoutData?, gameId?, zoneId?, quantity?, paymentMethod: "wallet" | "coin" }
// checkoutData: [{key, label, value}] — dynamic checkout fields from catalog
// gameId/zoneId kept for backward-compat with older Mini App clients

router.post("/orders", async (req: Request, res: Response) => {
  const u = asUser(req);
  if (!req.body || typeof req.body !== "object" || Array.isArray(req.body)) {
    return res.status(400).json({ error: "Request body must be an object" });
  }
  const body = req.body as {
    productId?: unknown;
    variantId?: unknown;
    checkoutData?: unknown;
    gameId?: unknown;
    zoneId?: unknown;
    quantity?: unknown;
    promoCode?: unknown;
    paymentMethod?: unknown;
    idempotencyKey?: unknown;
  };

  // ── Structural validation (no silent clamping/coercion) ───────────────────
  let quantity = 1;
  if (body.quantity !== undefined) {
    if (
      typeof body.quantity !== "number" ||
      !Number.isInteger(body.quantity) ||
      body.quantity < 1 ||
      body.quantity > 10
    ) {
      return res.status(400).json({ error: "quantity must be an integer between 1 and 10" });
    }
    quantity = body.quantity;
  }

  if (
    body.paymentMethod !== undefined &&
    body.paymentMethod !== "wallet" &&
    body.paymentMethod !== "coin"
  ) {
    return res.status(400).json({ error: "paymentMethod must be 'wallet' or 'coin'" });
  }
  // Block Mental Coins payment — wallet only (unchanged behaviour).
  if (body.paymentMethod === "coin") {
    return res.status(400).json({ error: "Mental Coins cannot be used for purchases" });
  }

  if (body.variantId !== undefined && typeof body.variantId !== "string") {
    return res.status(400).json({ error: "variantId must be a string" });
  }
  if (body.gameId !== undefined && typeof body.gameId !== "string") {
    return res.status(400).json({ error: "gameId must be a string" });
  }
  if (body.zoneId !== undefined && typeof body.zoneId !== "string") {
    return res.status(400).json({ error: "zoneId must be a string" });
  }
  const legacyGameIdInput = typeof body.gameId === "string" ? body.gameId : undefined;
  const legacyZoneIdInput = typeof body.zoneId === "string" ? body.zoneId : undefined;

  // checkoutData: array of at most 20 {key, label?, value} string entries.
  // Duplicate keys keep the FIRST occurrence, consistently everywhere below.
  type SubmittedEntry = { key: string; label?: unknown; value: string };
  const submittedData: SubmittedEntry[] = [];
  if (body.checkoutData !== undefined) {
    if (!Array.isArray(body.checkoutData) || body.checkoutData.length > 20) {
      return res
        .status(400)
        .json({ error: "checkoutData must be an array of at most 20 entries" });
    }
    const seenKeys = new Set<string>();
    for (const entry of body.checkoutData) {
      if (!entry || typeof entry !== "object" || Array.isArray(entry)) {
        return res.status(400).json({ error: "checkoutData entries must be objects" });
      }
      const e = entry as { key?: unknown; label?: unknown; value?: unknown };
      if (typeof e.key !== "string" || typeof e.value !== "string") {
        return res
          .status(400)
          .json({ error: "checkoutData entries must have string key and value" });
      }
      if (e.value.length > 500) {
        return res
          .status(400)
          .json({ error: "checkoutData values must be at most 500 characters" });
      }
      if (seenKeys.has(e.key)) continue;
      seenKeys.add(e.key);
      submittedData.push({ key: e.key, label: e.label, value: e.value });
    }
  }

  // ── Idempotency ────────────────────────────────────────────────────────────
  // Accept Idempotency-Key header or body.idempotencyKey. A string of
  // 8-128 chars is honoured; a string outside that range is ignored, a
  // non-string value is malformed (400). NOTE: at deploy, add a partial
  // unique index on orders { userId: 1, idempotencyKey: 1 } (where
  // idempotencyKey is a string) for full race safety — the lookup below
  // alone cannot stop two truly concurrent first-time requests.
  const headerKey = req.headers["idempotency-key"];
  const rawIdempotencyKey = headerKey !== undefined ? headerKey : body.idempotencyKey;
  let idempotencyKey: string | null = null;
  if (rawIdempotencyKey !== undefined) {
    if (typeof rawIdempotencyKey !== "string") {
      return res.status(400).json({ error: "Idempotency-Key must be a string" });
    }
    if (rawIdempotencyKey.length >= 8 && rawIdempotencyKey.length <= 128) {
      idempotencyKey = rawIdempotencyKey;
    }
  }

  const orders = await getCollection<OrderDoc>("orders");
  if (idempotencyKey) {
    if (!idempotencyIndexEnsured) {
      idempotencyIndexEnsured = orders.createIndex(
        { userId: 1, idempotencyKey: 1 },
        { unique: true, partialFilterExpression: { idempotencyKey: { $type: "string" } }, name: "uniq_order_idempotency_per_user" },
      ).then(() => undefined).catch((err) => {
        logger.error({ err }, "Could not ensure order idempotency index");
      });
    }
    await idempotencyIndexEnsured;
    const existing = await orders.findOne({ userId: u._id, idempotencyKey });
    if (existing) {
      return res.status(200).json({
        orderId: existing._id.toString(),
        amount: existing.amount,
        promoDiscount: existing.promoDiscount ?? 0,
        promoCode: existing.promoCode ?? null,
        status: existing.status,
        quantity: existing.quantity ?? 1,
        unitPrice: existing.unitPrice ?? null,
        variantId: existing.variantId ?? null,
        variantName: existing.variantName ?? null,
        balanceAfter: existing.balanceAfter ?? null,
        idempotent: true,
      });
    }
  }

  const pid = typeof body.productId === "string" ? safeId(body.productId) : null;
  if (!pid) return res.status(400).json({ error: "Bad product id" });

  const products = await getCollection<ProductDoc>("products");
  const catalogs = await getCollection<CatalogDoc>("catalogs");
  const product = await products.findOne({ _id: pid, isActive: true });
  if (!product) return res.status(404).json({ error: "Product not found" });

  if (product.status === "hidden") {
    return res.status(409).json({ error: "Product is not available" });
  }
  if (product.status === "coming_soon") {
    return res
      .status(409)
      .json({ error: "Product is coming soon and cannot be purchased yet" });
  }
  if (product.status === "out_of_stock") {
    return res.status(409).json({ error: "Out of stock" });
  }
  if (product.maxQuantity && quantity > product.maxQuantity) {
    return res
      .status(400)
      .json({ error: `Maximum quantity for this product is ${product.maxQuantity}` });
  }
  // Phase 5 variant checkout: a selected variant carries its own price and
  // stock. Product-level status (hidden/coming_soon/out_of_stock, checked
  // above) still blocks, but product stockCount/finalPrice do not gate a
  // variant order — and a variant's stock never rescues a main-product
  // order. resolveOrderVariant throws {status, code} for an invalid id
  // (400) or a missing/unavailable/out-of-stock/insufficient-stock variant
  // or invalid variant price (409). No variantId -> null, legacy path.
  let variant: ReturnType<typeof core.resolveOrderVariant> = null;
  try {
    variant = core.resolveOrderVariant(
      product,
      typeof body.variantId === "string" ? body.variantId : undefined,
      quantity
    );
  } catch (err) {
    const e = err as { status?: number; message?: string };
    return res
      .status(typeof e.status === "number" ? e.status : 409)
      .json({ error: e.message ?? "Variant is not available" });
  }
  if (!variant) {
    if (!Number.isFinite(product.finalPrice) || product.finalPrice < 0) {
      return res.status(409).json({ error: "Product price unavailable" });
    }
    if (!(product.stockCount === -1 || product.stockCount > 0)) {
      return res.status(409).json({ error: "Out of stock" });
    }
  }

  // ── Resolve checkout fields and validate required fields ──────────────────
  let checkoutFields: CheckoutFieldDef[] = [];
  if (product.checkoutFieldsOverride != null && Array.isArray(product.checkoutFieldsOverride)) {
    checkoutFields = product.checkoutFieldsOverride;
  } else if (product.catalogId) {
    const cat = await catalogs.findOne({ _id: product.catalogId });
    if (Array.isArray(cat?.checkoutFields) && cat.checkoutFields.length) {
      checkoutFields = cat.checkoutFields;
    } else if (cat?.parentCategory) {
      // Inherit from parent catalog if sub-catalog has no fields set
      const parent = await catalogs.findOne({ _id: cat.parentCategory });
      checkoutFields = Array.isArray(parent?.checkoutFields) ? parent.checkoutFields : [];
    }
  } else if (product.productType === "DirectTopup") {
    // Legacy: require gameId
    if (!legacyGameIdInput?.trim()) {
      return res.status(400).json({ error: "Game ID is required" });
    }
  }

  // Backward compat: legacy gameId/zoneId fill game_id/zone_id entries when
  // the client sent no checkoutData, or a defined field expects them.
  const submittedKeys = new Set(submittedData.map((d) => d.key));
  const hadSubmittedData = submittedData.length > 0;
  const fieldKeys = new Set(checkoutFields.map((f) => f.key));
  const legacyFills = (key: string): boolean =>
    !submittedKeys.has(key) && (!hadSubmittedData || fieldKeys.has(key));
  if (legacyGameIdInput?.trim() && legacyFills("game_id")) {
    submittedData.push({ key: "game_id", label: "Game ID", value: legacyGameIdInput });
  }
  if (legacyZoneIdInput?.trim() && legacyFills("zone_id")) {
    submittedData.push({ key: "zone_id", label: "Zone ID", value: legacyZoneIdInput });
  }

  const dataMap = new Map(submittedData.map((d) => [d.key, d.value.trim()]));

  for (const field of checkoutFields) {
    const val = dataMap.get(field.key) ?? "";
    if (field.required && !val) {
      return res.status(400).json({ error: `${field.label} is required`, field: field.key });
    }
    if (val && field.fieldType === "email" && !/^[^\s@]+@[^\s@]+\.[^\s@]+$/.test(val)) {
      return res
        .status(400)
        .json({ error: `${field.label} must be a valid email address`, field: field.key });
    }
    if (
      val &&
      field.fieldType === "number" &&
      !/^[+-]?(\d+\.?\d*|\.\d+)$/.test(val)
    ) {
      return res
        .status(400)
        .json({ error: `${field.label} must be a number`, field: field.key });
    }
  }

  // Build normalized checkoutData. When fields are defined, unknown keys are
  // dropped and labels come from the field definitions (never the client).
  const fieldByKey = new Map(checkoutFields.map((f) => [f.key, f]));
  const checkoutData: Array<{ key: string; label: string; value: string }> = submittedData
    .filter((d) => d.key && d.value.trim())
    .filter((d) => checkoutFields.length === 0 || fieldByKey.has(d.key))
    .map((d) => ({
      key: d.key,
      label:
        fieldByKey.get(d.key)?.label ??
        (typeof d.label === "string" && d.label ? d.label : d.key),
      value: d.value.trim(),
    }));

  // Resolve catalog name for order record
  let catalogName: string | null = null;
  if (product.catalogId) {
    const cat = await catalogs.findOne({ _id: product.catalogId }, { projection: { name: 1 } });
    catalogName = cat?.name ?? null;
  }

  const baseAmount = variant ? variant.price : effectivePrice(product);
  const tierPct = tierDiscountPct(u.membershipTier);
  const tierDiscount = Math.round((baseAmount * tierPct) / 100);
  const unitFinalAmount = Math.max(0, baseAmount - tierDiscount);
  const totalFinalAmount = unitFinalAmount * quantity;

  const wallet: "KS" = "KS";
  const balanceField = "balanceKS";

  const users = await getCollection<StoreUser>("users");
  const txs = await getCollection<TxDoc>("transactions");
  const promos = await getCollection<PromoDoc>("promos");
  const now = new Date();
  const orderId = new ObjectId();
  const unitPrice = baseAmount;

  // ── Promo code (optional) ───────────────────────────────────────────────────
  // Validate WITH product scope before the transaction: a product/category
  // scoped code (e.g. a giveaway 100%-off coupon) must never validate for a
  // different product. Consumption re-enforces every rule atomically inside
  // the transaction below.
  let validatedPromo: PromoDoc | null = null;
  interface GiveawayClaimDoc {
    _id: ObjectId;
    couponId?: ObjectId | null;
    shopStockReserved?: boolean;
    shopStockConsumed?: boolean;
  }
  let giveawayClaim: GiveawayClaimDoc | null = null;
  const rawPromo = typeof body.promoCode === "string" ? body.promoCode.trim() : "";
  if (rawPromo) {
    const v = await validatePromo(rawPromo, u._id, totalFinalAmount, {
      productId: product._id,
      category: product.category,
    });
    if (!v.valid || !v.promo) {
      return res.status(400).json({ error: v.error || "Invalid promo code" });
    }
    validatedPromo = v.promo;
    // Shop-giveaway coupons are personal 100%-off codes for exactly ONE unit
    // (one unit of stock was reserved at claim time). Mirrors bot
    // OrderService.assertGiveawayCouponQuantity: quantity > 1 would hand out
    // the extra units free.
    const claims = await getCollection<GiveawayClaimDoc>("accountgiveawayclaims");
    giveawayClaim = await claims.findOne({ couponId: validatedPromo._id });
    if (giveawayClaim && quantity !== 1) {
      return res.status(400).json({
        error:
          "Giveaway coupon can only be used for quantity 1. Please order 1 unit with this coupon.",
      });
    }
  }

  // ── Atomic order placement ──────────────────────────────────────────────────
  // Promo consumption, giveaway-reservation claim, stock reservation, wallet
  // debit, order insert and ledger insert run in ONE MongoDB transaction
  // (mirrors bot OrderService.createOrder). Previously these were separate
  // writes with best-effort compensation: a process crash after the debit
  // but before the order insert took the customer's money with no order,
  // and a crash after stock reservation leaked stock. A transaction makes
  // the whole placement all-or-nothing. The shared DB already requires
  // transaction support for the bot's createOrder.
  interface OrderFailure extends Error {
    status?: number;
    body?: Record<string, unknown>;
  }
  const fail = (status: number, body: Record<string, unknown>): OrderFailure =>
    Object.assign(new Error(String(body["error"] ?? "Order failed")), { status, body });

  let placed: {
    payableAmount: number;
    promoDiscount: number;
    promoCodeApplied: string | null;
    balanceAfter: number;
  } | null = null;

  const client = await getClient();
  const session = client.startSession();
  try {
    await session.withTransaction(async () => {
      placed = null;
      let promoDiscount = 0;
      let promoCodeApplied: string | null = null;
      let usedGiveawayReservation = false;

      if (validatedPromo) {
        // Atomic consume — every rule (active, per-user limit, max uses,
        // expiry, min order, restricted user, product/category scope) is
        // enforced in the filter itself so admin edits or races between
        // validate and consume cannot slip through.
        const consumed = await promos.findOneAndUpdate(
          {
            _id: validatedPromo._id,
            isActive: true,
            $and: [
              {
                $or: [
                  { restrictedToUserId: null },
                  { restrictedToUserId: { $exists: false } },
                  { restrictedToUserId: u._id },
                ],
              },
              {
                $or: [
                  // 'all', missing/null, or unknown scope = applies to all
                  // (bot Promo.appliesToProduct semantics).
                  { scopeType: { $nin: ["category", "product"] } },
                  {
                    scopeType: "category",
                    scopeCategories: {
                      $elemMatch: {
                        $regex: `^${escapeRegExp(product.category || "")}$`,
                        $options: "i",
                      },
                    },
                  },
                  { scopeType: "product", scopeProducts: product._id },
                ],
              },
            ],
            $or: [{ expiryDate: null }, { expiryDate: { $gt: now } }],
            $expr: {
              $and: [
                {
                  $or: [
                    { $eq: [{ $ifNull: ["$maxUses", null] }, null] },
                    { $lt: [{ $ifNull: ["$currentUses", 0] }, "$maxUses"] },
                  ],
                },
                { $lte: [{ $ifNull: ["$minOrderAmount", 0] }, totalFinalAmount] },
                // Per-user limit as a count (bot applyPromo), read from the
                // document itself so a lowered limit applies immediately.
                {
                  $lt: [
                    {
                      $size: {
                        $filter: {
                          input: { $ifNull: ["$usedBy", []] },
                          as: "used",
                          cond: { $eq: ["$$used.userId", u._id] },
                        },
                      },
                    },
                    {
                      $cond: [
                        { $gt: [{ $ifNull: ["$perUserLimit", 1] }, 0] },
                        { $ifNull: ["$perUserLimit", 1] },
                        1,
                      ],
                    },
                  ],
                },
              ],
            },
          } as never,
          { $push: { usedBy: { userId: u._id, usedAt: now } }, $inc: { currentUses: 1 } },
          { returnDocument: "after", session }
        );
        if (!consumed) {
          throw fail(409, { error: "Promo code is no longer available" });
        }
        // Recompute the discount from the authoritative post-consume
        // document, not the validation snapshot.
        promoDiscount = Math.max(
          0,
          Math.min(calcPromoDiscount(consumed, totalFinalAmount), totalFinalAmount)
        );
        promoCodeApplied = consumed.code;

        // Consume the giveaway claim-time stock reservation instead of
        // decrementing stock a second time (bot OrderService parity). If
        // the reservation was already consumed, fall through to the normal
        // stock reservation below, exactly like the bot.
        if (giveawayClaim?.shopStockReserved && !giveawayClaim.shopStockConsumed) {
          const claims = await getCollection<GiveawayClaimDoc>("accountgiveawayclaims");
          const claimed = await claims.findOneAndUpdate(
            {
              _id: giveawayClaim._id,
              shopStockReserved: true,
              shopStockConsumed: false,
            },
            { $set: { shopStockConsumed: true } },
            { returnDocument: "after", session }
          );
          usedGiveawayReservation = !!claimed;
        }
      }

      const payableAmount = Math.max(0, totalFinalAmount - promoDiscount);

      // Units of finite stock this order holds. Persisted on the order so
      // cancel/refund paths restore the FULL quantity (previously Mini App
      // orders carried no reservationUnits and bot cancel restored only 1).
      const reservationUnits = variant
        ? core.variantReservationUnits(variant, quantity, usedGiveawayReservation)
        : product.stockCount === -1 || usedGiveawayReservation
          ? 0
          : quantity;
      if (reservationUnits > 0) {
        // Variant stock is decremented atomically on the embedded variant
        // (finite stock only; unlimited/giveaway reserve 0 above). The
        // decrement matches only an active variant with enough stock on an
        // active, purchasable product, so a race or a status flip between
        // validation and here fails the whole transaction with 409.
        const reserved = variant
          ? await (() => {
              const { filter, update } = core.buildVariantStockDecrement(
                product._id,
                variant.variantId,
                reservationUnits
              );
              return products.updateOne(filter as never, update as never, { session });
            })()
          : await products.updateOne(
              {
                _id: product._id,
                isActive: true,
                status: { $nin: ["hidden", "coming_soon", "out_of_stock"] },
                stockCount: { $gte: quantity },
              },
              { $inc: { stockCount: -quantity } },
              { session }
            );
        if (reserved.modifiedCount !== 1) {
          throw fail(409, { error: "Not enough stock for the requested quantity" });
        }
      }

      // Fresh balance inside the transaction for an accurate 402 body.
      const freshUser = await users.findOne({ _id: u._id }, { session });
      const freshBalance = freshUser?.balanceKS ?? u.balanceKS;
      if (freshBalance < payableAmount) {
        throw fail(402, {
          error: "Not enough wallet balance",
          needed: payableAmount,
          balance: freshBalance,
        });
      }

      // Atomic debit: conditional update on balance prevents overspend race.
      const debited = await users.findOneAndUpdate(
        { _id: u._id, [balanceField]: { $gte: payableAmount } },
        { $inc: { [balanceField]: -payableAmount }, $set: { lastActive: now } },
        { returnDocument: "after", session }
      );
      if (!debited) {
        throw fail(402, { error: "Balance changed, please retry" });
      }
      const balanceAfter = debited.balanceKS;
      const balanceBefore = balanceAfter + payableAmount;

      // Legacy gameId/zoneId: extract from checkoutData for backward-compat.
      const legacyGameId = checkoutData.find((d) => d.key === "game_id")?.value
        ?? legacyGameIdInput?.trim()
        ?? null;
      const legacyZoneId = checkoutData.find((d) => d.key === "zone_id")?.value
        ?? legacyZoneIdInput?.trim()
        ?? null;

      const orderDoc: OrderDoc = {
        _id: orderId,
        userId: u._id,
        productId: product._id,
        amount: payableAmount,
        originalAmount: baseAmount * quantity,
        tierDiscount: tierDiscount * quantity,
        tierDiscountPct: tierPct,
        promoCode: promoCodeApplied,
        promoDiscount,
        status: "Pending",
        productType: product.productType,
        gameId: legacyGameId,
        zoneId: legacyZoneId,
        gameName: product.name,
        catalogId: product.catalogId ?? null,
        catalogName,
        quantity,
        unitPrice,
        variantId: variant?.variantId ?? null,
        variantName: variant?.name ?? null,
        reservationUnits,
        reservationReleasedAt: null,
        ...(idempotencyKey ? { idempotencyKey } : {}),
        transactionId: `ORD-${orderId.toString()}`,
        balanceAfter,
        checkoutData,
        timestamp: now,
        notes: "Placed via Mini App",
      };

      await orders.insertOne(orderDoc, { session });
      await txs.insertOne(
        {
          _id: new ObjectId(),
          userId: u._id,
          type: "Purchase",
          wallet,
          amount: -payableAmount,
          balanceBefore,
          balanceAfter,
          txId: `ORD-${orderId.toString()}`,
          status: "Completed",
          paymentMethod: null,
          description: `Order ${orderId.toString()} — ${product.name}${quantity > 1 ? ` x${quantity}` : ""}${promoCodeApplied ? ` (promo ${promoCodeApplied})` : ""}`,
          createdAt: now,
          timestamp: now,
        },
        { session }
      );

      placed = { payableAmount, promoDiscount, promoCodeApplied, balanceAfter };
    });
  } catch (err) {
    const failure = err as OrderFailure & { code?: number };
    // Concurrent duplicate with same Idempotency-Key: the unique index
    // rejected our insert and the transaction aborted (no money moved) —
    // return the winner's order.
    if (failure?.code === 11000 && idempotencyKey) {
      const existing = await orders.findOne({ userId: u._id, idempotencyKey });
      if (existing) {
        return res.status(200).json({
          orderId: existing._id.toString(),
          amount: existing.amount,
          promoDiscount: existing.promoDiscount ?? 0,
          promoCode: existing.promoCode ?? null,
          status: existing.status,
          quantity: existing.quantity ?? 1,
          unitPrice: existing.unitPrice ?? null,
          variantId: existing.variantId ?? null,
          variantName: existing.variantName ?? null,
          balanceAfter: existing.balanceAfter ?? null,
          idempotent: true,
        });
      }
    }
    if (failure?.status && failure?.body) {
      return res.status(failure.status).json(failure.body);
    }
    throw err;
  } finally {
    await session.endSession();
  }

  if (!placed) throw new Error("Order placement did not complete");
  const { payableAmount, promoDiscount, promoCodeApplied, balanceAfter } = placed;

  // Tell the admin about the new order, with the same buttons the bot uses.
  // Best effort: the order is already committed, so a Telegram failure must
  // not turn it into an error. Awaited so serverless does not drop the send.
  const adminId = process.env["ADMIN_ID"];
  if (adminId) {
    const esc = (v: unknown) =>
      String(v).replace(/&/g, "&amp;").replace(/</g, "&lt;").replace(/>/g, "&gt;");
    const id = orderId.toString();
    const text = [
      "🔔 <b>New Order (Mini App)</b>",
      `🆔 Order: <code>${id.slice(-8).toUpperCase()}</code>`,
      `👤 Customer ID: <code>${esc(u.telegramId)}</code>`,
      `📦 Product: <b>${esc(product.name)}</b> × ${quantity}`,
      ...(variant ? [`🧩 Variant: <b>${esc(variant.name)}</b>`] : []),
      ...checkoutData.map((d) => `📋 ${esc(d.label)}: <code>${esc(d.value)}</code>`),
      `✨ Charged: ${Number(payableAmount).toLocaleString("en-US")} KS`,
    ].join("\n");
    try {
      await sendMessage(adminId, text.slice(0, 4000), "HTML", [
        [{ text: "✅ Complete Order", callback_data: `admin_complete:${id}` }],
        [{ text: "❌ Cancel & Refund", callback_data: `admin_cancel_refund:${id}` }],
        [
          { text: "💬 Message User", callback_data: `admin_msg_user:${id}` },
          { text: "⚠️ Warn User", callback_data: `admin_warn_user:${id}` },
        ],
        [{ text: "👁 View Details", callback_data: `admin_order_view:${id}` }],
      ]);
    } catch (err) {
      logger.warn({ err, orderId: id }, "new order admin notification failed");
    }
  } else {
    logger.warn("ADMIN_ID not set; new order admin notification skipped");
  }

  // Touch client only for connection liveness check (no-op if already there).
  void getClient();

  return res.json({
    orderId: orderId.toString(),
    amount: payableAmount,
    promoDiscount,
    promoCode: promoCodeApplied,
    status: "Pending",
    quantity,
    unitPrice,
    variantId: variant?.variantId ?? null,
    variantName: variant?.name ?? null,
    balanceAfter,
  });
});

// ── GET /orders ────────────────────────────────────────────────────────────

router.get("/orders", async (req: Request, res: Response) => {
  const u = asUser(req);
  const orders = await getCollection<OrderDoc>("orders");
  const filter: Filter<OrderDoc> = { userId: u._id };
  const statusQ = req.query["status"];
  const status = typeof statusQ === "string" ? statusQ : "";
  if (["Pending", "Processing", "Success", "Cancelled", "Refunded"].includes(status)) {
    filter.status = status as OrderDoc["status"];
  }

  const docs = await orders
    .find(filter)
    .sort({ timestamp: -1 })
    .limit(50)
    .toArray();

  const productIds = [...new Set(docs.map((o) => o.productId.toString()))]
    .map((s) => new ObjectId(s));
  const products = await getCollection<ProductDoc>("products");
  const pDocs = productIds.length
    ? await products
        .find({ _id: { $in: productIds } }, { projection: { name: 1, category: 1, imageUrl: 1 } })
        .toArray()
    : [];
  const pMap = new Map(pDocs.map((p) => [p._id.toString(), p]));

  res.json({
    orders: docs.map((o) => ({
      id: o._id.toString(),
      shortId: o._id.toString().slice(-6).toUpperCase(),
      productName: pMap.get(o.productId.toString())?.name || o.gameName || "Order",
      productImage: safePublicImageUrl(pMap.get(o.productId.toString())?.imageUrl),
      amount: o.amount,
      status: o.status,
      variantId: o.variantId ?? null,
      variantName: o.variantName ?? null,
      gameId: o.gameId,
      zoneId: o.zoneId,
      timestamp: o.timestamp,
    })),
  });
});

// ── GET /orders/:id ────────────────────────────────────────────────────────

router.get("/orders/:id", async (req: Request, res: Response) => {
  const u = asUser(req);
  const id = safeId(String(req.params["id"] ?? ""));
  if (!id) return res.status(400).json({ error: "Bad order id" });

  const orders = await getCollection<OrderDoc>("orders");
  const o = await orders.findOne({ _id: id, userId: u._id });
  if (!o) return res.status(404).json({ error: "Order not found" });

  const products = await getCollection<ProductDoc>("products");
  const p = await products.findOne({ _id: o.productId });

  return res.json({
    id: o._id.toString(),
    shortId: o._id.toString().slice(-6).toUpperCase(),
    product: p ? publicProduct(p) : null,
    amount: o.amount,
    originalAmount: o.originalAmount,
    tierDiscount: o.tierDiscount,
    status: o.status,
    gameId: o.gameId,
    zoneId: o.zoneId,
    checkoutData: o.checkoutData ?? [],
    quantity: o.quantity ?? 1,
    unitPrice: o.unitPrice ?? null,
    variantId: o.variantId ?? null,
    variantName: o.variantName ?? null,
    // Digital codes / delivery payload, only once the order is delivered.
    deliveredData: o.status === "Success" ? (o.deliveredData ?? null) : null,
    statusHistory: (o.statusHistory ?? []).map((entry) => ({
      status: entry.status,
      at: entry.at,
      note: entry.note ?? null,
    })),
    timestamp: o.timestamp,
    notes: o.notes,
  });
});

// ── GET /wallet ────────────────────────────────────────────────────────────

router.get("/wallet", async (req: Request, res: Response) => {
  const u = asUser(req);
  const txs = await getCollection<TxDoc>("transactions");
  const docs = await txs
    .find({ userId: u._id })
    // Bot transactions use `timestamp`; API-created transactions may also
    // have `createdAt`. Sort by the canonical ledger timestamp first so the
    // wallet never shows an older top-up above a newer purchase.
    .sort({ timestamp: -1, createdAt: -1 })
    .limit(30)
    .toArray();

  res.json({
    balanceKS: u.balanceKS,
    balanceCoin: u.balanceCoin,
    tier: u.membershipTier,
    totalDeposited: u.totalDeposited,
    history: docs.map((t: WithId<TxDoc>) => ({
      id: t._id.toString(),
      type: t.type,
      wallet: t.wallet,
      amount: t.amount,
      status: t.status,
      paymentMethod: t.paymentMethod,
      description: t.description || null,
      at: t.createdAt || t.timestamp || null,
    })),
  });
});

// ── POST /topups ───────────────────────────────────────────────────────────
// multipart/form-data: { amount, paymentMethod, screenshot (file) }
// Forwards screenshot to admin via Bot API (gets a Telegram file_id), then
// creates a Pending Topup transaction matching the bot's own format. Admin
// approval is handled by the existing bot `topup_approve:<txId>` callback.

router.post(
  "/topups",
  upload.single("screenshot"),
  async (req: Request, res: Response) => {
    const u = asUser(req);
    const body = req.body as {
      amount?: string | number;
      paymentMethod?: string;
    };
    const file = req.file;

    const amount = Number(body.amount);
    const methodRaw = String(body.paymentMethod || "").trim();
    const shortCode = shortCodeFor(methodRaw);

    if (!Number.isInteger(amount) || amount < 1000) {
      return res.status(400).json({ error: "Minimum top-up is 1,000 KS" });
    }
    if (amount > 5_000_000) {
      return res
        .status(400)
        .json({ error: "Maximum top-up is 5,000,000 KS. Contact support." });
    }
    if (!["KPAY", "WAVE", "AYA", "CB"].includes(shortCode)) {
      return res.status(400).json({ error: "Invalid payment method" });
    }
    if (!file) {
      return res.status(400).json({ error: "Payment screenshot is required" });
    }

    // Gateway control — block top-ups for gateways the admin has set Offline.
    // Reads the SHARED `systemstatuses` singleton (same as bot enforcement).
    {
      const statusColl = await getCollection<{
        _id: string;
        kpayStatus?: string;
        waveStatus?: string;
        ayaStatus?: string;
        cbStatus?: string;
        gatewayNote?: string | null;
      }>("systemstatuses");
      const st = await statusColl.findOne({ _id: "global" });
      const gwField: Record<string, "kpayStatus" | "waveStatus" | "ayaStatus" | "cbStatus"> = {
        KPAY: "kpayStatus",
        WAVE: "waveStatus",
        AYA: "ayaStatus",
        CB: "cbStatus",
      };
      const gwStatus = st?.[gwField[shortCode]] ?? "Online";
      if (gwStatus === "Offline") {
        return res.status(409).json({
          error:
            st?.gatewayNote ||
            `${shortCode} payments are temporarily unavailable. Please try another method.`,
        });
      }
    }

    const admin = adminChatId();
    if (!admin) {
      logger.error("ADMIN_ID is not configured — cannot forward top-up proof");
      return res
        .status(500)
        .json({ error: "Payment proof routing not configured" });
    }

    const txs = await getCollection<TxDoc>("transactions");

    // Enforce one pending top-up per user at the database level. The partial
    // unique index closes the find-then-insert race between concurrent requests.
    try {
      await txs.createIndex(
        { userId: 1 },
        {
          unique: true,
          partialFilterExpression: { type: "Topup", status: "Pending" },
          name: "uniq_pending_topup_per_user",
        },
      );
    } catch (err) {
      logger.error({ err }, "Could not ensure pending top-up uniqueness index");
      return res.status(503).json({ error: "Top-up service is temporarily unavailable" });
    }

    const pending = await txs.findOne({
      userId: u._id,
      type: "Topup",
      status: "Pending",
    });
    if (pending) {
      return res.status(409).json({
        error:
          "You already have a pending top-up. Wait for it to be processed.",
      });
    }

    // Hash the uploaded bytes BEFORE notifying the admin. This catches repeated
    // Mini App submissions without creating a stale Approve/Reject message.
    const contentHash = crypto.createHash("sha256").update(file.buffer).digest("hex");
    const duplicateByContent = await txs.findOne({ screenshotContentHash: contentHash });
    if (duplicateByContent) {
      const sameUser = duplicateByContent.userId.toString() === u._id.toString();
      return res.status(409).json({
        error: sameUser
          ? "You've already submitted this exact screenshot."
          : "This screenshot was already used.",
      });
    }

    // Reserve the pending transaction BEFORE Telegram side effects. The unique
    // partial index makes this insert the concurrency gate for this user.
    const txIdPreview = await ensureUniqueTxId(txs);
    const reservationId = new ObjectId();
    const reservationNow = new Date();
    try {
      await txs.insertOne({
        _id: reservationId,
        userId: u._id,
        type: "Topup",
        wallet: "KS",
        amount,
        balanceBefore: u.balanceKS,
        balanceAfter: u.balanceKS,
        status: "Pending",
        paymentMethod: shortCode,
        screenshotUrl: null,
        screenshotHash: null,
        screenshotContentHash: contentHash,
        txId: txIdPreview,
        note: "Reserving top-up submission (Mini App)",
        createdAt: reservationNow,
        timestamp: reservationNow,
      });
    } catch (err) {
      if ((err as { code?: number }).code === 11000) {
        return res.status(409).json({
          error: "You already have a pending top-up. Wait for it to be processed.",
        });
      }
      throw err;
    }

    // Forward photo to admin — Telegram returns a stable file_id which is kept
    // for compatibility with the existing bot-side screenshot checks.
    let fileId: string;
    let adminMessageId: number | null = null;
    try {
      const caption =
        `🆕 *Mini App Top-Up Request*\n\n` +
        `👤 User: ${String(u.first_name || u.username || u.telegramId).replace(/([_*`\[\]])/g, "\\$1")} ` +
        `(\`${u.telegramId}\`)\n` +
        `💰 Amount: *${amount.toLocaleString()} KS*\n` +
        `💳 Method: *${shortCode}*\n` +
        `🧾 Ref: \`${txIdPreview}\`\n\n` +
        `_Tap a button below to process._`;

      const sent = await sendPhoto({
        chatId: admin,
        photo: file.buffer,
        filename: file.originalname || "screenshot.jpg",
        contentType: file.mimetype,
        caption,
        parseMode: "Markdown",
        inlineKeyboard: [
          [{ text: "✅ Approve", callback_data: `topup_approve:${txIdPreview}` }],
          [{ text: "❌ Reject", callback_data: `topup_reject:${txIdPreview}` }],
          [
            {
              text: "💬 Ask for Info",
              callback_data: `topup_askinfo:${txIdPreview}`,
            },
          ],
        ],
      });
      fileId = sent.fileId;
      adminMessageId = sent.messageId;

      // Duplicate / fraud check using Telegram's file_id (same logic as bot).
      const hash = md5Hex(fileId);
      const existing = await txs.findOne({
        _id: { $ne: reservationId },
        $or: [{ screenshotUrl: fileId }, { screenshotHash: hash }],
      });
      if (existing) {
        await txs.deleteOne({ _id: reservationId });
        if (adminMessageId != null) await deleteMessage(admin, adminMessageId);
        const sameUser = existing.userId.toString() === u._id.toString();
        return res.status(409).json({
          error: sameUser
            ? "You've already submitted this exact screenshot."
            : "This screenshot was already used. Admin has been notified.",
        });
      }

      const updated = await txs.updateOne(
        { _id: reservationId, status: "Pending" },
        {
          $set: {
            screenshotUrl: fileId,
            screenshotHash: hash,
            screenshotContentHash: contentHash,
            note: "Awaiting admin approval (Mini App)",
          },
        },
      );
      if (updated.modifiedCount !== 1) {
        throw new Error("Top-up reservation disappeared before finalization");
      }

      return res.json({
        requestId: txIdPreview,
        txId: txIdPreview,
        status: "Pending",
        message:
          "Top-up request submitted! An admin will review your screenshot — usually within minutes.",
      });
    } catch (err) {
      await txs.deleteOne({ _id: reservationId }).catch(() => {});
      if (adminMessageId != null) {
        await deleteMessage(admin, adminMessageId).catch(() => {});
      }
      logger.error(
        { err, adminMessageId },
        "Failed to forward top-up screenshot"
      );
      return res
        .status(502)
        .json({ error: "Could not deliver screenshot to admin. Please retry." });
    }
  }
);

// ── GET /payment-methods ───────────────────────────────────────────────────

router.get("/payment-methods", async (_req: Request, res: Response) => {
  type PMDoc = {
    _id: ObjectId;
    name: string;
    shortCode: string;
    accountName: string;
    accountNumber: string;
    emoji?: string;
    isActive: boolean;
    displayOrder?: number;
  };
  const pms = await getCollection<PMDoc>("paymentmethods");
  const statusColl = await getCollection<{
    _id: string;
    kpayStatus?: string;
    waveStatus?: string;
    ayaStatus?: string;
    cbStatus?: string;
    gatewayNote?: string | null;
  }>("systemstatuses");
  const [docs, st] = await Promise.all([
    pms.find({ isActive: true }).sort({ displayOrder: 1, name: 1 }).toArray(),
    statusColl.findOne({ _id: "global" }),
  ]);
  const gwField: Record<string, "kpayStatus" | "waveStatus" | "ayaStatus" | "cbStatus"> = {
    KPAY: "kpayStatus",
    WAVE: "waveStatus",
    AYA: "ayaStatus",
    CB: "cbStatus",
  };
  res.json({
    note: st?.gatewayNote ?? null,
    methods: docs.map((m) => {
      const field = gwField[(m.shortCode || "").toUpperCase()];
      const status = (field ? st?.[field] : undefined) ?? "Online";
      return {
        id: m._id.toString(),
        label: m.name,
        shortCode: m.shortCode,
        emoji: m.emoji || "💳",
        accountName: m.accountName,
        accountNumber: m.accountNumber,
        status,
      };
    }),
  });
});

// ── GET /banners ───────────────────────────────────────────────────────────

router.get("/banners", async (_req: Request, res: Response) => {
  const banners = await getCollection<BannerDoc>("banners");
  const now = new Date();
  // Admin-managed banners only, inside their start/end window. The end
  // window is part of the query so expired banners cannot crowd out live
  // ones from the limit.
  const docs = await banners
    .find({
      isActive: true,
      $and: [
        { $or: [{ startAt: null }, { startAt: { $lte: now } }] },
        { $or: [{ endAt: null }, { endAt: { $gte: now } }] },
      ],
    })
    .sort({ priority: -1, createdAt: -1 })
    .limit(10)
    .toArray();

  res.json({
    banners: docs.map((b) => ({
      id: b._id.toString(),
      title: b.title,
      subtitle: b.subtitle,
      imageUrl: safePublicImageUrl(b.imageUrl),
      targetType: b.targetType,
      targetId: b.targetId,
      buttonText: b.buttonText,
      startAt: b.startAt,
      endAt: b.endAt,
      priority: b.priority,
    })),
  });
});

// ── GET /notifications ─────────────────────────────────────────────────────

router.get("/notifications", async (req: Request, res: Response) => {
  const u = asUser(req);
  const notifs = await getCollection<NotificationDoc>("notifications");
  const requestedLimit = Number(req.query["limit"]);
  const limit = Number.isInteger(requestedLimit)
    ? Math.min(100, Math.max(1, requestedLimit))
    : 50;
  const docs = await notifs
    .find({ telegramId: u.telegramId })
    .sort({ createdAt: -1, _id: -1 })
    .limit(limit + 1)
    .toArray();
  const hasMore = docs.length > limit;
  const page = hasMore ? docs.slice(0, limit) : docs;

  // Count independently from the page limit so the unread badge stays accurate.
  const unreadCount = await notifs.countDocuments({ telegramId: u.telegramId, isRead: false });

  res.json({
    unreadCount,
    hasMore,
    notifications: page.map((n) => ({
      id: n._id.toString(),
      type: n.type,
      title: n.title,
      body: n.body,
      imageUrl: safePublicImageUrl(n.imageUrl),
      targetType: n.targetType,
      targetId: n.targetId,
      isRead: n.isRead,
      at: n.createdAt ?? null,
    })),
  });
});

// ── PATCH /notifications/:id/read ──────────────────────────────────────────

router.patch("/notifications/:id/read", async (req: Request, res: Response) => {
  const u = asUser(req);
  const id = safeId(String(req.params["id"] ?? ""));
  if (!id) { res.status(400).json({ error: "Bad id" }); return; }

  const notifs = await getCollection<NotificationDoc>("notifications");
  const result = await notifs.updateOne(
    { _id: id, telegramId: u.telegramId },
    { $set: { isRead: true, readAt: new Date() } }
  );
  if (!result.matchedCount) {
    res.status(404).json({ error: "Notification not found" });
    return;
  }
  res.json({ ok: true });
});

// ── PATCH /notifications/read-all ─────────────────────────────────────────

router.patch("/notifications/read-all", async (req: Request, res: Response) => {
  const u = asUser(req);
  const notifs = await getCollection<NotificationDoc>("notifications");
  await notifs.updateMany(
    { telegramId: u.telegramId, isRead: false },
    { $set: { isRead: true, readAt: new Date() } }
  );
  res.json({ ok: true });
});

// ── GET /popular ───────────────────────────────────────────────────────────

router.get("/popular", async (_req: Request, res: Response) => {
  const orders = await getCollection("orders");
  const products = await getCollection<ProductDoc>("products");

  // Trending: most completed orders in last 30 days
  const since = new Date(Date.now() - 30 * 24 * 60 * 60 * 1000);
  const topProductIds = await orders
    .aggregate<{ _id: ObjectId; count: number }>([
      { $match: { status: "Success", timestamp: { $gte: since } } },
      { $group: { _id: "$productId", count: { $sum: 1 } } },
      { $sort: { count: -1 } },
      { $limit: 10 },
    ])
    .toArray();

  const ids = topProductIds.map((r) => r._id).filter(Boolean);
  const popularDocs = ids.length
    ? await products
        .find({ _id: { $in: ids }, isActive: true, status: { $ne: "hidden" } })
        .toArray()
    : [];

  // Preserve order
  const idStrOrder = ids.map((i) => i.toString());
  popularDocs.sort(
    (a, b) => idStrOrder.indexOf(a._id.toString()) - idStrOrder.indexOf(b._id.toString())
  );

  // Recently purchased: latest successful orders (last 7 days, unique products)
  const recentSince = new Date(Date.now() - 7 * 24 * 60 * 60 * 1000);
  const recentProductIds = await orders
    .aggregate<{ _id: ObjectId }>([
      { $match: { status: "Success", timestamp: { $gte: recentSince } } },
      { $group: { _id: "$productId" } },
      { $limit: 10 },
    ])
    .toArray();

  const recentIds = recentProductIds.map((r) => r._id).filter(Boolean);
  const recentDocs = recentIds.length
    ? await products
        .find({ _id: { $in: recentIds }, isActive: true, status: { $ne: "hidden" } })
        .toArray()
    : [];

  res.json({
    popular: popularDocs.map(publicProduct),
    recent: recentDocs.map(publicProduct),
  });
});

// ── GET /feature-gates ─────────────────────────────────────────────────────

const GATED_FEATURES = [
  "referral",
  "tier",
  "mental_coin",
  "mc_exchange",
  "lucky_spin",
  "leaderboard",
  "achievements",
  "daily_missions",
  "weekly_missions",
  "yearly_rewards",
] as const;

router.get("/feature-gates", async (_req: Request, res: Response) => {
  const statusColl = await getCollection<SystemStatusDoc>("systemstatuses");
  const users = await getCollection("users");

  const [status, totalUsers] = await Promise.all([
    statusColl.findOne({ _id: "global" }),
    users.countDocuments({}),
  ]);

  const gateEnabled = status?.featureGateEnabled ?? true;
  const target = status?.unlockTargetUsers ?? 500;
  const unlocked = status?.manuallyUnlockedFeatures ?? [];
  const locked = status?.manuallyLockedFeatures ?? [];

  const allUnlocked = !gateEnabled || totalUsers >= target;

  const gates: Record<string, boolean> = {};
  for (const f of GATED_FEATURES) {
    if (locked.includes(f)) {
      gates[f] = false;
    } else if (unlocked.includes(f)) {
      gates[f] = true;
    } else {
      gates[f] = allUnlocked;
    }
  }

  res.json({
    totalUsers,
    unlockTarget: target,
    allUnlocked,
    gates,
  });
});

// ── GET /mc/config ─────────────────────────────────────────────────────────

router.get("/mc/config", async (_req: Request, res: Response) => {
  const statusColl = await getCollection<SystemStatusDoc>("systemstatuses");
  const status = await statusColl.findOne({ _id: "global" });
  res.json({
    enabled: status?.mcRedeemEnabled ?? false,
    exchangeRate: status?.mcExchangeRate ?? 1,
    minRedeem: status?.mcMinRedeem ?? 500,
    maxDiscountPct: status?.mcMaxDiscountPct ?? 20,
  });
});

// ── POST /mc/exchange ──────────────────────────────────────────────────────
// body: { mcAmount } — returns maxDiscount (KS) user would get

router.post("/mc/exchange", async (req: Request, res: Response) => {
  const u = asUser(req);
  const body = req.body as { mcAmount?: number };
  const mcAmount = Math.floor(Number(body.mcAmount) || 0);

  if (mcAmount <= 0) {
    return res.status(400).json({ error: "Invalid MC amount" });
  }

  const statusColl = await getCollection<SystemStatusDoc>("systemstatuses");
  const status = await statusColl.findOne({ _id: "global" });

  if (!status?.mcRedeemEnabled) {
    return res.status(403).json({ error: "MC Exchange is not enabled" });
  }
  const minRedeem = status.mcMinRedeem ?? 500;
  const exchangeRate = status.mcExchangeRate ?? 1;

  if (mcAmount < minRedeem) {
    return res.status(400).json({ error: `Minimum MC to redeem is ${minRedeem}` });
  }
  if (u.balanceCoin < mcAmount) {
    return res.status(400).json({ error: "Insufficient Mental Coins" });
  }

  const ksDiscount = Math.floor(mcAmount * exchangeRate);
  return res.json({ mcAmount, ksDiscount, exchangeRate });
});

export default router;
