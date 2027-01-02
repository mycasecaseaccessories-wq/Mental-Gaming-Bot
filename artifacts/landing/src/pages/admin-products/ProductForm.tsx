// Create / edit product. Source drives dynamic fields:
//  OWN              — internal stock/cost only
//  API              — API supplier + mapping (inline mapping on create,
//                     existing mapping select on edit)
//  MANUAL_SUPPLIER  — MANUAL supplier, optional mapping
// Class (GAME/DIGITAL) is separate from type (DirectTopup/DigitalCode)
// and fulfillment (Manual/Auto).
import { useMemo, useState } from "react";
import { useMutation, useQuery, useQueryClient } from "@tanstack/react-query";
import { ArrowLeft } from "lucide-react";
import { Glass } from "@/components/Glass";
import {
  AVAILABILITY, AVAILABILITY_SOURCES, CURRENCIES, DELIVERY_MODES, FLAG_LABELS,
  MERCHANDISING_FLAGS, PRODUCT_CLASSES, PRODUCT_SOURCES, PRODUCT_STATUSES,
  PRODUCT_TYPES, errMsg, pmApi, supplyApi,
  type AdminProduct, type MerchandisingFlag,
} from "@/lib/adminProducts";
import Preview from "./Preview";
import { Check, Field, Notice, Select, btnGhost, btnPrimary, inputCls, numOrNull } from "./ui";

interface FormState {
  name: string; sku: string; brand: string; tags: string; catalogId: string;
  category: string; region: string; emoji: string; description: string;
  imageUrl: string; galleryImages: string;
  productClass: string; productType: string; deliveryMode: string;
  productSource: string; supplierId: string; supplierMappingId: string;
  status: string; finalPrice: string; originalPrice: string;
  flashSalePrice: string; costPrice: string; stockCount: string;
  supplierStockCount: string; stockWarningThreshold: string;
  availabilitySource: string; sortOrder: string; maxQuantity: string;
  accountSource: string; planDuration: string; accountType: string;
  waitingTime: string; warrantyDays: string; warrantyNote: string;
  flags: Record<MerchandisingFlag, boolean>;
  // Inline mapping (API create only)
  mapExternalProductId: string; mapExternalSku: string; mapName: string;
  mapCost: string; mapCurrency: string; mapAvailability: string;
}

const s = (v: unknown) => (v === null || v === undefined ? "" : String(v));

function initial(p: AdminProduct | null): FormState {
  return {
    name: p?.name ?? "", sku: p?.sku ?? "", brand: p?.brand ?? "",
    tags: (p?.tags ?? []).join(", "), catalogId: p?.catalogId ?? "",
    category: p?.category ?? "", region: p?.region ?? "Global",
    emoji: p?.emoji ?? "", description: p?.description ?? "",
    imageUrl: p?.imageUrl ?? "", galleryImages: (p?.galleryImages ?? []).join("\n"),
    productClass: p?.productClass ?? "", productType: p?.productType ?? "DirectTopup",
    deliveryMode: p?.deliveryMode ?? "Manual",
    productSource: p?.productSource ?? "OWN",
    supplierId: p?.supplierId ?? "", supplierMappingId: p?.supplierMappingId ?? "",
    status: p?.status ?? "active",
    finalPrice: s(p?.finalPrice), originalPrice: s(p?.originalPrice),
    flashSalePrice: s(p?.flashSalePrice), costPrice: s(p?.costPrice),
    stockCount: s(p?.stockCount ?? -1), supplierStockCount: s(p?.supplierStockCount),
    stockWarningThreshold: s(p?.stockWarningThreshold ?? 5),
    availabilitySource: p?.availabilitySource ?? "AUTO",
    sortOrder: s(p?.sortOrder ?? 0), maxQuantity: s(p?.maxQuantity),
    accountSource: p?.accountSource ?? "", planDuration: p?.planDuration ?? "",
    accountType: p?.accountType ?? "", waitingTime: p?.waitingTime ?? "",
    warrantyDays: s(p?.warrantyDays ?? 0), warrantyNote: p?.warrantyNote ?? "",
    flags: Object.fromEntries(MERCHANDISING_FLAGS.map((f) => [f, Boolean(p?.[f])])) as FormState["flags"],
    mapExternalProductId: "", mapExternalSku: "", mapName: "",
    mapCost: "", mapCurrency: "MMK", mapAvailability: "UNKNOWN",
  };
}

export default function ProductForm({ product, onDone, onCancel }: {
  product: AdminProduct | null; onDone: (id?: string) => void; onCancel: () => void;
}) {
  const [form, setForm] = useState<FormState>(() => initial(product));
  const [showPreview, setShowPreview] = useState(false);
  const qc = useQueryClient();
  const set = (patch: Partial<FormState>) => setForm((f) => ({ ...f, ...patch }));

  const categoriesQ = useQuery({ queryKey: ["pm-categories"], queryFn: pmApi.categories, retry: false });
  const suppliersQ = useQuery({ queryKey: ["pm-suppliers"], queryFn: supplyApi.suppliers, retry: false });
  const mappingsQ = useQuery({
    queryKey: ["pm-product-mappings", product?.id],
    queryFn: () => supplyApi.productMappings(product!.id),
    enabled: Boolean(product), retry: false,
  });

  const suppliers = suppliersQ.data?.items ?? [];
  const supplierOptions = useMemo(() => suppliers
    .filter((sup) => form.productSource === "OWN"
      || sup.supplierType === (form.productSource === "API" ? "API" : "MANUAL"))
    .map((sup) => [sup.supplierId, `${sup.name} (${sup.supplierType} · ${sup.status})`] as const),
  [suppliers, form.productSource]);
  const selectedSupplier = suppliers.find((sup) => sup.supplierId === form.supplierId);
  const mappingOptions = (mappingsQ.data?.items ?? product?.mappings ?? [])
    .filter((m) => !form.supplierId || m.supplierId === form.supplierId)
    .map((m) => [m.id, `${m.supplierProductName || m.externalProductId} · ${m.status}`] as const);

  const validation = useMemo(() => {
    if (!form.name.trim()) return "Name is required.";
    if (numOrNull(form.finalPrice) === null) return "Final price is required.";
    if (!form.catalogId && !form.category.trim()) return "Pick a category or enter a category name.";
    if (form.productSource !== "OWN" && !form.supplierId) return "Supplier-sourced products need a supplier.";
    if (form.productSource === "API" && !product && !form.supplierMappingId) {
      if (!form.mapExternalProductId.trim()) return "API products need the supplier's external product ID.";
      if (!form.mapName.trim()) return "API products need the supplier product name.";
      if (numOrNull(form.mapCost) === null) return "API products need the supplier cost.";
    }
    if (form.productSource === "API" && product && !form.supplierMappingId) {
      return "API products need an active supplier mapping (create one in Mappings first).";
    }
    return null;
  }, [form, product]);

  const save = useMutation({
    mutationFn: async () => {
      const body: Record<string, unknown> = {
        name: form.name.trim(),
        sku: form.sku.trim() || null, brand: form.brand.trim(),
        tags: form.tags.split(",").map((t) => t.trim()).filter(Boolean),
        catalogId: form.catalogId || null,
        ...(form.catalogId ? {} : { category: form.category.trim() }),
        region: form.region.trim() || "Global", emoji: form.emoji.trim(),
        description: form.description,
        imageUrl: form.imageUrl.trim() || null,
        galleryImages: form.galleryImages.split("\n").map((u) => u.trim()).filter(Boolean),
        productClass: form.productClass || null,
        productType: form.productType, deliveryMode: form.deliveryMode,
        productSource: form.productSource,
        supplierId: form.productSource === "OWN" ? null : form.supplierId || null,
        supplierMappingId: form.productSource === "OWN" ? null : form.supplierMappingId || null,
        status: form.status, isActive: form.status !== "hidden",
        finalPrice: numOrNull(form.finalPrice),
        originalPrice: numOrNull(form.originalPrice),
        flashSalePrice: numOrNull(form.flashSalePrice),
        costPrice: numOrNull(form.costPrice),
        stockCount: numOrNull(form.stockCount) ?? -1,
        supplierStockCount: numOrNull(form.supplierStockCount),
        stockWarningThreshold: numOrNull(form.stockWarningThreshold) ?? 5,
        availabilitySource: form.availabilitySource,
        sortOrder: numOrNull(form.sortOrder) ?? 0,
        maxQuantity: numOrNull(form.maxQuantity),
        accountSource: form.accountSource, planDuration: form.planDuration,
        accountType: form.accountType, waitingTime: form.waitingTime,
        warrantyDays: numOrNull(form.warrantyDays) ?? 0, warrantyNote: form.warrantyNote,
        ...form.flags,
      };
      if (product) { await pmApi.patchProduct(product.id, body); return product.id; }
      if (form.productSource === "API" && !form.supplierMappingId) {
        body.supplierMapping = {
          externalProductId: form.mapExternalProductId.trim(),
          externalSku: form.mapExternalSku.trim(),
          supplierProductName: form.mapName.trim(),
          supplierCost: form.mapCost.trim(),
          supplierCurrency: form.mapCurrency,
          availability: form.mapAvailability, status: "ACTIVE",
        };
      }
      const created = await pmApi.createProduct(body);
      return created.id;
    },
    onSuccess: (id) => {
      qc.invalidateQueries({ queryKey: ["pm-products"] });
      qc.invalidateQueries({ queryKey: ["pm-dashboard"] });
      qc.invalidateQueries({ queryKey: ["pm-product", id] });
      onDone(id);
    },
  });

  const text = (key: keyof FormState, label: string, hint?: string) => (
    <Field label={label} hint={hint}>
      <input value={String(form[key])} onChange={(e) => set({ [key]: e.target.value } as Partial<FormState>)} className={inputCls} />
    </Field>
  );
  const num = (key: keyof FormState, label: string, hint?: string) => (
    <Field label={label} hint={hint}>
      <input type="number" value={String(form[key])}
        onChange={(e) => set({ [key]: e.target.value } as Partial<FormState>)} className={inputCls} />
    </Field>
  );

  return (
    <div className="space-y-4">
      <div className="flex items-center gap-3">
        <button onClick={onCancel} className={btnGhost}><ArrowLeft className="h-4 w-4" /> Back</button>
        <h2 className="text-lg font-semibold">{product ? `Edit — ${product.name}` : "New product"}</h2>
        <button onClick={() => setShowPreview(!showPreview)} className={`${btnGhost} ml-auto`}>
          {showPreview ? "Hide preview" : "Preview"}
        </button>
      </div>

      {showPreview && (
        <Preview p={{
          name: form.name, category: form.category, region: form.region,
          description: form.description, imageUrl: form.imageUrl || null, emoji: form.emoji,
          finalPrice: numOrNull(form.finalPrice) ?? 0,
          originalPrice: numOrNull(form.originalPrice),
          flashSalePrice: numOrNull(form.flashSalePrice),
          status: form.status, stockCount: numOrNull(form.stockCount) ?? -1,
          productType: form.productType, deliveryMode: form.deliveryMode,
          waitingTime: form.waitingTime, warrantyDays: numOrNull(form.warrantyDays) ?? 0,
          warrantyNote: form.warrantyNote, planDuration: form.planDuration,
          accountType: form.accountType, variants: product?.variants,
        }} />
      )}

      <Glass className="space-y-4 p-4">
        <div className="text-sm font-semibold text-primary">Basic</div>
        <div className="grid gap-3 sm:grid-cols-2 lg:grid-cols-4">
          {text("name", "Product name *")}
          {text("sku", "SKU", "Unique; letters, numbers, . _ -")}
          {text("brand", "Brand")}
          {text("tags", "Tags", "Comma separated")}
          <Field label="Category">
            <Select value={form.catalogId} onChange={(v) => set({ catalogId: v })}
              allLabel="— free-text category below —"
              options={(categoriesQ.data?.items ?? []).map((c) => [c.id, c.parentCategoryId ? `↳ ${c.name}` : c.name] as const)} />
          </Field>
          {!form.catalogId && text("category", "Category name *")}
          {text("region", "Region")}
          {text("emoji", "Emoji")}
          <Field label="Status">
            <Select value={form.status} onChange={(v) => set({ status: v })} options={PRODUCT_STATUSES} />
          </Field>
        </div>
        <Field label="Description">
          <textarea value={form.description} rows={3}
            onChange={(e) => set({ description: e.target.value })} className={inputCls} />
        </Field>
        <div className="grid gap-3 sm:grid-cols-2">
          {text("imageUrl", "Image URL")}
          <Field label="Gallery image URLs" hint="One URL per line, max 20">
            <textarea value={form.galleryImages} rows={2}
              onChange={(e) => set({ galleryImages: e.target.value })} className={inputCls} />
          </Field>
        </div>
        {form.imageUrl && (
          <img src={form.imageUrl} alt="" className="h-24 w-24 rounded-2xl object-cover" />
        )}
      </Glass>

      <Glass className="space-y-4 p-4">
        <div className="text-sm font-semibold text-primary">Classification &amp; source</div>
        <div className="grid gap-3 sm:grid-cols-2 lg:grid-cols-4">
          <Field label="Class">
            <Select value={form.productClass} onChange={(v) => set({ productClass: v })}
              allLabel="Unclassified" options={PRODUCT_CLASSES} />
          </Field>
          <Field label="Type">
            <Select value={form.productType} onChange={(v) => set({ productType: v })} options={PRODUCT_TYPES} />
          </Field>
          <Field label="Fulfillment">
            <Select value={form.deliveryMode} onChange={(v) => set({ deliveryMode: v })} options={DELIVERY_MODES} />
          </Field>
          <Field label="Source">
            <Select value={form.productSource}
              onChange={(v) => set({ productSource: v, supplierId: "", supplierMappingId: "" })}
              options={PRODUCT_SOURCES} />
          </Field>
        </div>

        {form.productSource !== "OWN" && (
          <div className="grid gap-3 sm:grid-cols-2">
            <Field label={form.productSource === "API" ? "API supplier *" : "Manual supplier *"}
              hint={suppliersQ.isError ? errMsg(suppliersQ.error) : undefined}>
              <Select value={form.supplierId}
                onChange={(v) => set({ supplierId: v, supplierMappingId: "" })}
                allLabel="Select supplier" options={supplierOptions} />
            </Field>
            {product && (
              <Field label={form.productSource === "API" ? "Supplier mapping *" : "Supplier mapping (optional)"}
                hint={mappingOptions.length ? undefined : "No mappings for this product yet — add one in Mappings."}>
                <Select value={form.supplierMappingId} onChange={(v) => set({ supplierMappingId: v })}
                  allLabel="No mapping" options={mappingOptions} />
              </Field>
            )}
          </div>
        )}

        {form.productSource === "API" && !product && (
          <div className="space-y-3 rounded-2xl border border-primary/20 bg-primary/5 p-4">
            <div className="text-sm font-semibold">Supplier mapping (created with the product)</div>
            <div className="grid gap-3 sm:grid-cols-2 lg:grid-cols-3">
              {text("mapExternalProductId", "External product ID *")}
              {text("mapExternalSku", "External SKU")}
              {text("mapName", "Supplier product name *")}
              {text("mapCost", "Supplier cost *")}
              <Field label="Currency">
                <Select value={form.mapCurrency} onChange={(v) => set({ mapCurrency: v })}
                  options={selectedSupplier?.supportedCurrencies?.length
                    ? selectedSupplier.supportedCurrencies : CURRENCIES} />
              </Field>
              <Field label="Availability">
                <Select value={form.mapAvailability} onChange={(v) => set({ mapAvailability: v })} options={AVAILABILITY} />
              </Field>
            </div>
          </div>
        )}
        {form.productSource === "MANUAL_SUPPLIER" && !product && (
          <p className="text-xs text-white/40">
            A mapping is optional for manual suppliers — you can add one after creating the product.
          </p>
        )}
      </Glass>

      <Glass className="space-y-4 p-4">
        <div className="text-sm font-semibold text-primary">Pricing &amp; stock</div>
        <div className="grid gap-3 sm:grid-cols-2 lg:grid-cols-4">
          {num("finalPrice", "Final price (Ks) *")}
          {num("originalPrice", "Original price (Ks)")}
          {num("flashSalePrice", "Flash sale price (Ks)")}
          {num("costPrice", "Cost price (Ks)", "Manager-only; never shown to customers")}
          {num("stockCount", "Internal stock", "-1 = unlimited")}
          {form.productSource !== "OWN" && num("supplierStockCount", "Supplier stock", "-1 = unlimited")}
          {num("stockWarningThreshold", "Low-stock warning at")}
          <Field label="Availability source">
            <Select value={form.availabilitySource} onChange={(v) => set({ availabilitySource: v })}
              options={AVAILABILITY_SOURCES} />
          </Field>
          {num("sortOrder", "Sort order")}
          {num("maxQuantity", "Max quantity per order")}
        </div>
        <div className="flex flex-wrap gap-4">
          {MERCHANDISING_FLAGS.map((f) => (
            <Check key={f} label={FLAG_LABELS[f]} checked={form.flags[f]}
              onChange={(v) => set({ flags: { ...form.flags, [f]: v } })} />
          ))}
        </div>
      </Glass>

      <Glass className="space-y-4 p-4">
        <div className="text-sm font-semibold text-primary">Delivery details</div>
        <div className="grid gap-3 sm:grid-cols-2 lg:grid-cols-4">
          {text("accountSource", "Account source")}
          {text("planDuration", "Plan duration")}
          {text("accountType", "Plan / account type")}
          {text("waitingTime", "Waiting time")}
          {num("warrantyDays", "Warranty (days)")}
          {text("warrantyNote", "Warranty note")}
        </div>
      </Glass>

      {validation && <Notice kind="warn">{validation}</Notice>}
      {save.isError && <Notice kind="error">{errMsg(save.error)}</Notice>}
      <div className="flex justify-end gap-2">
        <button onClick={onCancel} className={btnGhost}>Cancel</button>
        <button disabled={save.isPending || Boolean(validation)} onClick={() => save.mutate()} className={btnPrimary}>
          {save.isPending ? "Saving…" : product ? "Save changes" : "Create product"}
        </button>
      </div>
    </div>
  );
}
