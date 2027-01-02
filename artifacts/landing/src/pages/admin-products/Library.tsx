// Product library: search, filters, sorting, pagination, table/cards toggle,
// and ordering mode (up/down + merchandising flags, saved via ordering/bulk).
import { useEffect, useMemo, useState } from "react";
import { useMutation, useQuery, useQueryClient } from "@tanstack/react-query";
import {
  ArrowDown, ArrowUp, Edit3, Eye, LayoutGrid, ListOrdered, PackagePlus, Search, Table2,
} from "lucide-react";
import { Glass } from "@/components/Glass";
import { ks } from "@/lib/format";
import {
  DELIVERY_MODES, FLAG_LABELS, MERCHANDISING_FLAGS, PRODUCT_CLASSES, PRODUCT_SOURCES,
  PRODUCT_STATUSES, PRODUCT_TYPES, SORTS, errMsg, hasCost, pmApi, supplyApi,
  type AdminProduct, type MerchandisingFlag,
} from "@/lib/adminProducts";
import { Badge, Empty, ErrorBox, Field, Loading, Notice, Pager, Select, btnGhost, btnPrimary, btnSmall, statusTone, stockLabel } from "./ui";

interface Filters {
  search: string; productClass: string; source: string; supplierId: string;
  status: string; stock: string; productType: string; deliveryMode: string;
  hasVariants: string; flag: string; sort: string;
}
const EMPTY_FILTERS: Filters = {
  search: "", productClass: "", source: "", supplierId: "", status: "",
  stock: "", productType: "", deliveryMode: "", hasVariants: "", flag: "",
  sort: "sortOrder",
};

export default function Library({ onCreate, onEdit, onOpen }: {
  onCreate: () => void; onEdit: (p: AdminProduct) => void; onOpen: (p: AdminProduct) => void;
}) {
  const [filters, setFilters] = useState<Filters>(EMPTY_FILTERS);
  const [debouncedSearch, setDebouncedSearch] = useState("");
  const [page, setPage] = useState(1);
  const [view, setView] = useState<"cards" | "table">("cards");
  const [ordering, setOrdering] = useState(false);
  const qc = useQueryClient();

  useEffect(() => {
    const t = setTimeout(() => setDebouncedSearch(filters.search.trim()), 350);
    return () => clearTimeout(t);
  }, [filters.search]);

  const set = (patch: Partial<Filters>) => { setFilters((f) => ({ ...f, ...patch })); setPage(1); };

  const suppliersQ = useQuery({ queryKey: ["pm-suppliers"], queryFn: supplyApi.suppliers, retry: false });
  const q = useQuery({
    queryKey: ["pm-products", { ...filters, search: debouncedSearch }, page],
    queryFn: () => pmApi.products({
      search: debouncedSearch, productClass: filters.productClass, source: filters.source,
      supplierId: filters.supplierId, status: filters.status, stock: filters.stock,
      productType: filters.productType, deliveryMode: filters.deliveryMode,
      hasVariants: filters.hasVariants, flag: filters.flag, sort: filters.sort,
      page, limit: 24,
    }),
  });

  const items = useMemo(() => q.data?.items ?? [], [q.data]);
  const showCost = items.some((p) => hasCost(p.costPrice));

  // Ordering mode: local reordered copy; sortOrder reassigned 10,20,30…
  const [orderList, setOrderList] = useState<AdminProduct[]>([]);
  // Seed once when entering ordering; refetches must not clobber moves.
  useEffect(() => { if (ordering) setOrderList((cur) => (cur.length ? cur : items)); }, [ordering]); // eslint-disable-line react-hooks/exhaustive-deps
  const move = (idx: number, dir: -1 | 1) => {
    setOrderList((list) => {
      const next = [...list];
      const j = idx + dir;
      if (j < 0 || j >= next.length) return list;
      [next[idx], next[j]] = [next[j], next[idx]];
      return next;
    });
  };
  const toggleFlag = (idx: number, flag: MerchandisingFlag) =>
    setOrderList((list) => list.map((p, i) => (i === idx ? { ...p, [flag]: !p[flag] } : p)));

  const saveOrder = useMutation({
    mutationFn: () => pmApi.orderingBulk(orderList.map((p, i) => ({
      id: p.id, sortOrder: (i + 1) * 10,
      ...Object.fromEntries(MERCHANDISING_FLAGS.map((f) => [f, p[f]])),
    }))),
    onSuccess: () => {
      setOrdering(false);
      qc.invalidateQueries({ queryKey: ["pm-products"] });
      qc.invalidateQueries({ queryKey: ["pm-dashboard"] });
    },
  });

  return (
    <div className="space-y-4">
      <div className="flex flex-col gap-3 sm:flex-row sm:items-center">
        <div className="flex flex-1 items-center gap-2 rounded-xl border border-white/10 bg-white/[.04] px-3 py-2">
          <Search className="h-4 w-4 text-muted-foreground" />
          <input value={filters.search} onChange={(e) => set({ search: e.target.value })}
            placeholder="Search name, SKU, brand, tag, supplier…" className="w-full bg-transparent text-sm outline-none" />
        </div>
        <div className="flex gap-2">
          <button onClick={() => setView(view === "cards" ? "table" : "cards")} className={btnGhost}>
            {view === "cards" ? <Table2 className="h-4 w-4" /> : <LayoutGrid className="h-4 w-4" />}
            {view === "cards" ? "Table" : "Cards"}
          </button>
          <button onClick={() => { if (ordering) setOrderList([]); setOrdering(!ordering); }} className={btnGhost}>
            <ListOrdered className="h-4 w-4" /> {ordering ? "Exit ordering" : "Ordering"}
          </button>
          <button onClick={onCreate} className={btnPrimary}>
            <PackagePlus className="h-4 w-4" /> Add product
          </button>
        </div>
      </div>

      <Glass className="grid gap-3 p-4 sm:grid-cols-3 lg:grid-cols-5">
        <Field label="Class">
          <Select value={filters.productClass} onChange={(v) => set({ productClass: v })} allLabel="All classes"
            options={[...PRODUCT_CLASSES, ["none", "Unclassified"] as const]} />
        </Field>
        <Field label="Source">
          <Select value={filters.source} onChange={(v) => set({ source: v })} allLabel="All sources" options={PRODUCT_SOURCES} />
        </Field>
        <Field label="Supplier">
          <Select value={filters.supplierId} onChange={(v) => set({ supplierId: v })} allLabel="All suppliers"
            options={(suppliersQ.data?.items ?? []).map((s) => [s.supplierId, s.name] as const)} />
        </Field>
        <Field label="Status">
          <Select value={filters.status} onChange={(v) => set({ status: v })} allLabel="All statuses" options={PRODUCT_STATUSES} />
        </Field>
        <Field label="Stock">
          <Select value={filters.stock} onChange={(v) => set({ stock: v })} allLabel="Any stock"
            options={[["in", "In stock"], ["out", "Out (0)"], ["low", "Low"], ["unlimited", "Unlimited"]] as const} />
        </Field>
        <Field label="Type">
          <Select value={filters.productType} onChange={(v) => set({ productType: v })} allLabel="All types" options={PRODUCT_TYPES} />
        </Field>
        <Field label="Fulfillment">
          <Select value={filters.deliveryMode} onChange={(v) => set({ deliveryMode: v })} allLabel="Manual + Auto" options={DELIVERY_MODES} />
        </Field>
        <Field label="Variants">
          <Select value={filters.hasVariants} onChange={(v) => set({ hasVariants: v })} allLabel="Any"
            options={[["true", "Has variants"], ["false", "No variants"]] as const} />
        </Field>
        <Field label="Flag">
          <Select value={filters.flag} onChange={(v) => set({ flag: v })} allLabel="Any flag"
            options={MERCHANDISING_FLAGS.map((f) => [f, FLAG_LABELS[f]] as const)} />
        </Field>
        <Field label="Sort">
          <Select value={filters.sort} onChange={(v) => set({ sort: v })} options={SORTS} />
        </Field>
      </Glass>

      {saveOrder.isError && <Notice kind="error">{errMsg(saveOrder.error)}</Notice>}
      {saveOrder.isSuccess && !ordering && (
        <Notice kind="ok">Ordering saved ({saveOrder.data.updated} updated
          {saveOrder.data.missing.length ? `, ${saveOrder.data.missing.length} missing` : ""}).</Notice>
      )}

      {ordering ? (
        <Glass className="space-y-2 p-4">
          <div className="flex items-center justify-between">
            <div className="text-sm font-semibold">Ordering — this page</div>
            <button disabled={saveOrder.isPending || !orderList.length}
              onClick={() => saveOrder.mutate()} className={btnPrimary}>
              {saveOrder.isPending ? "Saving…" : "Save order + flags"}
            </button>
          </div>
          <p className="text-xs text-white/40">
            Move with ↑ ↓. Saving assigns sortOrder 10, 20, 30… to the products on this page
            and writes their merchandising flags.
          </p>
          {orderList.map((p, i) => (
            <div key={p.id} className="flex flex-wrap items-center gap-2 rounded-xl border border-white/5 bg-black/20 px-3 py-2">
              <span className="w-8 text-xs text-white/40">#{i + 1}</span>
              <span className="min-w-0 flex-1 truncate text-sm">{p.name}</span>
              <span className="flex gap-1">
                <button disabled={i === 0} onClick={() => move(i, -1)} className={btnSmall} aria-label="Move up">
                  <ArrowUp className="h-3.5 w-3.5" /></button>
                <button disabled={i === orderList.length - 1} onClick={() => move(i, 1)} className={btnSmall} aria-label="Move down">
                  <ArrowDown className="h-3.5 w-3.5" /></button>
              </span>
              <span className="flex flex-wrap gap-1">
                {MERCHANDISING_FLAGS.map((f) => (
                  <button key={f} onClick={() => toggleFlag(i, f)}
                    className={`rounded-full border px-2 py-0.5 text-[11px] ${p[f]
                      ? "border-primary/40 bg-primary/15 text-primary"
                      : "border-white/10 text-white/40"}`}>
                    {FLAG_LABELS[f]}
                  </button>
                ))}
              </span>
            </div>
          ))}
          {!orderList.length && <Empty title="No products on this page" />}
        </Glass>
      ) : q.isLoading ? (
        <Loading />
      ) : q.isError ? (
        <ErrorBox error={q.error} onRetry={() => q.refetch()} />
      ) : !items.length ? (
        <Empty title="No products match" hint="Try clearing filters, or add a product." />
      ) : view === "cards" ? (
        <div className="grid gap-3 sm:grid-cols-2 lg:grid-cols-3">
          {items.map((p) => (
            <Glass key={p.id} className="overflow-hidden">
              <div className="flex gap-3 p-4">
                <div className="h-16 w-16 shrink-0 overflow-hidden rounded-xl bg-white/5">
                  {p.imageUrl
                    ? <img src={p.imageUrl} alt="" className="h-full w-full object-cover" />
                    : <div className="grid h-full place-items-center text-2xl">{p.emoji || "🎮"}</div>}
                </div>
                <div className="min-w-0 flex-1">
                  <div className="truncate text-sm font-semibold">{p.name}</div>
                  <div className="mt-0.5 truncate text-xs text-muted-foreground">
                    {p.category} · {p.region}{p.sku ? ` · ${p.sku}` : ""}
                  </div>
                  <div className="mt-1.5 font-bold text-primary">
                    {ks(p.flashSalePrice ?? p.finalPrice)}
                    {p.flashSalePrice != null && (
                      <span className="ml-2 text-xs font-normal text-white/40 line-through">{ks(p.finalPrice)}</span>
                    )}
                  </div>
                  {hasCost(p.costPrice) && (
                    <div className="text-xs text-white/40">Cost {ks(p.costPrice)}</div>
                  )}
                </div>
              </div>
              <div className="flex flex-wrap items-center gap-1.5 border-t border-white/5 px-4 py-3">
                <Badge tone={statusTone(p.status)}>{p.status}</Badge>
                <Badge tone="gold">{p.productSource}</Badge>
                {p.productClass && <Badge>{p.productClass}</Badge>}
                <Badge>{p.productType} · {p.deliveryMode}</Badge>
                <span className="text-xs text-muted-foreground">Stock: {stockLabel(p.stockCount)}</span>
                {p.variants?.length > 0 && <Badge tone="blue">{p.variants.length} variants</Badge>}
                <span className="ml-auto flex gap-1">
                  <button onClick={() => onOpen(p)} className={btnSmall}><Eye className="h-3.5 w-3.5" /> Manage</button>
                  <button onClick={() => onEdit(p)} className={btnSmall}><Edit3 className="h-3.5 w-3.5" /> Edit</button>
                </span>
              </div>
            </Glass>
          ))}
        </div>
      ) : (
        <Glass className="overflow-x-auto">
          <table className="w-full min-w-[820px] text-left text-sm">
            <thead>
              <tr className="border-b border-white/10 text-xs text-muted-foreground">
                <th className="px-4 py-3">Product</th><th className="px-3 py-3">Class / Source</th>
                <th className="px-3 py-3">Type</th><th className="px-3 py-3">Price</th>
                {showCost && <th className="px-3 py-3">Cost</th>}
                <th className="px-3 py-3">Stock</th><th className="px-3 py-3">Status</th>
                <th className="px-3 py-3">Sort</th><th className="px-4 py-3" />
              </tr>
            </thead>
            <tbody>
              {items.map((p) => (
                <tr key={p.id} className="border-b border-white/5 hover:bg-white/[.03]">
                  <td className="px-4 py-3">
                    <div className="font-medium">{p.name}</div>
                    <div className="text-xs text-muted-foreground">{p.category}{p.sku ? ` · ${p.sku}` : ""}</div>
                  </td>
                  <td className="px-3 py-3 text-xs">{p.productClass ?? "—"}<br />{p.productSource}</td>
                  <td className="px-3 py-3 text-xs">{p.productType}<br />{p.deliveryMode}</td>
                  <td className="px-3 py-3 font-semibold text-primary">{ks(p.flashSalePrice ?? p.finalPrice)}</td>
                  {showCost && <td className="px-3 py-3 text-white/60">{hasCost(p.costPrice) ? ks(p.costPrice) : "—"}</td>}
                  <td className="px-3 py-3">{stockLabel(p.stockCount)}</td>
                  <td className="px-3 py-3"><Badge tone={statusTone(p.status)}>{p.status}</Badge></td>
                  <td className="px-3 py-3 text-white/50">{p.sortOrder}</td>
                  <td className="px-4 py-3">
                    <span className="flex justify-end gap-1">
                      <button onClick={() => onOpen(p)} className={btnSmall}>Manage</button>
                      <button onClick={() => onEdit(p)} className={btnSmall}>Edit</button>
                    </span>
                  </td>
                </tr>
              ))}
            </tbody>
          </table>
        </Glass>
      )}

      {!ordering && q.data && (
        <Pager page={q.data.page} pages={q.data.pages} total={q.data.total} onPage={setPage} />
      )}
    </div>
  );
}
