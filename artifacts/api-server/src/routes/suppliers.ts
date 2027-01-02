// Admin-only supplier registry, product mappings and pricing rules.
// Mounted behind telegramAuth + adminAuth + MANAGER role (see admin.ts).
import { Router, type IRouter, type Request, type Response } from "express";
import { ObjectId } from "mongodb";
import * as core from "../../../../lib/product-core/index.js";
import { getCollection } from "../lib/mongodb";
import { logger } from "../lib/logger";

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

router.get("/suppliers", handle(async () => {
  const { suppliers } = await repos();
  return { items: (await suppliers.find({}).sort({ name: 1 }).limit(200).toArray()).map(core.supplierView) };
}));
router.post("/suppliers", handle(async (req) => core.createSupplier((await repos()).suppliers, req.body ?? {})));
router.patch("/suppliers/:id", handle(async (req) => core.updateSupplier((await repos()).suppliers, paramId(req), req.body ?? {})));

router.get("/products/:id/mappings", handle(async (req) => {
  const { mappings } = await repos();
  return { items: (await mappings.find({ productId: paramId(req) }).limit(100).toArray()).map(core.mappingView) };
}));
router.post("/supplier-mappings", handle(async (req) => core.createMapping(await repos(), req.body ?? {}, toId)));
router.patch("/supplier-mappings/:id", handle(async (req) => core.updateMapping(await repos(), paramId(req), req.body ?? {})));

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
