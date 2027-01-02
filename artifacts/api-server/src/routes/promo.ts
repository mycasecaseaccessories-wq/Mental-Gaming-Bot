import { Router, type IRouter, type Request, type Response } from "express";
import { ObjectId } from "mongodb";
import { telegramAuth, type StoreUser } from "../middlewares/telegramAuth";
import { getCollection } from "../lib/mongodb";
import { validatePromo, type PromoProductScope } from "../lib/promo";

const router: IRouter = Router();
router.use(telegramAuth);

// ── POST /promo/validate ────────────────────────────────────────────────────
// body: { code: string, amount?: number, productId?: string }
// Previews a promo code's discount without consuming it. Consumption happens
// atomically at order placement (see POST /orders in store.ts). When
// productId is supplied, product/category scope is enforced in the preview
// too, so a scoped code never previews as valid for the wrong product.
router.post("/promo/validate", async (req: Request, res: Response) => {
  const u = req.storeUser as StoreUser;
  const body = req.body as { code?: string; amount?: number; productId?: string };
  const code = typeof body.code === "string" ? body.code.trim() : "";
  if (!code) {
    res.status(400).json({ error: "Promo code required" });
    return;
  }
  const amount = Number(body.amount) || 0;
  let scope: PromoProductScope | null = null;
  if (body.productId !== undefined) {
    if (typeof body.productId !== "string" || !ObjectId.isValid(body.productId)) {
      res.status(400).json({ error: "Bad product id" });
      return;
    }
    const products = await getCollection<{ _id: ObjectId; category: string }>("products");
    const product = await products.findOne(
      { _id: new ObjectId(body.productId) },
      { projection: { category: 1 } }
    );
    if (!product) {
      res.status(404).json({ error: "Product not found" });
      return;
    }
    scope = { productId: product._id, category: product.category };
  }
  const result = await validatePromo(code, u._id, amount, scope);
  if (!result.valid || !result.promo) {
    res.status(400).json({ error: result.error || "Invalid promo code" });
    return;
  }
  const p = result.promo;
  res.json({
    code: p.code,
    discountType: p.discountType,
    value: p.value,
    discount: result.discount ?? 0,
    minOrderAmount: p.minOrderAmount || 0,
    description: p.description || "",
  });
});

export default router;
