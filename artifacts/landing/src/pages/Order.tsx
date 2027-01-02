import { useState, useEffect, useRef } from "react";
import { useLocation, useRoute, useSearch, Link } from "wouter";
import { useQuery, useMutation, useQueryClient } from "@tanstack/react-query";
import { Wallet as WalletIcon, Check, Plus, Minus, Tag, X } from "lucide-react";
import { Layout } from "@/components/Layout";
import { Glass } from "@/components/Glass";
import { Skeleton } from "@/components/EmptyState";
import { ErrorRetry, ProductImage, productAvailability } from "@/components/shop";
import { api, ApiError, type Product, type ProductDetail, type Me, type CheckoutField, type PromoPreview, type SavedAddress } from "@/lib/api";
import { ks, cn } from "@/lib/format";
import { haptic } from "@/lib/telegram";

function resolveFields(product: Product): CheckoutField[] {
  if (product.checkoutFields !== null) {
    return [...product.checkoutFields].sort(
      (a, b) => (a.sortOrder ?? 0) - (b.sortOrder ?? 0)
    );
  }
  if (product.productType === "DirectTopup") {
    return [
      { key: "game_id", label: "Game ID", fieldType: "text", required: true, placeholder: "Your in-game ID" },
    ];
  }
  return [];
}

export default function OrderPage() {
  const [, params] = useRoute<{ id: string }>("/order/:id");
  const [, navigate] = useLocation();
  const search = useSearch();
  const id = params?.id || "";
  const searchParams = new URLSearchParams(search);
  const reorderFrom = searchParams.get("reorderFrom");
  const variantIdParam = searchParams.get("variantId");
  const qc = useQueryClient();

  const pQ = useQuery({
    queryKey: ["product", id],
    queryFn: () => api.get<ProductDetail>(`/products/${encodeURIComponent(id)}`),
    enabled: !!id,
  });
  const meQ = useQuery({ queryKey: ["me"], queryFn: () => api.get<Me>("/me") });
  const previousOrderQ = useQuery({
    queryKey: ["order", reorderFrom, "reorder-source"],
    queryFn: () => api.get<import("@/lib/api").OrderDetail>(`/orders/${reorderFrom}`),
    enabled: !!reorderFrom,
  });
  const addrQ = useQuery({
    queryKey: ["addresses"],
    queryFn: () => api.get<{ addresses: SavedAddress[] }>("/addresses"),
  });

  const [fieldValues, setFieldValues] = useState<Record<string, string>>({});
  const [saveForNext, setSaveForNext] = useState(false);
  const [quantity, setQuantity] = useState(1);
  // One idempotency key per checkout attempt; reused on retry so a timed-out
  // purchase cannot double-charge.
  const idempotencyKey = useRef(crypto.randomUUID());
  const submittingRef = useRef(false);
  const [err, setErr] = useState<string | null>(null);
  const [promoInput, setPromoInput] = useState("");
  const [appliedPromo, setAppliedPromo] = useState<PromoPreview | null>(null);
  const [promoErr, setPromoErr] = useState<string | null>(null);
  const [promoLoading, setPromoLoading] = useState(false);

  // Phase 5 variant checkout: the selected variant comes from ?variantId=
  // (product detail), or is preselected from the source order on reorder.
  // A product with variants cannot be ordered as the main product — a
  // missing/invalid/unavailable variant blocks confirmation below.
  const productVariants = pQ.data?.variants ?? [];
  const hasVariants = productVariants.length > 0;
  const reorderVariantPending = !!reorderFrom && !variantIdParam && previousOrderQ.isLoading;
  const selectedVariantId = variantIdParam ?? previousOrderQ.data?.variantId ?? null;
  const selectedVariant = selectedVariantId
    ? productVariants.find((v) => v.variantId === selectedVariantId) ?? null
    : null;
  const variantError: string | null = !pQ.data || reorderVariantPending
    ? null
    : selectedVariantId && !selectedVariant
      ? "The selected variant is no longer available. Go back and choose another variant."
      : selectedVariant && !selectedVariant.inStock
        ? selectedVariant.status === "coming_soon"
          ? `Variant "${selectedVariant.name}" is coming soon and can't be ordered yet.`
          : `Variant "${selectedVariant.name}" is out of stock. Go back and choose another variant.`
        : hasVariants && !selectedVariantId
          ? "Please choose a variant on the product page before ordering."
          : null;

  // Respect product maxQuantity, and a finite variant stock when selected.
  const maxQty = pQ.data?.maxQuantity ?? 10;
  const baseMax = maxQty === 1 ? 1 : maxQty === 0 || maxQty == null ? 10 : Math.min(10, maxQty);
  const effectiveMax =
    selectedVariant && selectedVariant.stockCount > 0
      ? Math.max(1, Math.min(baseMax, selectedVariant.stockCount))
      : baseMax;

  // Clamp quantity if the variant stock cap shrinks it (e.g. reorder).
  useEffect(() => {
    setQuantity((q) => Math.min(q, effectiveMax));
  }, [effectiveMax]);

  useEffect(() => {
    if (pQ.data) {
      const fields = resolveFields(pQ.data);
      const init: Record<string, string> = {};
      fields.forEach((f) => { init[f.key] = ""; });
      setFieldValues(init);
      setQuantity(1);
      setAppliedPromo(null);
      setPromoInput("");
      setPromoErr(null);
    }
  }, [pQ.data?.id]);

  useEffect(() => {
    const source = previousOrderQ.data;
    if (!source || !pQ.data || source.product?.id !== pQ.data.id) return;
    const saved = Object.fromEntries(
      (source.checkoutData ?? []).map((entry) => [entry.key, entry.value]),
    );
    if (!Object.keys(saved).length && source.gameId) {
      saved.game_id = source.gameId;
      if (source.zoneId) saved.zone_id = source.zoneId;
    }
    setFieldValues((current) =>
      Object.values(current).some((value) => value.trim()) ? current : { ...current, ...saved },
    );
    setQuantity(Math.max(1, Math.min(effectiveMax, source.quantity ?? 1)));
  }, [previousOrderQ.data?.id, pQ.data?.id, effectiveMax]);

  const mutation = useMutation({
    mutationFn: () => {
      const fields = pQ.data ? resolveFields(pQ.data) : [];
      const checkoutData = fields.map((f) => ({
        key: f.key,
        label: f.label,
        value: (fieldValues[f.key] ?? "").trim(),
      }));
      // Recompute total so we only send a promo that still meets its min order.
      const uPrice = selectedVariant ? selectedVariant.price : pQ.data?.effectivePrice ?? 0;
      const tOff = Math.round((uPrice * (meQ.data?.tierDiscountPct ?? 0)) / 100);
      const tot = Math.max(0, uPrice - tOff) * quantity;
      const sendPromo =
        appliedPromo && tot >= appliedPromo.minOrderAmount ? appliedPromo.code : undefined;
      return api.post<{ orderId: string; amount: number; status: string }>("/orders", {
        productId: id,
        ...(selectedVariant ? { variantId: selectedVariant.variantId } : {}),
        checkoutData,
        quantity,
        paymentMethod: "wallet",
        ...(sendPromo ? { promoCode: sendPromo } : {}),
      }, { "Idempotency-Key": idempotencyKey.current });
    },
    onSuccess: (data) => {
      haptic("success");
      // Optionally remember the game ID for faster checkout next time.
      const gid = (fieldValues["game_id"] ?? "").trim();
      if (saveForNext && gid) {
        const zid = (fieldValues["zone_id"] ?? "").trim();
        api
          .post("/addresses", {
            gameName: pQ.data?.category || pQ.data?.name || "Game",
            gameId: gid,
            ...(zid ? { zoneId: zid } : {}),
          })
          .then(() => qc.invalidateQueries({ queryKey: ["addresses"] }))
          .catch(() => {});
      }
      qc.invalidateQueries({ queryKey: ["me"] });
      qc.invalidateQueries({ queryKey: ["orders"] });
      qc.invalidateQueries({ queryKey: ["wallet"] });
      navigate(`/orders/${data.orderId}?placed=1`);
    },
    onError: (e: unknown) => {
      submittingRef.current = false;
      haptic("error");
      setErr(e instanceof ApiError ? e.message : "Order failed");
    },
  });

  if (pQ.isLoading || meQ.isLoading) {
    return (
      <Layout title="Checkout" showBack showNav={false}>
        <div className="mx-auto max-w-2xl space-y-3 pt-3">
          <Skeleton className="h-24" />
          <Skeleton className="h-40" />
          <Skeleton className="h-24" />
        </div>
      </Layout>
    );
  }
  if (!pQ.data || !meQ.data) {
    return (
      <Layout title="Checkout" showBack showNav={false}>
        <div className="mx-auto max-w-2xl pt-3">
          <ErrorRetry
            title="Checkout unavailable"
            hint="Couldn't load this product or your wallet. Check your connection and try again."
            onRetry={() => { pQ.refetch(); meQ.refetch(); }}
            retrying={pQ.isFetching || meQ.isFetching}
          />
        </div>
      </Layout>
    );
  }

  const fields = resolveFields(pQ.data);
  const hasGameIdField = fields.some((f) => f.key === "game_id");
  const savedAddrs = addrQ.data?.addresses ?? [];
  const tierPct = meQ.data.tierDiscountPct;
  const unitPrice = selectedVariant ? selectedVariant.price : pQ.data.effectivePrice;
  const tierOff = Math.round((unitPrice * tierPct) / 100);
  const unitTotal = Math.max(0, unitPrice - tierOff);
  const total = unitTotal * quantity;
  const promoValid = appliedPromo ? total >= appliedPromo.minOrderAmount : false;
  const promoOff = appliedPromo && promoValid
    ? Math.min(
        appliedPromo.discountType === "Flat"
          ? appliedPromo.value
          : Math.floor((appliedPromo.value / 100) * total),
        total
      )
    : 0;
  const grandTotal = Math.max(0, total - promoOff);
  const enough = meQ.data.balanceKS >= grandTotal;

  const applyPromo = async () => {
    const code = promoInput.trim().toUpperCase();
    if (!code) return;
    setPromoErr(null);
    setPromoLoading(true);
    try {
      const preview = await api.post<PromoPreview>("/promo/validate", { code, amount: total });
      setAppliedPromo(preview);
      haptic("success");
    } catch (e) {
      setAppliedPromo(null);
      setPromoErr(e instanceof ApiError ? e.message : "Invalid promo code");
      haptic("error");
    } finally {
      setPromoLoading(false);
    }
  };

  const availability = productAvailability(pQ.data);
  // Product-level status blocks everything; main-product stockCount 0 does
  // not block a selected in-stock variant (mirrors POST /orders).
  const productBlocked =
    pQ.data.status === "coming_soon" ||
    pQ.data.status === "out_of_stock" ||
    pQ.data.status === "hidden";
  const canBuy = selectedVariant
    ? !productBlocked && selectedVariant.inStock
    : availability === "in_stock";
  const fieldsOk = fields.every((f) => {
    const value = (fieldValues[f.key] ?? "").trim();
    if (f.required && value.length === 0) return false;
    if (value && f.fieldType === "email" && !/^[^\s@]+@[^\s@]+\.[^\s@]+$/.test(value)) return false;
    return true;
  });

  return (
    <Layout title="Checkout" showBack showNav={false}>
      <div className="space-y-4 pb-32">
        {/* Product summary */}
        <Glass className="p-4 flex items-center gap-3">
          <ProductImage
            src={selectedVariant?.imageUrl ?? pQ.data.imageUrl}
            alt={pQ.data.name}
            emoji={pQ.data.emoji}
            className="h-16 w-16 shrink-0 rounded-xl text-2xl"
          />
          <div className="flex-1 min-w-0">
            <div className="text-xs text-muted-foreground">{pQ.data.category}</div>
            <div className="font-semibold truncate">{pQ.data.name}</div>
            {selectedVariant && (
              <div className="text-xs font-medium text-primary truncate">
                Variant: {selectedVariant.name}
              </div>
            )}
            <div className="text-sm font-bold mt-0.5">
              {ks(unitPrice)}
              {selectedVariant
                ? selectedVariant.originalPrice &&
                  selectedVariant.originalPrice > selectedVariant.price && (
                    <span className="ml-2 text-xs font-normal text-muted-foreground line-through">
                      {ks(selectedVariant.originalPrice)}
                    </span>
                  )
                : pQ.data.originalPrice && pQ.data.originalPrice > pQ.data.effectivePrice && (
                    <span className="ml-2 text-xs font-normal text-muted-foreground line-through">
                      {ks(pQ.data.originalPrice)}
                    </span>
                  )}
            </div>
          </div>
        </Glass>

        {productBlocked && (
          <Glass className="p-4 text-sm text-rose-300">
            {pQ.data.status === "coming_soon"
              ? "This product is coming soon and can't be ordered yet."
              : "This product is out of stock and can't be ordered right now."}
          </Glass>
        )}
        {!productBlocked && !selectedVariant && !hasVariants && !canBuy && (
          <Glass className="p-4 text-sm text-rose-300">
            This product is out of stock and can't be ordered right now.
          </Glass>
        )}
        {reorderVariantPending && (
          <Glass className="p-4 text-sm text-muted-foreground">
            Loading your previous order…
          </Glass>
        )}
        {variantError && (
          <Glass className="p-4 text-sm text-rose-300">
            {variantError}{" "}
            <Link href={`/product/${pQ.data.id}`} className="font-semibold text-primary">
              Choose a variant →
            </Link>
          </Glass>
        )}

        {/* Quantity picker */}
        {effectiveMax !== 1 && (
          <Glass className="p-4">
            <div className="text-xs font-medium text-muted-foreground mb-3">
              Quantity{effectiveMax < 10 ? ` (max ${effectiveMax})` : ""}
            </div>
            <div className="flex items-center gap-4">
              <button
                onClick={() => { haptic("selection"); setQuantity((q) => Math.max(1, q - 1)); }}
                disabled={quantity <= 1}
                className="pressable h-9 w-9 rounded-full glass border border-white/10 flex items-center justify-center disabled:opacity-30"
              >
                <Minus className="h-4 w-4" />
              </button>
              <span className="text-xl font-bold w-8 text-center">{quantity}</span>
              <button
                onClick={() => { haptic("selection"); setQuantity((q) => Math.min(effectiveMax, q + 1)); }}
                disabled={quantity >= effectiveMax}
                className="pressable h-9 w-9 rounded-full glass border border-white/10 flex items-center justify-center disabled:opacity-30"
              >
                <Plus className="h-4 w-4" />
              </button>
              {quantity > 1 && (
                <span className="text-xs text-muted-foreground ml-2">
                  {ks(unitPrice)} × {quantity}
                </span>
              )}
            </div>
          </Glass>
        )}

        {/* Saved game IDs quick-pick */}
        {hasGameIdField && savedAddrs.length > 0 && (
          <Glass className="p-4">
            <div className="text-xs font-medium text-muted-foreground mb-2">Saved IDs</div>
            <div className="flex gap-2 overflow-x-auto pb-1 -mx-1 px-1">
              {savedAddrs.map((a) => (
                <button
                  key={a.id}
                  onClick={() => {
                    haptic("selection");
                    setFieldValues((v) => ({
                      ...v,
                      game_id: a.gameId,
                      ...(a.zoneId && "zone_id" in v ? { zone_id: a.zoneId } : {}),
                    }));
                  }}
                  className="pressable flex-shrink-0 px-3 py-2 rounded-xl glass border border-white/10 text-left"
                  data-testid={`chip-address-${a.id}`}
                >
                  <div className="text-xs font-semibold truncate max-w-[150px]">
                    {a.nickname && a.nickname !== a.gameId ? a.nickname : a.gameName}
                  </div>
                  <div className="text-[10px] text-muted-foreground truncate max-w-[150px]">
                    {a.gameId}
                    {a.zoneId ? ` · ${a.zoneId}` : ""}
                  </div>
                </button>
              ))}
            </div>
          </Glass>
        )}

        {/* Dynamic checkout fields */}
        {fields.length > 0 && (
          <Glass className="p-4 space-y-3">
            {fields.map((field) => (
              <div key={field.key}>
                <label className="text-xs font-medium text-muted-foreground">
                  {field.label}{field.required && <span className="text-rose-300 ml-0.5">*</span>}
                </label>
                {field.helpText && (
                  <p className="text-[10px] text-muted-foreground mt-0.5">{field.helpText}</p>
                )}
                {field.fieldType === "textarea" ? (
                  <textarea
                    value={fieldValues[field.key] ?? ""}
                    onChange={(e) => setFieldValues((v) => ({ ...v, [field.key]: e.target.value }))}
                    placeholder={field.placeholder ?? `Enter ${field.label}`}
                    rows={3}
                    className="w-full mt-1 bg-white/5 border border-white/10 rounded-xl px-3 py-2.5 outline-none focus:border-primary resize-none text-sm"
                    data-testid={`input-${field.key}`}
                  />
                ) : (
                  <input
                    type={field.fieldType === "number" ? "number" : field.fieldType === "email" ? "email" : "text"}
                    value={fieldValues[field.key] ?? ""}
                    onChange={(e) => setFieldValues((v) => ({ ...v, [field.key]: e.target.value }))}
                    placeholder={field.placeholder ?? `Enter ${field.label}`}
                    className="w-full mt-1 bg-white/5 border border-white/10 rounded-xl px-3 py-2.5 outline-none focus:border-primary text-sm"
                    data-testid={`input-${field.key}`}
                  />
                )}
              </div>
            ))}

            {hasGameIdField && (fieldValues["game_id"] ?? "").trim() && (
              <button
                onClick={() => { haptic("selection"); setSaveForNext((s) => !s); }}
                className="pressable flex items-center gap-2 text-xs text-muted-foreground pt-1"
                data-testid="toggle-save-id"
              >
                <span
                  className={cn(
                    "h-4 w-4 rounded border border-white/20 flex items-center justify-center",
                    saveForNext && "bg-primary border-primary"
                  )}
                >
                  {saveForNext && <Check className="h-3 w-3 text-white" />}
                </span>
                Save this ID for next time
              </button>
            )}
          </Glass>
        )}

        {/* Promo code */}
        <Glass className="p-4">
          {appliedPromo && promoValid ? (
            <div className="flex items-center justify-between">
              <div className="flex items-center gap-2">
                <div className="h-8 w-8 rounded-full bg-emerald-500/20 flex items-center justify-center">
                  <Tag className="h-4 w-4 text-emerald-300" />
                </div>
                <div>
                  <div className="text-sm font-semibold">{appliedPromo.code}</div>
                  <div className="text-xs text-emerald-300">− {ks(promoOff)}</div>
                </div>
              </div>
              <button
                onClick={() => { haptic("selection"); setAppliedPromo(null); setPromoInput(""); setPromoErr(null); }}
                className="pressable h-8 w-8 rounded-full glass border border-white/10 flex items-center justify-center"
                data-testid="button-remove-promo"
              >
                <X className="h-4 w-4" />
              </button>
            </div>
          ) : (
            <div>
              <div className="flex items-center gap-2 mb-2">
                <Tag className="h-4 w-4 text-muted-foreground" />
                <span className="text-xs font-medium text-muted-foreground">Promo code</span>
              </div>
              <div className="flex gap-2">
                <input
                  value={promoInput}
                  onChange={(e) => setPromoInput(e.target.value.toUpperCase())}
                  placeholder="Enter code"
                  className="flex-1 bg-white/5 border border-white/10 rounded-xl px-3 py-2.5 outline-none focus:border-primary text-sm uppercase"
                  data-testid="input-promo"
                />
                <button
                  onClick={applyPromo}
                  disabled={!promoInput.trim() || promoLoading}
                  className="pressable px-4 rounded-xl bg-primary/20 text-primary font-medium text-sm disabled:opacity-40"
                  data-testid="button-apply-promo"
                >
                  {promoLoading ? "…" : "Apply"}
                </button>
              </div>
              {promoErr && <div className="text-xs text-rose-300 mt-2">{promoErr}</div>}
              {appliedPromo && !promoValid && (
                <div className="text-xs text-amber-300 mt-2">
                  Min order {ks(appliedPromo.minOrderAmount)} required for {appliedPromo.code}.
                </div>
              )}
            </div>
          )}
        </Glass>

        {/* Payment — wallet only */}
        <Glass className="p-4 flex items-center justify-between">
          <div className="flex items-center gap-3">
            <div className="h-9 w-9 rounded-full bg-primary/20 flex items-center justify-center">
              <WalletIcon className="h-4 w-4 text-primary" />
            </div>
            <div>
              <div className="text-sm font-medium">Wallet</div>
              <div className="text-xs text-muted-foreground">{ks(meQ.data.balanceKS)}</div>
            </div>
          </div>
          {!enough && (
            <Link href="/topup" className="text-xs text-primary font-medium">Top up →</Link>
          )}
        </Glass>
        {!enough && (
          <div className="text-xs text-rose-300 px-1">
            Not enough balance. Need {ks(grandTotal - meQ.data.balanceKS)} more.
          </div>
        )}

        {/* Price summary */}
        <Glass className="p-4 space-y-1.5 text-sm">
          {selectedVariant && <Row label="Variant">{selectedVariant.name}</Row>}
          {quantity > 1 ? (
            <>
              <Row label="Unit price">{ks(unitPrice)}</Row>
              <Row label={`Quantity`}>× {quantity}</Row>
            </>
          ) : (
            <Row label="Price">{ks(unitPrice)}</Row>
          )}
          {tierOff > 0 && (
            <Row label={`${meQ.data.tier} tier (−${tierPct}%)`} className="text-emerald-300">
              − {ks(tierOff * quantity)}
            </Row>
          )}
          {promoOff > 0 && appliedPromo && (
            <Row label={`Promo (${appliedPromo.code})`} className="text-emerald-300">
              − {ks(promoOff)}
            </Row>
          )}
          <div className="border-t border-white/10 my-2" />
          <Row label="Total" bold>{ks(grandTotal)}</Row>
        </Glass>

        {err && (
          <div className="text-sm text-rose-300 text-center">{err}</div>
        )}

        {/* Confirm button */}
        <div className="fixed inset-x-0 bottom-0 z-40 px-4 pb-[max(16px,env(safe-area-inset-bottom))] pt-3 bg-gradient-to-t from-background to-transparent">
          <button
            disabled={!fieldsOk || !enough || !canBuy || !!variantError || reorderVariantPending || mutation.isPending}
            onClick={() => {
              if (submittingRef.current || mutation.isPending) return;
              submittingRef.current = true;
              setErr(null);
              mutation.mutate();
            }}
            className="pressable min-h-14 w-full bg-primary text-primary-foreground rounded-2xl py-4 font-semibold disabled:opacity-40 flex items-center justify-center gap-2"
            data-testid="button-confirm"
          >
            {mutation.isPending
              ? "Placing order…"
              : <><Check className="h-5 w-5" /> Confirm & Pay {ks(grandTotal)}</>}
          </button>
        </div>
      </div>
    </Layout>
  );
}

function Row({ label, children, bold, className }: { label: string; children: React.ReactNode; bold?: boolean; className?: string }) {
  return (
    <div className={cn("flex items-center justify-between", className, bold && "font-semibold text-base")}>
      <span className={bold ? "" : "text-muted-foreground"}>{label}</span>
      <span>{children}</span>
    </div>
  );
}
