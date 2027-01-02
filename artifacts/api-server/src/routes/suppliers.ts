// Admin-only supplier registry, product mappings and pricing rules.
// Mounted behind telegramAuth + adminAuth + MANAGER role (see admin.ts).
import { Router, type IRouter, type Request, type Response } from "express";
import { ObjectId } from "mongodb";
import * as core from "../../../../lib/product-core/index.js";
import { getCollection } from "../lib/mongodb";
import { logger } from "../lib/logger";
import { writeAdminAudit } from "../lib/audit";

const router: IRouter = Router();
const toId = (v: string) => new ObjectId(v);
const paramId = (req: Request): ObjectId => {
  const v = String(req.params["id"] ?? "");
  if (!/^[a-f0-9]{24}$/i.test(v)) throw Object.assign(new Error("Invalid id"), { status: 400 });
  return new ObjectId(v);
};

let indexes: Promise<unknown> | null = null;
function ensureIndexes(): Promise<unknown> {
  indexes ??= (async () => {
    const s = await getCollection("suppliers");
    await s.createIndex({ code: 1 }, { unique: true });
    const m = await getCollection("supplierproducts");
    await m.createIndex({ supplierId: 1, externalProductId: 1, externalSku: 1 }, { unique: true });
    await m.createIndex({ productId: 1 });
    await (await getCollection("pricingrules")).createIndex({ productId: 1 }, { unique: true });
  })().catch((err) => { indexes = null; throw err; });
  return indexes;
}
const repos = async () => ({
  products: await getCollection<any>("products"),
  suppliers: await getCollection<any>("suppliers"),
  mappings: await getCollection<any>("supplierproducts"),
});

function handle(fn: (req: Request) => Promise<unknown>) {
  return async (req: Request, res: Response): Promise<void> => {
    try {
      await ensureIndexes();
      res.json(await fn(req));
    } catch (err) {
      const status = (err as { status?: number }).status;
      if (status) { res.status(status).json({ error: (err as Error).message }); return; }
      logger.error({ err }, "supplier admin error");
      res.status(500).json({ error: "Internal error" });
    }
  };
}
const notFound = (what: string) => Object.assign(new Error(`${what} not found`), { status: 404 });

// Supplier view + mapped-product count. credentialRef is never returned
// (only hasCredentialRef); secret fields are rejected by product-core.
async function supplierWithCount(supplier: any) {
  const { mappings } = await repos();
  const [mappedCount, activeMappingCount] = await Promise.all([
    mappings.countDocuments({ supplierId: supplier._id }),
    mappings.countDocuments({ supplierId: supplier._id, status: "ACTIVE" }),
  ]);
  return { ...(core.supplierView(supplier) as Record<string, unknown>), mappedCount, activeMappingCount };
}
router.get("/suppliers", handle(async () => {
  const { suppliers } = await repos();
  const docs = await suppliers.find({}).sort({ name: 1 }).limit(200).toArray();
  return { items: await Promise.all(docs.map(supplierWithCount)) };
}));
router.get("/suppliers/:id", handle(async (req) => {
  const { suppliers } = await repos();
  const supplier = await suppliers.findOne({ _id: paramId(req) });
  if (!supplier) throw notFound("Supplier");
  return supplierWithCount(supplier);
}));
router.post("/suppliers", handle(async (req) => {
  const created: any = await core.createSupplier((await repos()).suppliers, req.body ?? {});
  await writeAdminAudit(req.tgUser!.id, "CREATE_SUPPLIER", created.supplierId, "Supplier", { code: created.code, supplierType: created.supplierType });
  return created;
}));
router.patch("/suppliers/:id", handle(async (req) => {
  const id = paramId(req);
  const updated: any = await core.updateSupplier((await repos()).suppliers, id, req.body ?? {});
  await writeAdminAudit(req.tgUser!.id, "UPDATE_SUPPLIER", String(id), "Supplier", { fields: Object.keys(req.body ?? {}) });
  return updated;
}));
for (const [path, status, action] of [["activate", "ACTIVE", "ACTIVATE_SUPPLIER"], ["disable", "DISABLED", "DISABLE_SUPPLIER"]] as const) {
  router.post(`/suppliers/:id/${path}`, handle(async (req) => {
    const id = paramId(req);
    const updated: any = await core.updateSupplier((await repos()).suppliers, id, { status });
    await writeAdminAudit(req.tgUser!.id, action, String(id), "Supplier", { status });
    return updated;
  }));
}

router.get("/products/:id/mappings", handle(async (req) => {
  const { mappings } = await repos();
  return { items: (await mappings.find({ productId: paramId(req) }).limit(100).toArray()).map(core.mappingView) };
}));
router.get("/supplier-mappings", handle(async (req) => {
  const { mappings } = await repos();
  const filter: Record<string, unknown> = {};
  const supplierId = String(req.query["supplierId"] ?? "");
  const productId = String(req.query["productId"] ?? "");
  const status = String(req.query["status"] ?? "");
  if (supplierId) { if (!/^[a-f0-9]{24}$/i.test(supplierId)) throw Object.assign(new Error("Invalid supplierId"), { status: 400 }); filter["supplierId"] = toId(supplierId); }
  if (productId) { if (!/^[a-f0-9]{24}$/i.test(productId)) throw Object.assign(new Error("Invalid productId"), { status: 400 }); filter["productId"] = toId(productId); }
  if (status) { if (!["ACTIVE", "INACTIVE"].includes(status)) throw Object.assign(new Error("Invalid status"), { status: 400 }); filter["status"] = status; }
  const pageRaw = Number(req.query["page"] ?? 1);
  const page = Number.isSafeInteger(pageRaw) && pageRaw > 0 ? pageRaw : 1;
  const limit = 50;
  const [docs, total] = await Promise.all([
    mappings.find(filter).sort({ createdAt: -1 }).skip((page - 1) * limit).limit(limit).toArray(),
    mappings.countDocuments(filter),
  ]);
  return { items: docs.map(core.mappingView), total, page, pages: Math.max(1, Math.ceil(total / limit)) };
}));
// Duplicate check before create: same supplier + external id + sku.
router.get("/supplier-mappings/check-duplicate", handle(async (req) => {
  const supplierId = String(req.query["supplierId"] ?? "");
  const externalProductId = String(req.query["externalProductId"] ?? "").trim();
  const externalSku = String(req.query["externalSku"] ?? "").trim();
  if (!/^[a-f0-9]{24}$/i.test(supplierId) || !externalProductId) {
    throw Object.assign(new Error("supplierId and externalProductId are required"), { status: 400 });
  }
  const { mappings } = await repos();
  const existing = await mappings.findOne({ supplierId: toId(supplierId), externalProductId, externalSku });
  return { duplicate: Boolean(existing), mapping: existing ? core.mappingView(existing) : null };
}));
router.get("/supplier-mappings/:id", handle(async (req) => {
  const { mappings } = await repos();
  const mapping = await mappings.findOne({ _id: paramId(req) });
  if (!mapping) throw notFound("Mapping");
  return core.mappingView(mapping);
}));
router.post("/supplier-mappings", handle(async (req) => {
  const created: any = await core.createMapping(await repos(), req.body ?? {}, toId);
  await writeAdminAudit(req.tgUser!.id, "CREATE_SUPPLIER_MAPPING", created.id, "SupplierMapping",
    { productId: created.productId, supplierId: created.supplierId, externalProductId: created.externalProductId });
  return created;
}));
// Changing supplier cost here never changes the product selling price;
// price changes require the explicit apply-price endpoint.
router.patch("/supplier-mappings/:id", handle(async (req) => {
  const id = paramId(req);
  const updated: any = await core.updateMapping(await repos(), id, req.body ?? {});
  await writeAdminAudit(req.tgUser!.id, "UPDATE_SUPPLIER_MAPPING", String(id), "SupplierMapping", { fields: Object.keys(req.body ?? {}) });
  return updated;
}));
router.post("/supplier-mappings/:id/disable", handle(async (req) => {
  const id = paramId(req);
  const updated: any = await core.updateMapping(await repos(), id, { status: "INACTIVE" });
  await writeAdminAudit(req.tgUser!.id, "DISABLE_SUPPLIER_MAPPING", String(id), "SupplierMapping", {});
  return updated;
}));

router.get("/products/:id/availability", handle(async (req) => {
  const r = await repos();
  const product = await r.products.findOne({ _id: paramId(req) });
  if (!product) throw notFound("Product");
  const maps = await r.mappings.find({ productId: product._id }).toArray();
  const sup = await r.suppliers.find({ _id: { $in: maps.map((m) => m.supplierId) } }).toArray();
  return core.resolveAvailability(product, maps, new Map(sup.map((s) => [String(s._id), s])));
}));

// Saves a rule. It never changes the product's selling price.
router.put("/products/:id/pricing-rule", handle(async (req) => {
  const productId = paramId(req);
  const { products } = await repos();
  if (!(await products.findOne({ _id: productId }))) throw notFound("Product");
  const rule = core.parsePricingRule(req.body);
  await (await getCollection("pricingrules")).replaceOne(
    { productId },
    { productId, ...rule, updatedBy: req.tgUser!.id, updatedAt: new Date() },
    { upsert: true },
  );
  await writeAdminAudit(req.tgUser!.id, "UPDATE_PRICING_RULE", String(productId), "PricingRule", { mode: rule.mode });
  return { rule };
}));

// Preview from the saved rule and one mapping's cost. Read-only.
router.get("/products/:id/price-preview", handle(async (req) => {
  const productId = paramId(req);
  const rule = await (await getCollection<any>("pricingrules")).findOne({ productId });
  if (!rule) throw notFound("Pricing rule");
  if (rule.mode === "FIXED") return { price: core.calculatePrice(rule) };
  const mappingId = String(req.query["mappingId"] ?? "");
  if (!/^[a-f0-9]{24}$/i.test(mappingId)) throw Object.assign(new Error("mappingId is required"), { status: 400 });
  const { mappings } = await repos();
  const m = await mappings.findOne({ _id: toId(mappingId), productId });
  if (!m) throw notFound("Mapping");
  const rate = m.supplierCurrency === "MMK" ? null
    : await (await getCollection<any>("currencies")).findOne({ currencyCode: m.supplierCurrency });
  return { price: core.calculatePrice(rule, { cost: m.supplierCost, currency: m.supplierCurrency, rateToMMK: rate?.rateToMMK }) };
}));

export default router;
