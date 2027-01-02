// Phase 3 Admin Product Management API (backend only, no UI).
// Mounted in admin.ts behind telegramAuth + adminAuth + MANAGER role, so
// cost/supplier-cost fields below are MANAGER+ only and never reach public
// or portal responses. Public product contract (store.ts) is unchanged.
import { Router, type IRouter, type Request, type Response } from "express";
import { ObjectId } from "mongodb";
import { randomUUID } from "node:crypto";
import * as core from "../../../../lib/product-core/index.js";
import { getCollection } from "../lib/mongodb";
import { logger } from "../lib/logger";
import { writeAdminAudit } from "../lib/audit";

const router: IRouter = Router();
const toId = (v: string) => new ObjectId(v);
const HEX24 = /^[a-f0-9]{24}$/i;

function paramId(req: Request, name = "id"): ObjectId {
  const v = String(req.params[name] ?? "");
  if (!HEX24.test(v)) throw Object.assign(new Error(`Invalid ${name}`), { status: 400 });
  return new ObjectId(v);
}
const notFound = (what: string) => Object.assign(new Error(`${what} not found`), { status: 404 });
const conflict = (msg: string) => Object.assign(new Error(msg), { status: 409 });
const bad = (msg: string) => Object.assign(new Error(msg), { status: 400 });
const actor = (req: Request) => req.tgUser!.id;
const body = (req: Request): Record<string, any> =>
  req.body && typeof req.body === "object" && !Array.isArray(req.body) ? req.body : {};

function handle(fn: (req: Request, res: Response) => Promise<unknown>) {
  return async (req: Request, res: Response): Promise<void> => {
    try {
      const out = await fn(req, res);
      if (out !== undefined && !res.headersSent) res.json(out);
    } catch (err) {
      const status = (err as { status?: number }).status;
      if (status) { res.status(status).json({ error: (err as Error).message }); return; }
      if ((err as { code?: number }).code === 11000) {
        res.status(409).json({ error: "Duplicate value (sku, category name or supplier mapping already exists)" });
        return;
      }
      logger.error({ err }, "admin product management error");
      res.status(500).json({ error: "Internal error" });
    }
  };
}

const cols = async () => ({
  products: await getCollection<any>("products"),
  catalogs: await getCollection<any>("catalogs"),
  suppliers: await getCollection<any>("suppliers"),
  mappings: await getCollection<any>("supplierproducts"),
  pricingRules: await getCollection<any>("pricingrules"),
  priceHistories: await getCollection<any>("pricehistories"),
  auditLogs: await getCollection<any>("auditlogs"),
});

async function recordPriceHistory(productId: ObjectId, field: string, oldPrice: unknown, newPrice: unknown, req: Request, source = "admin_product_management") {
  if (oldPrice === newPrice) return;
  try {
    const { priceHistories } = await cols();
    await priceHistories.insertOne({ productId, field, oldPrice: oldPrice ?? null, newPrice: newPrice ?? null, source, actor: String(actor(req)), createdAt: new Date() });
  } catch (err) { logger.error({ err }, "price history write failed"); }
}

// Resolve + validate catalog / supplier / mapping references for a product
// write. `merged` is the would-be product state (existing + patch).
async function validateProductRefs(merged: Record<string, any>, productId: ObjectId | null) {
  const { catalogs, suppliers, mappings } = await cols();
  if (merged.catalogId) {
    const catalog = await catalogs.findOne({ _id: toId(merged.catalogId) });
    if (!catalog) throw bad("Catalog not found");
    if (catalog.isActive === false) throw bad("Select an active catalog");
    merged.category = catalog.name;
  }
  const supplier = merged.supplierId ? await suppliers.findOne({ _id: toId(merged.supplierId) }) : null;
  if (merged.supplierId && !supplier) throw bad("Supplier not found");
  const mapping = merged.supplierMappingId ? await mappings.findOne({ _id: toId(merged.supplierMappingId) }) : null;
  if (merged.supplierMappingId && !mapping) throw bad("Supplier mapping not found");
  core.validateSourceRequirements({
    productSource: merged.productSource ?? "OWN",
    supplier, mapping, productId: productId ? String(productId) : null,
  });
  return { supplier, mapping };
}

async function assertSkuFree(sku: string | null | undefined, exceptId: ObjectId | null) {
  if (!sku) return;
  const { products } = await cols();
  const clash = await products.findOne({ sku: { $regex: `^${sku.replace(/[.*+?^${}()|[\]\\]/g, "\\$&")}$`, $options: "i" } });
  if (clash && String(clash._id) !== String(exceptId ?? "")) throw conflict(`Sku "${sku}" already exists`);
}

// ── Dashboard (real counts) ─────────────────────────────────────────────────
router.get("/dashboard", handle(async () => {
  const { products, catalogs, suppliers, mappings } = await cols();
  const own = { $or: [{ productSource: "OWN" }, { productSource: { $exists: false } }, { productSource: null }] };
  const flagCounts: Record<string, number> = {};
  const [total, game, digital, unclassified, ownCount, apiCount, manualCount,
    active, hidden, outOfStockStatus, comingSoon, stockZero, unlimited, lowStock,
    withVariants, missingSku, missingImage, categories, activeCategories,
    supplierTotal, supplierActive, mappingActive] = await Promise.all([
    products.countDocuments({}),
    products.countDocuments({ productClass: "GAME" }),
    products.countDocuments({ productClass: "DIGITAL" }),
    products.countDocuments({ productClass: { $in: [null, undefined] } }),
    products.countDocuments(own),
    products.countDocuments({ productSource: "API" }),
    products.countDocuments({ productSource: "MANUAL_SUPPLIER" }),
    products.countDocuments({ status: "active" }),
    products.countDocuments({ $or: [{ status: "hidden" }, { isActive: false }] }),
    products.countDocuments({ status: "out_of_stock" }),
    products.countDocuments({ status: "coming_soon" }),
    products.countDocuments({ stockCount: 0 }),
    products.countDocuments({ stockCount: -1 }),
    products.countDocuments({ $expr: { $and: [{ $gt: ["$stockCount", 0] }, { $lte: ["$stockCount", { $ifNull: ["$stockWarningThreshold", 5] }] }] } }),
    products.countDocuments({ "variants.0": { $exists: true } }),
    products.countDocuments({ $or: [{ sku: { $in: [null, undefined] } }, { sku: "" }] }),
    products.countDocuments({ $or: [{ imageUrl: { $in: [null, undefined] } }, { imageUrl: "" }] }),
    catalogs.countDocuments({}),
    catalogs.countDocuments({ isActive: { $ne: false } }),
    suppliers.countDocuments({}),
    suppliers.countDocuments({ status: "ACTIVE" }),
    mappings.countDocuments({ status: "ACTIVE" }),
  ]);
  for (const f of core.MERCHANDISING_FLAGS) flagCounts[f] = await products.countDocuments({ [f]: true });
  return {
    products: { total, byClass: { GAME: game, DIGITAL: digital, unclassified },
      bySource: { OWN: ownCount, API: apiCount, MANUAL_SUPPLIER: manualCount },
      byStatus: { active, hidden, out_of_stock: outOfStockStatus, coming_soon: comingSoon },
      stock: { out: stockZero, low: lowStock, unlimited }, withVariants, missingSku, missingImage, flags: flagCounts },
    categories: { total: categories, active: activeCategories },
    suppliers: { total: supplierTotal, active: supplierActive },
    mappings: { active: mappingActive },
  };
}));

// ── Library list: search / filters / sorting / pagination ───────────────────
router.get("/products", handle(async (req) => {
  const query = Object.fromEntries(Object.entries(req.query).map(([k, v]) => [k, String(v ?? "")]));
  const { products, suppliers, mappings } = await cols();
  // Search also matches supplier names and mapping external ids/skus.
  let extraIds: ObjectId[] = [];
  const search = (query["search"] ?? "").trim().slice(0, 120);
  if (search) {
    const rx = { $regex: search.replace(/[.*+?^${}()|[\]\\]/g, "\\$&"), $options: "i" };
    const [maps, sups] = await Promise.all([
      mappings.find({ $or: [{ externalProductId: rx }, { externalSku: rx }, { supplierProductName: rx }] }).limit(200).toArray(),
      suppliers.find({ $or: [{ name: rx }, { code: rx }] }).limit(50).toArray(),
    ]);
    const ids = new Set<string>(maps.map((m: any) => String(m.productId)));
    if (sups.length) {
      const supMaps = await mappings.find({ supplierId: { $in: sups.map((s: any) => s._id) } }).limit(500).toArray();
      for (const m of supMaps) ids.add(String(m.productId));
      const direct = await products.find({ supplierId: { $in: sups.map((s: any) => s._id) } }).limit(500).toArray();
      for (const p of direct) ids.add(String(p._id));
    }
    extraIds = [...ids].filter((i) => HEX24.test(i)).map(toId);
  }
  const { filter, sort, page, limit } = core.buildProductListQuery(query, { extraIds, toId });
  const [docs, total] = await Promise.all([
    products.find(filter).sort(sort).skip((page - 1) * limit).limit(limit).toArray(),
    products.countDocuments(filter),
  ]);
  return {
    items: docs.map((p: any) => core.adminProductView(p, { includeCost: true })),
    total, page, limit, pages: Math.max(1, Math.ceil(total / limit)),
  };
}));

router.get("/products/:id", handle(async (req) => {
  const { products, mappings } = await cols();
  const product = await products.findOne({ _id: paramId(req) });
  if (!product) throw notFound("Product");
  const maps = await mappings.find({ productId: product._id }).limit(100).toArray();
  return { ...core.adminProductView(product, { includeCost: true }), mappings: maps.map(core.mappingView) };
}));

// ── Create / edit ───────────────────────────────────────────────────────────
// API-sourced create takes an inline `supplierMapping` object (a mapping
// cannot exist before its product); the mapping is created with the product
// and the product is rolled back if mapping creation fails.
router.post("/products", handle(async (req) => {
  const raw = body(req);
  const inlineMapping = raw["supplierMapping"];
  delete raw["supplierMapping"];
  const fields = core.parseProductAdminFields(raw, { partial: false });
  if (!fields.name) throw bad("name is required");
  if (fields.finalPrice === undefined || fields.finalPrice === null) throw bad("finalPrice is required");
  if (!fields.category && !fields.catalogId) throw bad("category or catalogId is required");
  fields.region = fields.region || "Global";
  await assertSkuFree(fields.sku, null);
  const { products, suppliers } = await cols();

  if (fields.productSource === "API" && !fields.supplierMappingId) {
    if (!fields.supplierId) throw bad("API product requires a supplier");
    if (!inlineMapping || typeof inlineMapping !== "object") throw bad("API product requires a supplierMapping");
    const supplier = await suppliers.findOne({ _id: toId(fields.supplierId) });
    if (!supplier) throw bad("Supplier not found");
    // Validate supplier side before inserting anything.
    core.validateSourceRequirements({ productSource: "API", supplier, mapping: { status: "ACTIVE", supplierId: supplier._id, productId: "pending" } });
    await validateProductRefs({ ...fields, productSource: "OWN" }, null); // catalog check
    const doc = toProductDoc(fields);
    const inserted = await products.insertOne(doc);
    try {
      const mapping: any = await core.createMapping(await cols(), { ...inlineMapping, productId: String(inserted.insertedId), supplierId: fields.supplierId }, toId);
      await products.updateOne({ _id: inserted.insertedId }, { $set: { supplierMappingId: toId(mapping.id) } });
      await writeAdminAudit(actor(req), "CREATE_PRODUCT", String(inserted.insertedId), "Product",
        { name: fields.name, productSource: "API", supplierId: fields.supplierId, mappingId: mapping.id });
      return { ok: true, id: String(inserted.insertedId), supplierMappingId: mapping.id };
    } catch (err) {
      await products.deleteOne({ _id: inserted.insertedId }); // rollback, no orphan product
      throw err;
    }
  }

  await validateProductRefs(fields, null);
  const inserted = await products.insertOne(toProductDoc(fields));
  await writeAdminAudit(actor(req), "CREATE_PRODUCT", String(inserted.insertedId), "Product",
    { name: fields.name, productSource: fields.productSource, sku: fields.sku });
  return { ok: true, id: String(inserted.insertedId) };
}));

function toProductDoc(fields: Record<string, any>) {
  const now = new Date();
  return {
    ...fields,
    catalogId: fields.catalogId ? toId(fields.catalogId) : null,
    supplierId: fields.supplierId ? toId(fields.supplierId) : null,
    supplierMappingId: fields.supplierMappingId ? toId(fields.supplierMappingId) : null,
    // Satisfy the bot Mongoose model's required legacy fields.
    baseCurrency: "MMK",
    baseCost: fields.costPrice ?? 0,
    quantity: 1,
    profitMode: "percentage", profitMargin: 0, pricingMode: "Manual",
    isActive: fields.status !== "hidden" && fields.isActive !== false,
    flashSaleStart: null, flashSaleEnd: null, flashSaleNotified: false,
    createdAt: now, updatedAt: now,
  };
}

router.patch("/products/:id", handle(async (req) => {
  const id = paramId(req);
  const patch = core.parseProductAdminFields(body(req), { partial: true });
  if (!Object.keys(patch).length) throw bad("No fields to update");
  const { products } = await cols();
  const before = await products.findOne({ _id: id });
  if (!before) throw notFound("Product");
  const merged = {
    ...before, ...patch,
    supplierId: patch.supplierId !== undefined ? patch.supplierId : (before.supplierId ? String(before.supplierId) : null),
    supplierMappingId: patch.supplierMappingId !== undefined ? patch.supplierMappingId : (before.supplierMappingId ? String(before.supplierMappingId) : null),
    catalogId: patch.catalogId !== undefined ? patch.catalogId : (before.catalogId ? String(before.catalogId) : null),
    productSource: patch.productSource ?? core.resolveProductSource(before),
  };
  await validateProductRefs(merged, id);
  if (patch.sku !== undefined) await assertSkuFree(patch.sku, id);
  const set: Record<string, any> = { ...patch, updatedAt: new Date() };
  if (merged.category !== before.category) set.category = merged.category;
  for (const k of ["catalogId", "supplierId", "supplierMappingId"]) {
    if (set[k] !== undefined) set[k] = set[k] ? toId(set[k]) : null;
  }
  if (set.status === "hidden") set.isActive = false;
  if (set.status === "active" && set.isActive === undefined) set.isActive = true;
  await products.updateOne({ _id: id }, { $set: set });
  await recordPriceHistory(id, "finalPrice", before.finalPrice, set.finalPrice ?? before.finalPrice, req);
  await recordPriceHistory(id, "flashSalePrice", before.flashSalePrice ?? null, set.flashSalePrice !== undefined ? set.flashSalePrice : (before.flashSalePrice ?? null), req);
  await writeAdminAudit(actor(req), "UPDATE_PRODUCT", String(id), "Product", { fields: Object.keys(patch) });
  const after = await products.findOne({ _id: id });
  return core.adminProductView(after, { includeCost: true });
}));

// Stock / availability (internal vs supplier kept separate).
router.post("/products/:id/stock", handle(async (req) => {
  const id = paramId(req);
  const { set, warnings } = core.parseStockUpdate(body(req));
  const { products } = await cols();
  const before = await products.findOne({ _id: id });
  if (!before) throw notFound("Product");
  const update: Record<string, any> = { ...set, updatedAt: new Date() };
  if (update.status === "hidden") update.isActive = false;
  if (update.status === "active") update.isActive = true;
  await products.updateOne({ _id: id }, { $set: update });
  await writeAdminAudit(actor(req), "UPDATE_PRODUCT_STOCK", String(id), "Product",
    { from: { stockCount: before.stockCount, status: before.status ?? null }, to: set });
  return { ok: true, warnings };
}));

// ── Pricing: rule read/apply + history ──────────────────────────────────────
// Saving a rule or changing supplier cost never changes finalPrice; only an
// explicit apply (confirm:true) does, and it writes price history.
router.get("/products/:id/pricing-rule", handle(async (req) => {
  const { pricingRules } = await cols();
  const rule = await pricingRules.findOne({ productId: paramId(req) });
  return { rule: rule ? { mode: rule.mode, fixedPrice: rule.fixedPrice ?? null, percent: rule.percent ?? null, amount: rule.amount ?? null, updatedAt: rule.updatedAt ?? null } : null };
}));
router.put("/products/:id/pricing-rule", handle(async (req) => {
  const id = paramId(req);
  const { products, pricingRules } = await cols();
  if (!(await products.findOne({ _id: id }))) throw notFound("Product");
  const rule = core.parsePricingRule(body(req));
  await pricingRules.replaceOne({ productId: id }, { productId: id, ...rule, updatedBy: actor(req), updatedAt: new Date() }, { upsert: true });
  await writeAdminAudit(actor(req), "UPDATE_PRICING_RULE", String(id), "PricingRule", { mode: rule.mode });
  return { rule };
}));
router.post("/products/:id/apply-price", handle(async (req) => {
  const id = paramId(req);
  const raw = body(req);
  if (raw["confirm"] !== true) throw bad("confirm:true is required to apply a price");
  const { products, mappings, pricingRules } = await cols();
  const product = await products.findOne({ _id: id });
  if (!product) throw notFound("Product");
  const rule = await pricingRules.findOne({ productId: id });
  if (!rule) throw notFound("Pricing rule");
  let price: number;
  let mappingId: string | null = null;
  if (rule.mode === "FIXED") {
    price = core.calculatePrice(rule);
  } else {
    mappingId = String(raw["mappingId"] ?? (product.supplierMappingId ? String(product.supplierMappingId) : ""));
    if (!HEX24.test(mappingId)) throw bad("mappingId is required for cost-based pricing");
    const mapping = await mappings.findOne({ _id: toId(mappingId), productId: id });
    if (!mapping) throw notFound("Mapping");
    const rate = mapping.supplierCurrency === "MMK" ? null
      : await (await getCollection<any>("currencies")).findOne({ currencyCode: mapping.supplierCurrency });
    price = core.calculatePrice(rule, { cost: mapping.supplierCost, currency: mapping.supplierCurrency, rateToMMK: rate?.rateToMMK });
  }
  await products.updateOne({ _id: id }, { $set: { finalPrice: price, updatedAt: new Date() } });
  await recordPriceHistory(id, "finalPrice", product.finalPrice, price, req, "pricing_rule_apply");
  await writeAdminAudit(actor(req), "APPLY_PRICING_RULE", String(id), "Product", { mode: rule.mode, mappingId, oldPrice: product.finalPrice, newPrice: price });
  return { ok: true, price, previousPrice: product.finalPrice };
}));
router.get("/products/:id/price-history", handle(async (req) => {
  const { priceHistories } = await cols();
  const items = await priceHistories.find({ productId: paramId(req) }).sort({ createdAt: -1 }).limit(100).toArray();
  return { items: items.map((h: any) => ({ id: String(h._id), field: h.field, oldPrice: h.oldPrice ?? null, newPrice: h.newPrice ?? null, source: h.source ?? null, actor: h.actor ?? null, createdAt: h.createdAt ?? null })) };
}));

// ── Variants ────────────────────────────────────────────────────────────────
async function mutateVariants(req: Request, change: (product: any) => any[], action: string, details: Record<string, unknown>) {
  const id = paramId(req);
  const { products, mappings } = await cols();
  const product = await products.findOne({ _id: id });
  if (!product) throw notFound("Product");
  const variants = change(product);
  // A variant supplier mapping must belong to this product.
  for (const v of variants) {
    if (v.supplierMappingId) {
      const m = await mappings.findOne({ _id: toId(String(v.supplierMappingId)) });
      if (!m) throw bad("Variant supplier mapping not found");
      if (String(m.productId) !== String(id)) throw conflict("Variant mapping does not belong to this product");
    }
  }
  const stored = variants.map((v) => ({ ...v, supplierMappingId: v.supplierMappingId ? toId(String(v.supplierMappingId)) : null }));
  await products.updateOne({ _id: id }, { $set: { variants: stored, updatedAt: new Date() } });
  await writeAdminAudit(actor(req), action, String(id), "Product", details);
  return { items: variants.map((v) => core.variantView(v, { includeCost: true })) };
}
router.get("/products/:id/variants", handle(async (req) => {
  const { products } = await cols();
  const product = await products.findOne({ _id: paramId(req) });
  if (!product) throw notFound("Product");
  return { items: (product.variants ?? []).map((v: any) => core.variantView(v, { includeCost: true })) };
}));
router.post("/products/:id/variants", handle(async (req) => {
  const variant = core.parseVariant(body(req), { partial: false });
  variant.variantId = variant.variantId ?? `var_${randomUUID().replace(/-/g, "").slice(0, 16)}`;
  return mutateVariants(req, (p) => core.applyVariantChange(p.variants ?? [], { type: "add", variant }),
    "CREATE_PRODUCT_VARIANT", { variantId: variant.variantId, name: variant.name });
}));
router.patch("/products/:id/variants/:variantId", handle(async (req) => {
  const variantId = String(req.params["variantId"] ?? "");
  const patch = core.parseVariant(body(req), { partial: true });
  return mutateVariants(req, (p) => core.applyVariantChange(p.variants ?? [], { type: "update", variantId, patch }),
    "UPDATE_PRODUCT_VARIANT", { variantId, fields: Object.keys(patch) });
}));
router.delete("/products/:id/variants/:variantId", handle(async (req) => {
  const variantId = String(req.params["variantId"] ?? "");
  return mutateVariants(req, (p) => core.applyVariantChange(p.variants ?? [], { type: "remove", variantId }),
    "DELETE_PRODUCT_VARIANT", { variantId });
}));

// ── Categories (catalogs) ───────────────────────────────────────────────────
async function categoryCounts(catalogs: any, products: any, docs: any[]) {
  const counts = new Map<string, number>();
  for (const c of docs) {
    counts.set(String(c._id), await products.countDocuments({
      $or: [{ catalogId: c._id }, { catalogId: { $in: [null, undefined] }, category: c.name }],
    }));
  }
  return counts;
}
router.get("/categories", handle(async () => {
  const { catalogs, products } = await cols();
  const docs = await catalogs.find({}).sort({ sortOrder: 1, name: 1 }).limit(500).toArray();
  const counts = await categoryCounts(catalogs, products, docs);
  return { items: docs.map((c: any) => core.categoryView(c, counts.get(String(c._id)) ?? 0)) };
}));
async function assertCategoryNameFree(name: string, exceptId: ObjectId | null) {
  const { catalogs } = await cols();
  const clash = await catalogs.findOne({ name: { $regex: `^${name.replace(/[.*+?^${}()|[\]\\]/g, "\\$&")}$`, $options: "i" } });
  if (clash && String(clash._id) !== String(exceptId ?? "")) throw conflict(`Category "${name}" already exists`);
}
async function assertParentValid(categoryId: string | null, parentId: string | null | undefined) {
  if (!parentId) return;
  const { catalogs } = await cols();
  const all = await catalogs.find({}).limit(1000).toArray();
  if (!all.some((c: any) => String(c._id) === parentId)) throw bad("Parent category not found");
  if (categoryId && core.wouldCreateCycle(all, categoryId, parentId)) throw conflict("Parent category would create a cycle");
}
router.post("/categories", handle(async (req) => {
  const fields = core.parseCategoryFields(body(req), { partial: false });
  await assertCategoryNameFree(fields.name, null);
  await assertParentValid(null, fields.parentCategory);
  const { catalogs } = await cols();
  const now = new Date();
  const inserted = await catalogs.insertOne({
    ...fields,
    parentCategory: fields.parentCategory ? toId(fields.parentCategory) : null,
    checkoutFields: [], defaultDeliveryNotes: "", createdAt: now, updatedAt: now,
  });
  await writeAdminAudit(actor(req), "CREATE_CATEGORY", String(inserted.insertedId), "Catalog", { name: fields.name });
  return { ok: true, id: String(inserted.insertedId) };
}));
router.patch("/categories/:id", handle(async (req) => {
  const id = paramId(req);
  const patch = core.parseCategoryFields(body(req), { partial: true });
  if (!Object.keys(patch).length) throw bad("No fields to update");
  const { catalogs, products } = await cols();
  const before = await catalogs.findOne({ _id: id });
  if (!before) throw notFound("Category");
  if (patch.name) await assertCategoryNameFree(patch.name, id);
  if (patch.parentCategory !== undefined) await assertParentValid(String(id), patch.parentCategory);
  const set: Record<string, any> = { ...patch, updatedAt: new Date() };
  if (set.parentCategory !== undefined) set.parentCategory = set.parentCategory ? toId(set.parentCategory) : null;
  await catalogs.updateOne({ _id: id }, { $set: set });
  // Keep the denormalized product.category in sync on rename.
  if (patch.name && patch.name !== before.name) {
    await products.updateMany({ catalogId: id }, { $set: { category: patch.name } });
  }
  await writeAdminAudit(actor(req), "UPDATE_CATEGORY", String(id), "Catalog", { fields: Object.keys(patch) });
  const after = await catalogs.findOne({ _id: id });
  return core.categoryView(after);
}));
for (const [path, isActive, action] of [["hide", false, "HIDE_CATEGORY"], ["activate", true, "ACTIVATE_CATEGORY"]] as const) {
  router.post(`/categories/:id/${path}`, handle(async (req) => {
    const id = paramId(req);
    const { catalogs } = await cols();
    const r = await catalogs.updateOne({ _id: id }, { $set: { isActive, updatedAt: new Date() } });
    if (!r.matchedCount) throw notFound("Category");
    await writeAdminAudit(actor(req), action, String(id), "Catalog", {});
    return { ok: true, isActive };
  }));
}
router.post("/categories/:id/move-products", handle(async (req) => {
  const id = paramId(req);
  const raw = body(req);
  core.assertNoSecretFields(raw);
  if (!Array.isArray(raw["productIds"]) || !raw["productIds"].length || raw["productIds"].length > 200) {
    throw bad("productIds must be an array of 1-200 ids");
  }
  const ids = raw["productIds"].map((v: unknown) => {
    if (typeof v !== "string" || !HEX24.test(v)) throw bad("Invalid product id");
    return toId(v);
  });
  const { catalogs, products } = await cols();
  const catalog = await catalogs.findOne({ _id: id });
  if (!catalog) throw notFound("Category");
  const r = await products.updateMany({ _id: { $in: ids } }, { $set: { catalogId: id, category: catalog.name, updatedAt: new Date() } });
  await writeAdminAudit(actor(req), "MOVE_PRODUCTS_TO_CATEGORY", String(id), "Catalog", { requested: ids.length, moved: r.modifiedCount });
  return { ok: true, moved: r.modifiedCount, requested: ids.length };
}));
router.delete("/categories/:id", handle(async (req) => {
  const id = paramId(req);
  const { catalogs, products } = await cols();
  const catalog = await catalogs.findOne({ _id: id });
  if (!catalog) throw notFound("Category");
  const [children, productCount] = await Promise.all([
    catalogs.countDocuments({ parentCategory: id }),
    products.countDocuments({ $or: [{ catalogId: id }, { catalogId: { $in: [null, undefined] }, category: catalog.name }] }),
  ]);
  if (children || productCount) throw conflict(`Category still has ${children} subcategories and ${productCount} products; hide it or move them first`);
  await catalogs.deleteOne({ _id: id });
  await writeAdminAudit(actor(req), "DELETE_CATEGORY", String(id), "Catalog", { name: catalog.name });
  return { ok: true };
}));

// ── Bulk ordering + merchandising flags ─────────────────────────────────────
router.post("/ordering/bulk", handle(async (req) => {
  const items = core.parseBulkOrdering(body(req));
  const { products } = await cols();
  let updated = 0;
  const missing: string[] = [];
  for (const item of items) {
    const r = await products.updateOne({ _id: toId(item.id) }, { $set: { ...item.set, updatedAt: new Date() } });
    if (r.matchedCount) updated++; else missing.push(item.id);
  }
  await writeAdminAudit(actor(req), "BULK_PRODUCT_ORDERING", null, "Product", { requested: items.length, updated, missing: missing.length });
  return { ok: true, updated, missing };
}));

// ── CSV export (MANAGER+ route; cost included, credentials never) ───────────
router.get("/export/:kind", handle(async (req, res) => {
  const kind = String(req.params["kind"] ?? "");
  const { products, catalogs } = await cols();
  let csv: string;
  if (kind === "products.csv") {
    const docs = await products.find({}).sort({ sortOrder: 1, name: 1 }).limit(5000).toArray();
    const columns = [...core.IMPORT_COLUMNS, "supplierId", "supplierMappingId", "catalogId",
      ...core.MERCHANDISING_FLAGS, "variantCount"];
    csv = core.toCsv(docs.map((p: any) => ({
      ...core.adminProductView(p, { includeCost: true }),
      productSource: core.resolveProductSource(p),
      variantCount: (p.variants ?? []).length,
    })), columns);
  } else if (kind === "categories.csv") {
    const docs = await catalogs.find({}).sort({ sortOrder: 1, name: 1 }).limit(1000).toArray();
    const counts = await categoryCounts(catalogs, products, docs);
    csv = core.toCsv(docs.map((c: any) => core.categoryView(c, counts.get(String(c._id)) ?? 0)),
      ["id", "name", "parentCategoryId", "productClass", "icon", "emoji", "description", "imageUrl", "sortOrder", "isActive", "productCount"]);
  } else if (kind === "variants.csv") {
    const docs = await products.find({ "variants.0": { $exists: true } }).limit(5000).toArray();
    const rows: Record<string, unknown>[] = [];
    for (const p of docs) for (const v of p.variants ?? []) {
      rows.push({ productId: String(p._id), productName: p.name, productSku: p.sku ?? "", ...core.variantView(v, { includeCost: true }) });
    }
    csv = core.toCsv(rows, ["productId", "productName", "productSku", "variantId", "name", "sku", "price",
      "originalPrice", "costPrice", "stockCount", "status", "sortOrder", "supplierMappingId"]);
  } else throw notFound("Export");
  await writeAdminAudit(actor(req), "EXPORT_CSV", null, "Product", { kind });
  res.setHeader("Content-Type", "text/csv; charset=utf-8");
  res.setHeader("Content-Disposition", `attachment; filename="${kind}"`);
  res.send(csv);
  return undefined;
}));

// ── CSV import: dry-run preview, then validated apply ───────────────────────
// No silent overwrite: create-only by default; upsert updates only rows with
// a matching existing id. Supplier-sourced rows are rejected (use the API).
async function importPlan(req: Request) {
  const raw = body(req);
  core.assertNoSecretFields(raw);
  const parsed = core.parseCsv(raw["csv"]);
  const { products } = await cols();
  const existing = await products.find({}, { projection: { _id: 1, sku: 1 } }).limit(10000).toArray();
  return core.planProductImport(parsed, existing, { mode: raw["mode"] ?? "create-only" });
}
router.post("/import/products/preview", handle(async (req) => {
  const plan = await importPlan(req);
  return { mode: plan.mode, summary: plan.summary, errors: plan.errors,
    creates: plan.creates.map((c: any) => ({ rowNumber: c.rowNumber, name: c.fields.name, sku: c.fields.sku ?? null })),
    updates: plan.updates.map((u: any) => ({ rowNumber: u.rowNumber, id: u.id, fields: Object.keys(u.fields) })) };
}));
router.post("/import/products/apply", handle(async (req) => {
  const raw = body(req);
  if (raw["confirm"] !== true) throw bad("confirm:true is required to apply an import");
  const plan = await importPlan(req);
  const { products } = await cols();
  const applied: Record<string, unknown>[] = [];
  const failed: Record<string, unknown>[] = [...plan.errors];
  for (const c of plan.creates) {
    try {
      const fields = { ...c.fields, region: c.fields.region || "Global" };
      const inserted = await products.insertOne(toProductDoc(fields));
      applied.push({ rowNumber: c.rowNumber, action: "created", id: String(inserted.insertedId) });
    } catch (err) { failed.push({ rowNumber: c.rowNumber, error: (err as Error).message }); }
  }
  for (const u of plan.updates) {
    try {
      const before = await products.findOne({ _id: toId(u.id) });
      if (!before) throw notFound("Product");
      const set = { ...u.fields, updatedAt: new Date() };
      delete set.variants;
      await products.updateOne({ _id: toId(u.id) }, { $set: set });
      await recordPriceHistory(toId(u.id), "finalPrice", before.finalPrice, set.finalPrice ?? before.finalPrice, req, "csv_import");
      applied.push({ rowNumber: u.rowNumber, action: "updated", id: u.id });
    } catch (err) { failed.push({ rowNumber: u.rowNumber, error: (err as Error).message }); }
  }
  await writeAdminAudit(actor(req), "IMPORT_PRODUCTS_CSV", null, "Product",
    { mode: plan.mode, applied: applied.length, failed: failed.length });
  return { ok: failed.length === 0, applied, failed };
}));

// ── Activity log (product-management actions) ───────────────────────────────
router.get("/activity", handle(async (req) => {
  const { auditLogs } = await cols();
  const filter: Record<string, unknown> = {};
  const targetId = String(req.query["targetId"] ?? "").trim();
  const action = String(req.query["action"] ?? "").trim();
  if (targetId) filter["targetId"] = targetId.slice(0, 64);
  if (action) filter["action"] = action.slice(0, 64);
  else filter["targetType"] = { $in: ["Product", "Catalog", "Supplier", "SupplierMapping", "PricingRule"] };
  const pageRaw = Number(req.query["page"] ?? 1);
  const page = Number.isSafeInteger(pageRaw) && pageRaw > 0 ? pageRaw : 1;
  const limit = 50;
  const [docs, total] = await Promise.all([
    auditLogs.find(filter).sort({ timestamp: -1 }).skip((page - 1) * limit).limit(limit).toArray(),
    auditLogs.countDocuments(filter),
  ]);
  return {
    items: docs.map((d: any) => ({
      id: String(d._id), adminId: d.adminId, action: d.action, targetId: d.targetId ?? null,
      targetType: d.targetType ?? null, details: core.sanitizeAuditDetails(d.details ?? {}),
      timestamp: d.timestamp ?? null,
    })),
    total, page, pages: Math.max(1, Math.ceil(total / limit)),
  };
}));

export default router;
