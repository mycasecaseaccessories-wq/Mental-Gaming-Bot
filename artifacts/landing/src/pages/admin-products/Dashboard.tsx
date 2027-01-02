import { useQuery } from "@tanstack/react-query";
import { Glass } from "@/components/Glass";
import { FLAG_LABELS, MERCHANDISING_FLAGS, pmApi } from "@/lib/adminProducts";
import { Badge, ErrorBox, Loading } from "./ui";

function Card({ label, value, sub, tone }: {
  label: string; value: number; sub?: string; tone?: string;
}) {
  return (
    <Glass className="p-4">
      <div className="text-xs text-muted-foreground">{label}</div>
      <div className={`mt-1 text-2xl font-bold ${tone ?? "text-white"}`}>{value.toLocaleString()}</div>
      {sub && <div className="mt-1 text-xs text-white/40">{sub}</div>}
    </Glass>
  );
}

export default function Dashboard({ onJump }: { onJump: (tab: string) => void }) {
  const q = useQuery({ queryKey: ["pm-dashboard"], queryFn: pmApi.dashboard });
  if (q.isLoading) return <Loading rows={6} />;
  if (q.isError || !q.data) return <ErrorBox error={q.error} onRetry={() => q.refetch()} />;
  const d = q.data;
  const p = d.products;
  return (
    <div className="space-y-4">
      <div className="grid grid-cols-2 gap-3 lg:grid-cols-4">
        <Card label="Total products" value={p.total} tone="text-primary"
          sub={`${p.byStatus.active} active · ${p.byStatus.hidden} hidden`} />
        <Card label="Game / Digital" value={p.byClass.GAME}
          sub={`${p.byClass.DIGITAL} digital · ${p.byClass.unclassified} unclassified`} />
        <Card label="Own products" value={p.bySource.OWN}
          sub={`${p.bySource.API} API · ${p.bySource.MANUAL_SUPPLIER} manual supplier`} />
        <Card label="With variants" value={p.withVariants} />
        <Card label="Out of stock" value={p.stock.out} tone={p.stock.out ? "text-rose-400" : undefined}
          sub={`${p.byStatus.out_of_stock} status out_of_stock · ${p.byStatus.coming_soon} coming soon`} />
        <Card label="Low stock" value={p.stock.low} tone={p.stock.low ? "text-amber-400" : undefined}
          sub={`${p.stock.unlimited} unlimited`} />
        <Card label="Missing SKU / image" value={p.missingSku}
          sub={`${p.missingImage} missing image`} />
        <Card label="Categories" value={d.categories.total} sub={`${d.categories.active} active`} />
        <Card label="Suppliers" value={d.suppliers.total} sub={`${d.suppliers.active} active`} />
        <Card label="Active mappings" value={d.mappings.active} />
      </div>

      <Glass className="space-y-3 p-4">
        <div className="text-sm font-semibold">Merchandising flags</div>
        <div className="flex flex-wrap gap-2">
          {MERCHANDISING_FLAGS.map((f) => (
            <Badge key={f} tone={p.flags[f] ? "gold" : "muted"}>
              {FLAG_LABELS[f]}: {p.flags[f] ?? 0}
            </Badge>
          ))}
        </div>
      </Glass>

      <div className="flex flex-wrap gap-2">
        {([
          ["library", "Product library"], ["categories", "Categories"],
          ["suppliers", "Suppliers"], ["mappings", "Mappings"],
          ["import-export", "Import / Export"], ["activity", "Activity"],
        ] as const).map(([tab, label]) => (
          <button key={tab} onClick={() => onJump(tab)}
            className="pressable rounded-xl border border-white/10 px-4 py-2 text-sm hover:border-primary/50">
            {label}
          </button>
        ))}
      </div>
    </div>
  );
}
