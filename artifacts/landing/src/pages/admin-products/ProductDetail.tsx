// Per-product manager: overview + preview, variants, pricing rule + history,
// stock. Reached from the library "Manage" action.
import { useState } from "react";
import { useMutation, useQuery, useQueryClient } from "@tanstack/react-query";
import { ArrowLeft, Edit3, Plus, Trash2 } from "lucide-react";
import { Glass } from "@/components/Glass";
import { ks, timeAgo } from "@/lib/format";
import {
  AVAILABILITY_SOURCES, PRICING_MODES, PRODUCT_STATUSES, errMsg, hasCost,
  pmApi, supplyApi, type AdminProduct, type Variant,
} from "@/lib/adminProducts";
import Preview from "./Preview";
import {
  Badge, Check, ConfirmButton, Empty, ErrorBox, Field, Loading, Notice, Select,
  btnGhost, btnPrimary, btnSmall, inputCls, numOrNull, statusTone, stockLabel,
} from "./ui";

type Section = "overview" | "variants" | "pricing" | "stock";
const SECTIONS: [Section, string][] = [
  ["overview", "Overview & preview"], ["variants", "Variants"],
  ["pricing", "Pricing"], ["stock", "Stock"],
];

export default function ProductDetail({ productId, onBack, onEdit }: {
  productId: string; onBack: () => void; onEdit: (p: AdminProduct) => void;
}) {
  const [section, setSection] = useState<Section>("overview");
  const q = useQuery({ queryKey: ["pm-product", productId], queryFn: () => pmApi.product(productId) });
  const p = q.data;

  return (
    <div className="space-y-4">
      <div className="flex flex-wrap items-center gap-3">
        <button onClick={onBack} className={btnGhost}><ArrowLeft className="h-4 w-4" /> Library</button>
        <h2 className="min-w-0 truncate text-lg font-semibold">{p?.name ?? "Product"}</h2>
        {p && (
          <button onClick={() => onEdit(p)} className={`${btnGhost} ml-auto`}>
            <Edit3 className="h-4 w-4" /> Edit product
          </button>
        )}
      </div>
      <div className="flex gap-2 overflow-x-auto pb-1">
        {SECTIONS.map(([id, label]) => (
          <button key={id} onClick={() => setSection(id)}
            className={`pressable shrink-0 rounded-full border px-4 py-2 text-sm ${section === id
              ? "border-primary/50 bg-primary/15 text-primary" : "border-white/10 text-white/70"}`}>
            {label}
          </button>
        ))}
      </div>
      {q.isLoading ? <Loading /> : q.isError || !p
        ? <ErrorBox error={q.error} onRetry={() => q.refetch()} />
        : section === "overview" ? <Overview p={p} />
        : section === "variants" ? <Variants p={p} />
        : section === "pricing" ? <Pricing p={p} />
        : <Stock p={p} />}
    </div>
  );
}

function Overview({ p }: { p: AdminProduct }) {
  const availQ = useQuery({
    queryKey: ["pm-availability", p.id], queryFn: () => supplyApi.availability(p.id), retry: false,
  });
  const rows: [string, string][] = [
    ["SKU", p.sku ?? "—"], ["Brand", p.brand || "—"],
    ["Category", p.category], ["Class", p.productClass ?? "Unclassified"],
    ["Source", p.productSource], ["Type / fulfillment", `${p.productType} · ${p.deliveryMode}`],
    ["Price", ks(p.flashSalePrice ?? p.finalPrice)],
    ...(hasCost(p.costPrice) ? [["Cost (manager-only)", ks(p.costPrice)] as [string, string]] : []),
    ["Internal stock", stockLabel(p.stockCount)],
    ["Supplier stock", stockLabel(p.supplierStockCount)],
    ["Availability source", p.availabilitySource],
    ["Sort order", String(p.sortOrder)],
    ["Tags", p.tags.join(", ") || "—"],
    ["Updated", p.updatedAt ? timeAgo(p.updatedAt) : "—"],
  ];
  return (
    <div className="space-y-4">
      <Glass className="grid gap-x-6 gap-y-2 p-4 sm:grid-cols-2">
        {rows.map(([k, v]) => (
          <div key={k} className="flex justify-between gap-4 border-b border-white/5 py-1.5 text-sm">
            <span className="text-muted-foreground">{k}</span><span className="text-right">{v}</span>
          </div>
        ))}
        <div className="flex items-center justify-between gap-4 py-1.5 text-sm sm:col-span-2">
          <span className="text-muted-foreground">Resolved availability</span>
          {availQ.isLoading ? <span className="text-white/40">checking…</span>
            : availQ.isError ? <span className="text-white/40">{errMsg(availQ.error)}</span>
            : <Badge tone={statusTone(availQ.data!.state)}>
                {availQ.data!.state}
                {availQ.data!.supplierAvailability ? ` · supplier ${availQ.data!.supplierAvailability}` : ""}
              </Badge>}
        </div>
        {(p.mappings?.length ?? 0) > 0 && (
          <div className="space-y-1 py-1.5 text-sm sm:col-span-2">
            <div className="text-muted-foreground">Supplier mappings</div>
            {p.mappings!.map((m) => (
              <div key={m.id} className="flex flex-wrap items-center gap-2 text-xs">
                <Badge tone={statusTone(m.status)}>{m.status}</Badge>
                <span>{m.supplierProductName || m.externalProductId}</span>
                <span className="text-white/40">
                  cost {m.supplierCost} {m.supplierCurrency} · {m.availability}
                </span>
              </div>
            ))}
          </div>
        )}
      </Glass>
      <Preview p={p} />
    </div>
  );
}

// ── Variants ────────────────────────────────────────────────────────────────
interface VariantForm {
  variantId?: string; name: string; sku: string; price: string;
  originalPrice: string; costPrice: string; stockCount: string;
  status: string; sortOrder: string; supplierMappingId: string;
  imageUrl: string; attributes: string;
}
const emptyVariant: VariantForm = {
  name: "", sku: "", price: "", originalPrice: "", costPrice: "",
  stockCount: "-1", status: "active", sortOrder: "0", supplierMappingId: "",
  imageUrl: "", attributes: "",
};
const toVariantForm = (v: Variant): VariantForm => ({
  variantId: v.variantId, name: v.name, sku: v.sku ?? "", price: String(v.price),
  originalPrice: v.originalPrice?.toString() ?? "", costPrice: v.costPrice?.toString() ?? "",
  stockCount: String(v.stockCount), status: v.status, sortOrder: String(v.sortOrder),
  supplierMappingId: v.supplierMappingId ?? "", imageUrl: v.imageUrl ?? "",
  attributes: Object.entries(v.attributes ?? {}).map(([k, val]) => `${k}=${val}`).join("\n"),
});

function Variants({ p }: { p: AdminProduct }) {
  const qc = useQueryClient();
  const [form, setForm] = useState<VariantForm | null>(null);
  const q = useQuery({ queryKey: ["pm-variants", p.id], queryFn: () => pmApi.variants(p.id) });
  const mappingsQ = useQuery({
    queryKey: ["pm-product-mappings", p.id], queryFn: () => supplyApi.productMappings(p.id), retry: false,
  });
  const invalidate = () => {
    qc.invalidateQueries({ queryKey: ["pm-variants", p.id] });
    qc.invalidateQueries({ queryKey: ["pm-product", p.id] });
    qc.invalidateQueries({ queryKey: ["pm-products"] });
  };
  const save = useMutation({
    mutationFn: (f: VariantForm) => {
      const attributes = Object.fromEntries(f.attributes.split("\n")
        .map((l) => l.split("=").map((x) => x.trim()))
        .filter(([k, v]) => k && v));
      const body = {
        name: f.name.trim(), sku: f.sku.trim() || null,
        price: numOrNull(f.price), originalPrice: numOrNull(f.originalPrice),
        costPrice: numOrNull(f.costPrice),
        stockCount: numOrNull(f.stockCount) ?? -1, status: f.status,
        sortOrder: numOrNull(f.sortOrder) ?? 0,
        supplierMappingId: f.supplierMappingId || null,
        imageUrl: f.imageUrl.trim() || null, attributes,
      };
      return f.variantId ? pmApi.patchVariant(p.id, f.variantId, body) : pmApi.createVariant(p.id, body);
    },
    onSuccess: () => { setForm(null); invalidate(); },
  });
  const remove = useMutation({
    mutationFn: (variantId: string) => pmApi.deleteVariant(p.id, variantId),
    onSuccess: invalidate,
  });

  if (q.isLoading) return <Loading />;
  if (q.isError) return <ErrorBox error={q.error} onRetry={() => q.refetch()} />;
  const items = q.data?.items ?? [];
  const set = (patch: Partial<VariantForm>) => setForm((f) => (f ? { ...f, ...patch } : f));
  const field = (key: keyof VariantForm, label: string, type = "text") => form && (
    <Field label={label}>
      <input type={type} value={String(form[key] ?? "")}
        onChange={(e) => set({ [key]: e.target.value } as Partial<VariantForm>)} className={inputCls} />
    </Field>
  );

  return (
    <div className="space-y-3">
      <div className="flex items-center justify-between">
        <div className="text-sm text-muted-foreground">
          Variants have their own price/stock; the parent product is untouched.
        </div>
        <button onClick={() => setForm(emptyVariant)} className={btnPrimary}>
          <Plus className="h-4 w-4" /> Add variant
        </button>
      </div>
      {save.isError && <Notice kind="error">{errMsg(save.error)}</Notice>}
      {remove.isError && <Notice kind="error">{errMsg(remove.error)}</Notice>}
      {form && (
        <Glass className="space-y-3 p-4">
          <div className="font-semibold">{form.variantId ? "Edit variant" : "New variant"}</div>
          <div className="grid gap-3 sm:grid-cols-2 lg:grid-cols-4">
            {field("name", "Name *")}{field("sku", "SKU")}
            {field("price", "Price (Ks) *", "number")}{field("originalPrice", "Original price", "number")}
            {field("costPrice", "Cost (manager-only)", "number")}
            {field("stockCount", "Stock (-1 unlimited)", "number")}
            <Field label="Status">
              <Select value={form.status} onChange={(v) => set({ status: v })} options={PRODUCT_STATUSES} />
            </Field>
            {field("sortOrder", "Sort order", "number")}
            <Field label="Supplier mapping">
              <Select value={form.supplierMappingId} onChange={(v) => set({ supplierMappingId: v })}
                allLabel="None"
                options={(mappingsQ.data?.items ?? []).map((m) =>
                  [m.id, m.supplierProductName || m.externalProductId] as const)} />
            </Field>
            {field("imageUrl", "Image URL")}
            <Field label="Attributes" hint="One key=value per line">
              <textarea value={form.attributes} rows={2}
                onChange={(e) => set({ attributes: e.target.value })} className={inputCls} />
            </Field>
          </div>
          <div className="flex justify-end gap-2">
            <button onClick={() => setForm(null)} className={btnGhost}>Cancel</button>
            <button disabled={save.isPending || !form.name.trim() || numOrNull(form.price) === null}
              onClick={() => save.mutate(form)} className={btnPrimary}>
              {save.isPending ? "Saving…" : "Save variant"}
            </button>
          </div>
        </Glass>
      )}
      {!items.length ? <Empty title="No variants yet" />
        : items.map((v) => (
          <Glass key={v.variantId} className="flex flex-wrap items-center gap-3 p-4">
            <div className="min-w-0 flex-1">
              <div className="font-medium">{v.name}</div>
              <div className="text-xs text-muted-foreground">
                {v.sku ?? "no SKU"} · sort {v.sortOrder}
                {Object.entries(v.attributes ?? {}).map(([k, val]) => ` · ${k}: ${val}`).join("")}
              </div>
            </div>
            <div className="text-right">
              <div className="font-bold text-primary">{ks(v.price)}</div>
              {hasCost(v.costPrice) && <div className="text-xs text-white/40">cost {ks(v.costPrice)}</div>}
            </div>
            <Badge tone={statusTone(v.status)}>{v.status}</Badge>
            <span className="text-xs text-muted-foreground">Stock: {stockLabel(v.stockCount)}</span>
            <button onClick={() => setForm(toVariantForm(v))} className={btnSmall}>Edit</button>
            <ConfirmButton danger label={<Trash2 className="h-3.5 w-3.5" />} confirmLabel="Delete variant?"
              pending={remove.isPending} onConfirm={() => remove.mutate(v.variantId)} />
          </Glass>
        ))}
    </div>
  );
}

// ── Pricing ─────────────────────────────────────────────────────────────────
function Pricing({ p }: { p: AdminProduct }) {
  const qc = useQueryClient();
  const [mode, setMode] = useState("FIXED");
  const [fixedPrice, setFixedPrice] = useState("");
  const [percent, setPercent] = useState("");
  const [amount, setAmount] = useState("");
  const [mappingId, setMappingId] = useState(p.supplierMappingId ?? "");
  const [confirmApply, setConfirmApply] = useState(false);

  const ruleQ = useQuery({ queryKey: ["pm-pricing-rule", p.id], queryFn: () => pmApi.pricingRule(p.id) });
  const historyQ = useQuery({ queryKey: ["pm-price-history", p.id], queryFn: () => pmApi.priceHistory(p.id) });
  const mappingsQ = useQuery({
    queryKey: ["pm-product-mappings", p.id], queryFn: () => supplyApi.productMappings(p.id), retry: false,
  });
  const previewQ = useQuery({
    queryKey: ["pm-price-preview", p.id, mappingId, ruleQ.data?.rule?.mode],
    queryFn: () => supplyApi.pricePreview(p.id, mappingId || undefined),
    enabled: Boolean(ruleQ.data?.rule) && (ruleQ.data?.rule?.mode === "FIXED" || Boolean(mappingId)),
    retry: false,
  });

  const saveRule = useMutation({
    mutationFn: () => pmApi.savePricingRule(p.id, {
      mode,
      ...(mode === "FIXED" ? { fixedPrice } : {}),
      ...(mode === "PERCENTAGE_MARKUP" || mode === "COST_PLUS" ? { percent } : {}),
      ...(mode === "FIXED_MARKUP" || mode === "COST_PLUS" ? { amount } : {}),
    }),
    onSuccess: () => qc.invalidateQueries({ queryKey: ["pm-pricing-rule", p.id] }),
  });
  const apply = useMutation({
    mutationFn: () => pmApi.applyPrice(p.id, mappingId || undefined),
    onSuccess: () => {
      setConfirmApply(false);
      qc.invalidateQueries({ queryKey: ["pm-product", p.id] });
      qc.invalidateQueries({ queryKey: ["pm-products"] });
      qc.invalidateQueries({ queryKey: ["pm-price-history", p.id] });
    },
  });

  const rule = ruleQ.data?.rule;
  return (
    <div className="space-y-4">
      <Glass className="space-y-3 p-4">
        <div className="flex flex-wrap items-center gap-2">
          <span className="font-semibold">Pricing rule</span>
          <span className="text-sm text-muted-foreground">Current price {ks(p.finalPrice)}</span>
          {rule
            ? <Badge tone="gold">{rule.mode}
                {rule.fixedPrice ? ` · ${rule.fixedPrice}` : ""}
                {rule.percent ? ` · ${rule.percent}%` : ""}
                {rule.amount ? ` · +${rule.amount}` : ""}</Badge>
            : !ruleQ.isLoading && <Badge>No rule saved</Badge>}
        </div>
        <p className="text-xs text-white/40">
          Saving a rule never changes the selling price. Only “Apply price” does,
          and it writes price history.
        </p>
        {ruleQ.isError && <Notice kind="error">{errMsg(ruleQ.error)}</Notice>}
        <div className="grid gap-3 sm:grid-cols-2 lg:grid-cols-4">
          <Field label="Mode">
            <Select value={mode} onChange={setMode} options={PRICING_MODES} />
          </Field>
          {mode === "FIXED" && (
            <Field label="Fixed price (Ks)">
              <input value={fixedPrice} onChange={(e) => setFixedPrice(e.target.value)} className={inputCls} />
            </Field>
          )}
          {(mode === "PERCENTAGE_MARKUP" || mode === "COST_PLUS") && (
            <Field label="Markup percent">
              <input value={percent} onChange={(e) => setPercent(e.target.value)} className={inputCls} />
            </Field>
          )}
          {(mode === "FIXED_MARKUP" || mode === "COST_PLUS") && (
            <Field label="Markup amount">
              <input value={amount} onChange={(e) => setAmount(e.target.value)} className={inputCls} />
            </Field>
          )}
          <Field label="Cost mapping (for cost-based modes)">
            <Select value={mappingId} onChange={setMappingId} allLabel="Select mapping"
              options={(mappingsQ.data?.items ?? []).map((m) =>
                [m.id, `${m.supplierProductName || m.externalProductId} · ${m.supplierCost} ${m.supplierCurrency}`] as const)} />
          </Field>
        </div>
        {saveRule.isError && <Notice kind="error">{errMsg(saveRule.error)}</Notice>}
        {saveRule.isSuccess && <Notice kind="ok">Rule saved. Selling price unchanged until you apply.</Notice>}
        <div className="flex flex-wrap items-center gap-2">
          <button disabled={saveRule.isPending} onClick={() => saveRule.mutate()} className={btnPrimary}>
            {saveRule.isPending ? "Saving…" : "Save rule"}
          </button>
          {previewQ.data && <span className="text-sm">Preview: <b className="text-primary">{ks(previewQ.data.price)}</b></span>}
          {previewQ.isError && rule && <span className="text-xs text-white/40">{errMsg(previewQ.error)}</span>}
        </div>
        <div className="border-t border-white/5 pt-3">
          <Check label="I confirm applying the rule price to this product"
            checked={confirmApply} onChange={setConfirmApply} />
          {apply.isError && <div className="mt-2"><Notice kind="error">{errMsg(apply.error)}</Notice></div>}
          {apply.isSuccess && (
            <div className="mt-2"><Notice kind="ok">
              Price applied: {ks(apply.data.previousPrice)} → {ks(apply.data.price)}
            </Notice></div>
          )}
          <button disabled={!confirmApply || apply.isPending || !rule}
            onClick={() => apply.mutate()} className={`${btnPrimary} mt-2`}>
            {apply.isPending ? "Applying…" : "Apply price"}
          </button>
        </div>
      </Glass>

      <Glass className="space-y-2 p-4">
        <div className="font-semibold">Price history</div>
        {historyQ.isLoading ? <Loading rows={2} />
          : historyQ.isError ? <ErrorBox error={historyQ.error} onRetry={() => historyQ.refetch()} />
          : !historyQ.data?.items.length ? <Empty title="No price changes recorded" />
          : historyQ.data.items.map((h) => (
            <div key={h.id} className="flex flex-wrap items-center gap-2 border-b border-white/5 py-2 text-sm">
              <Badge>{h.field}</Badge>
              <span>{h.oldPrice === null ? "—" : ks(h.oldPrice)} → <b className="text-primary">
                {h.newPrice === null ? "—" : ks(h.newPrice)}</b></span>
              <span className="text-xs text-white/40">
                {h.source ?? ""}{h.createdAt ? ` · ${timeAgo(h.createdAt)}` : ""}
              </span>
            </div>
          ))}
      </Glass>
    </div>
  );
}

// ── Stock ───────────────────────────────────────────────────────────────────
function Stock({ p }: { p: AdminProduct }) {
  const qc = useQueryClient();
  const [stockCount, setStockCount] = useState(String(p.stockCount));
  const [supplierStockCount, setSupplierStockCount] = useState(p.supplierStockCount?.toString() ?? "");
  const [status, setStatus] = useState(p.status);
  const [availabilitySource, setAvailabilitySource] = useState(p.availabilitySource);
  const save = useMutation({
    mutationFn: () => pmApi.stock(p.id, {
      stockCount: numOrNull(stockCount) ?? -1,
      supplierStockCount: numOrNull(supplierStockCount),
      status, availabilitySource,
    }),
    onSuccess: () => {
      qc.invalidateQueries({ queryKey: ["pm-product", p.id] });
      qc.invalidateQueries({ queryKey: ["pm-products"] });
      qc.invalidateQueries({ queryKey: ["pm-dashboard"] });
    },
  });
  return (
    <Glass className="space-y-4 p-4">
      <div className="font-semibold">Stock &amp; availability</div>
      <p className="text-xs text-white/40">
        Internal stock and supplier stock are kept separate. Inconsistencies
        (e.g. stock 0 but status active) are reported, not silently rewritten.
      </p>
      <div className="grid gap-3 sm:grid-cols-2 lg:grid-cols-4">
        <Field label="Internal stock" hint="-1 = unlimited">
          <input type="number" value={stockCount} onChange={(e) => setStockCount(e.target.value)} className={inputCls} />
        </Field>
        <Field label="Supplier stock" hint="Blank = unknown, -1 = unlimited">
          <input type="number" value={supplierStockCount}
            onChange={(e) => setSupplierStockCount(e.target.value)} className={inputCls} />
        </Field>
        <Field label="Status">
          <Select value={status} onChange={setStatus} options={PRODUCT_STATUSES} />
        </Field>
        <Field label="Availability source">
          <Select value={availabilitySource} onChange={setAvailabilitySource} options={AVAILABILITY_SOURCES} />
        </Field>
      </div>
      {save.isError && <Notice kind="error">{errMsg(save.error)}</Notice>}
      {save.isSuccess && save.data.warnings.length > 0 && (
        <Notice kind="warn">{save.data.warnings.join(" · ")}</Notice>
      )}
      {save.isSuccess && !save.data.warnings.length && <Notice kind="ok">Stock updated.</Notice>}
      <button disabled={save.isPending} onClick={() => save.mutate()} className={btnPrimary}>
        {save.isPending ? "Saving…" : "Save stock"}
      </button>
    </Glass>
  );
}
