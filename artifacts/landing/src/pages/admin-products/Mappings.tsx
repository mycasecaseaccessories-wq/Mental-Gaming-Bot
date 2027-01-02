// Supplier mapping manager (Phase 2 /admin/supply/supplier-mappings).
// Identity (product/supplier/external id) is immutable after creation;
// cost edits never change the product selling price by themselves.
import { useState } from "react";
import { useMutation, useQuery, useQueryClient } from "@tanstack/react-query";
import { Plus, Search } from "lucide-react";
import { Glass } from "@/components/Glass";
import { timeAgo } from "@/lib/format";
import {
  AVAILABILITY, MAPPING_STATUSES, errMsg, pmApi, supplyApi, type Mapping,
} from "@/lib/adminProducts";
import {
  Badge, Empty, ErrorBox, Field, Loading, Notice, Pager, Select,
  btnGhost, btnPrimary, btnSmall, inputCls, statusTone,
} from "./ui";

interface MappingForm {
  id?: string; productId: string; supplierId: string;
  externalProductId: string; externalSku: string; supplierProductName: string;
  supplierCost: string; supplierCurrency: string; availability: string; status: string;
}
const empty: MappingForm = {
  productId: "", supplierId: "", externalProductId: "", externalSku: "",
  supplierProductName: "", supplierCost: "", supplierCurrency: "MMK",
  availability: "UNKNOWN", status: "ACTIVE",
};
const toForm = (m: Mapping): MappingForm => ({
  id: m.id, productId: m.productId, supplierId: m.supplierId,
  externalProductId: m.externalProductId, externalSku: m.externalSku ?? "",
  supplierProductName: m.supplierProductName, supplierCost: String(m.supplierCost),
  supplierCurrency: m.supplierCurrency, availability: m.availability, status: m.status,
});

export default function Mappings() {
  const qc = useQueryClient();
  const [supplierFilter, setSupplierFilter] = useState("");
  const [statusFilter, setStatusFilter] = useState("");
  const [page, setPage] = useState(1);
  const [form, setForm] = useState<MappingForm | null>(null);
  const [productSearch, setProductSearch] = useState("");
  const [dupWarning, setDupWarning] = useState<string | null>(null);

  const suppliersQ = useQuery({ queryKey: ["pm-suppliers"], queryFn: supplyApi.suppliers, retry: false });
  const q = useQuery({
    queryKey: ["pm-mappings", supplierFilter, statusFilter, page],
    queryFn: () => supplyApi.mappings({ supplierId: supplierFilter, status: statusFilter, page }),
  });
  const productsQ = useQuery({
    queryKey: ["pm-mapping-products", productSearch],
    queryFn: () => pmApi.products({ search: productSearch, page: 1, limit: 50 }),
    enabled: Boolean(form && !form.id),
  });

  const invalidate = () => {
    qc.invalidateQueries({ queryKey: ["pm-mappings"] });
    qc.invalidateQueries({ queryKey: ["pm-suppliers"] });
    qc.invalidateQueries({ queryKey: ["pm-dashboard"] });
  };
  const save = useMutation({
    mutationFn: async (f: MappingForm) => {
      if (f.id) {
        return supplyApi.patchMapping(f.id, {
          supplierProductName: f.supplierProductName.trim(),
          supplierCost: f.supplierCost.trim(), supplierCurrency: f.supplierCurrency,
          availability: f.availability, status: f.status,
        });
      }
      // Duplicate check before create (same supplier + external id + sku).
      const dup = await supplyApi.checkDuplicate(f.supplierId, f.externalProductId.trim(), f.externalSku.trim())
        .catch(() => null);
      if (dup?.duplicate) {
        throw new Error("This supplier product is already mapped — edit the existing mapping instead.");
      }
      return supplyApi.createMapping({
        productId: f.productId, supplierId: f.supplierId,
        externalProductId: f.externalProductId.trim(), externalSku: f.externalSku.trim(),
        supplierProductName: f.supplierProductName.trim(),
        supplierCost: f.supplierCost.trim(), supplierCurrency: f.supplierCurrency,
        availability: f.availability, status: f.status,
      });
    },
    onSuccess: () => { setForm(null); setDupWarning(null); invalidate(); },
  });
  const disable = useMutation({ mutationFn: supplyApi.disableMapping, onSuccess: invalidate });

  const suppliers = suppliersQ.data?.items ?? [];
  const supplierName = (id: string) => suppliers.find((s) => s.supplierId === id)?.name ?? id.slice(0, 8);
  const set = (patch: Partial<MappingForm>) => setForm((f) => (f ? { ...f, ...patch } : f));
  const selectedSupplier = suppliers.find((s) => s.supplierId === form?.supplierId);

  const checkDup = async () => {
    if (!form || form.id || !form.supplierId || !form.externalProductId.trim()) return;
    try {
      const r = await supplyApi.checkDuplicate(form.supplierId, form.externalProductId.trim(), form.externalSku.trim());
      setDupWarning(r.duplicate ? "Already mapped for this supplier — saving will be rejected." : null);
    } catch { setDupWarning(null); }
  };

  return (
    <div className="space-y-4">
      <div className="flex flex-col gap-3 sm:flex-row sm:items-end">
        <div className="grid flex-1 gap-3 sm:grid-cols-2">
          <Field label="Supplier">
            <Select value={supplierFilter} onChange={(v) => { setSupplierFilter(v); setPage(1); }}
              allLabel="All suppliers"
              options={suppliers.map((s) => [s.supplierId, s.name] as const)} />
          </Field>
          <Field label="Status">
            <Select value={statusFilter} onChange={(v) => { setStatusFilter(v); setPage(1); }}
              allLabel="All statuses" options={MAPPING_STATUSES} />
          </Field>
        </div>
        <button onClick={() => setForm(empty)} className={btnPrimary}>
          <Plus className="h-4 w-4" /> Add mapping
        </button>
      </div>
      {save.isError && <Notice kind="error">{errMsg(save.error)}</Notice>}
      {disable.isError && <Notice kind="error">{errMsg(disable.error)}</Notice>}

      {form && (
        <Glass className="space-y-3 p-4">
          <div className="font-semibold">{form.id ? "Edit mapping" : "New mapping"}</div>
          {!form.id && (
            <div className="grid gap-3 sm:grid-cols-2">
              <Field label="Product *">
                <div className="space-y-2">
                  <div className="flex items-center gap-2 rounded-lg border border-white/10 bg-black/30 px-3 py-2">
                    <Search className="h-4 w-4 text-muted-foreground" />
                    <input value={productSearch} onChange={(e) => setProductSearch(e.target.value)}
                      placeholder="Search product…" className="w-full bg-transparent text-sm outline-none" />
                  </div>
                  <Select value={form.productId} onChange={(v) => set({ productId: v })}
                    allLabel="Select product"
                    options={(productsQ.data?.items ?? []).map((p) => [p.id, p.name] as const)} />
                </div>
              </Field>
              <Field label="Supplier *">
                <Select value={form.supplierId} onChange={(v) => set({ supplierId: v })}
                  allLabel="Select supplier"
                  options={suppliers.map((s) => [s.supplierId, `${s.name} (${s.supplierType} · ${s.status})`] as const)} />
              </Field>
            </div>
          )}
          <div className="grid gap-3 sm:grid-cols-2 lg:grid-cols-4">
            <Field label="External product ID *" hint={form.id ? "Cannot be changed" : undefined}>
              <input value={form.externalProductId} disabled={Boolean(form.id)}
                onChange={(e) => set({ externalProductId: e.target.value })} onBlur={checkDup}
                className={`${inputCls} disabled:opacity-50`} />
            </Field>
            <Field label="External SKU" hint={form.id ? "Cannot be changed" : undefined}>
              <input value={form.externalSku} disabled={Boolean(form.id)}
                onChange={(e) => set({ externalSku: e.target.value })} onBlur={checkDup}
                className={`${inputCls} disabled:opacity-50`} />
            </Field>
            <Field label="Supplier product name *">
              <input value={form.supplierProductName}
                onChange={(e) => set({ supplierProductName: e.target.value })} className={inputCls} />
            </Field>
            <Field label="Supplier cost *">
              <input value={form.supplierCost}
                onChange={(e) => set({ supplierCost: e.target.value })} className={inputCls} />
            </Field>
            <Field label="Currency">
              <Select value={form.supplierCurrency} onChange={(v) => set({ supplierCurrency: v })}
                options={selectedSupplier?.supportedCurrencies?.length
                  ? selectedSupplier.supportedCurrencies : ["MMK", "USD", "BRL", "PHP"]} />
            </Field>
            <Field label="Availability">
              <Select value={form.availability} onChange={(v) => set({ availability: v })} options={AVAILABILITY} />
            </Field>
            <Field label="Status">
              <Select value={form.status} onChange={(v) => set({ status: v })} options={MAPPING_STATUSES} />
            </Field>
          </div>
          {dupWarning && <Notice kind="warn">{dupWarning}</Notice>}
          <p className="text-xs text-white/40">
            Changing supplier cost here never changes the selling price — use
            Pricing → Apply price on the product for that.
          </p>
          <div className="flex justify-end gap-2">
            <button onClick={() => setForm(null)} className={btnGhost}>Cancel</button>
            <button disabled={save.isPending || !form.supplierProductName.trim() || !form.supplierCost.trim()
              || (!form.id && (!form.productId || !form.supplierId || !form.externalProductId.trim()))}
              onClick={() => save.mutate(form)} className={btnPrimary}>
              {save.isPending ? "Saving…" : "Save mapping"}
            </button>
          </div>
        </Glass>
      )}

      {q.isLoading ? <Loading />
        : q.isError ? <ErrorBox error={q.error} onRetry={() => q.refetch()} />
        : !q.data?.items.length ? <Empty title="No mappings match" />
        : (
          <div className="space-y-2">
            {q.data.items.map((m) => (
              <Glass key={m.id} className="flex flex-wrap items-center gap-3 p-4">
                <div className="min-w-0 flex-1">
                  <div className="truncate font-medium">{m.supplierProductName || m.externalProductId}</div>
                  <div className="text-xs text-muted-foreground">
                    {supplierName(m.supplierId)} · ext {m.externalProductId}
                    {m.externalSku ? ` · ${m.externalSku}` : ""}
                    {m.lastSyncedAt ? ` · synced ${timeAgo(m.lastSyncedAt)}` : ""}
                  </div>
                </div>
                <span className="text-sm">cost {m.supplierCost} {m.supplierCurrency}</span>
                <Badge tone={statusTone(m.availability)}>{m.availability}</Badge>
                <Badge tone={statusTone(m.status)}>{m.status}</Badge>
                <button onClick={() => setForm(toForm(m))} className={btnSmall}>Edit</button>
                {m.status === "ACTIVE" && (
                  <button disabled={disable.isPending} onClick={() => disable.mutate(m.id)} className={btnSmall}>
                    Disable
                  </button>
                )}
              </Glass>
            ))}
          </div>
        )}
      {q.data && <Pager page={q.data.page} pages={q.data.pages} total={q.data.total} onPage={setPage} />}
    </div>
  );
}
