// Category / subcategory manager (catalogs). Move-products picks from the
// library list; delete is refused server-side while children/products remain.
import { useMemo, useState } from "react";
import { useMutation, useQuery, useQueryClient } from "@tanstack/react-query";
import { Plus, Trash2 } from "lucide-react";
import { Glass } from "@/components/Glass";
import {
  PRODUCT_CLASSES, errMsg, pmApi, type Category,
} from "@/lib/adminProducts";
import {
  Badge, Check, ConfirmButton, Empty, ErrorBox, Field, Loading, Notice, Select,
  btnGhost, btnPrimary, btnSmall, inputCls, numOrNull,
} from "./ui";

interface CatForm {
  id?: string; name: string; description: string; emoji: string; icon: string;
  imageUrl: string; parentCategory: string; productClass: string;
  sortOrder: string; isActive: boolean;
}
const empty: CatForm = {
  name: "", description: "", emoji: "", icon: "", imageUrl: "",
  parentCategory: "", productClass: "", sortOrder: "0", isActive: true,
};
const toForm = (c: Category): CatForm => ({
  id: c.id, name: c.name, description: c.description, emoji: c.emoji,
  icon: c.icon, imageUrl: c.imageUrl ?? "", parentCategory: c.parentCategoryId ?? "",
  productClass: c.productClass ?? "", sortOrder: String(c.sortOrder), isActive: c.isActive,
});

export default function Categories() {
  const qc = useQueryClient();
  const [form, setForm] = useState<CatForm | null>(null);
  const [moveTarget, setMoveTarget] = useState<Category | null>(null);
  const [moveSearch, setMoveSearch] = useState("");
  const [moveIds, setMoveIds] = useState<string[]>([]);

  const q = useQuery({ queryKey: ["pm-categories"], queryFn: pmApi.categories });
  const items = useMemo(() => q.data?.items ?? [], [q.data]);
  const byId = useMemo(() => new Map(items.map((c) => [c.id, c])), [items]);
  const roots = items.filter((c) => !c.parentCategoryId);
  const childrenOf = (id: string) => items.filter((c) => c.parentCategoryId === id);

  const invalidate = () => {
    qc.invalidateQueries({ queryKey: ["pm-categories"] });
    qc.invalidateQueries({ queryKey: ["pm-products"] });
    qc.invalidateQueries({ queryKey: ["pm-dashboard"] });
  };
  const save = useMutation({
    mutationFn: async (f: CatForm): Promise<unknown> => {
      const body = {
        name: f.name.trim(), description: f.description, emoji: f.emoji.trim(),
        icon: f.icon.trim(), imageUrl: f.imageUrl.trim() || null,
        parentCategory: f.parentCategory || null,
        productClass: f.productClass || null,
        sortOrder: numOrNull(f.sortOrder) ?? 0, isActive: f.isActive,
      };
      return f.id ? pmApi.patchCategory(f.id, body) : pmApi.createCategory(body);
    },
    onSuccess: () => { setForm(null); invalidate(); },
  });
  const visibility = useMutation({
    mutationFn: ({ id, hide }: { id: string; hide: boolean }) => pmApi.categoryVisibility(id, hide),
    onSuccess: invalidate,
  });
  const remove = useMutation({ mutationFn: pmApi.deleteCategory, onSuccess: invalidate });
  const move = useMutation({
    mutationFn: () => pmApi.moveProducts(moveTarget!.id, moveIds),
    onSuccess: () => { setMoveTarget(null); setMoveIds([]); invalidate(); },
  });

  const moveProductsQ = useQuery({
    queryKey: ["pm-move-products", moveSearch],
    queryFn: () => pmApi.products({ search: moveSearch, page: 1, limit: 50 }),
    enabled: Boolean(moveTarget),
  });

  if (q.isLoading) return <Loading />;
  if (q.isError) return <ErrorBox error={q.error} onRetry={() => q.refetch()} />;

  const set = (patch: Partial<CatForm>) => setForm((f) => (f ? { ...f, ...patch } : f));
  const parentOptions = items
    .filter((c) => c.id !== form?.id)
    .map((c) => [c.id, c.parentCategoryId ? `↳ ${c.name}` : c.name] as const);

  const row = (c: Category, depth: number) => (
    <div key={c.id}>
      <div className="flex flex-wrap items-center gap-2 rounded-xl border border-white/5 bg-black/20 px-3 py-2.5"
        style={{ marginLeft: depth * 24 }}>
        <span className="text-lg">{c.emoji || "🗂️"}</span>
        <div className="min-w-0 flex-1">
          <div className="truncate text-sm font-medium">{c.name}</div>
          <div className="text-xs text-muted-foreground">
            {c.productCount ?? 0} products · sort {c.sortOrder}
            {c.parentCategoryId && byId.get(c.parentCategoryId)
              ? ` · under ${byId.get(c.parentCategoryId)!.name}` : ""}
          </div>
        </div>
        {c.productClass && <Badge tone="gold">{c.productClass}</Badge>}
        <Badge tone={c.isActive ? "green" : "red"}>{c.isActive ? "active" : "hidden"}</Badge>
        <button onClick={() => setForm(toForm(c))} className={btnSmall}>Edit</button>
        <button onClick={() => setForm({ ...empty, parentCategory: c.id })} className={btnSmall}>
          <Plus className="h-3.5 w-3.5" /> Sub
        </button>
        <button onClick={() => { setMoveTarget(c); setMoveIds([]); }} className={btnSmall}>Move products</button>
        <button disabled={visibility.isPending}
          onClick={() => visibility.mutate({ id: c.id, hide: c.isActive })} className={btnSmall}>
          {c.isActive ? "Hide" : "Activate"}
        </button>
        <ConfirmButton danger label={<Trash2 className="h-3.5 w-3.5" />} confirmLabel="Delete category?"
          pending={remove.isPending} onConfirm={() => remove.mutate(c.id)} />
      </div>
      {childrenOf(c.id).map((child) => row(child, depth + 1))}
    </div>
  );

  return (
    <div className="space-y-4">
      <div className="flex items-center justify-between">
        <div className="text-sm text-muted-foreground">{items.length} categories</div>
        <button onClick={() => setForm(empty)} className={btnPrimary}>
          <Plus className="h-4 w-4" /> Add category
        </button>
      </div>
      {[save, visibility, remove, move].map((m, i) =>
        m.isError ? <Notice key={i} kind="error">{errMsg(m.error)}</Notice> : null)}
      {move.isSuccess && <Notice kind="ok">Moved {move.data.moved} of {move.data.requested} products.</Notice>}

      {form && (
        <Glass className="space-y-3 p-4">
          <div className="font-semibold">{form.id ? "Edit category" : "New category"}</div>
          <div className="grid gap-3 sm:grid-cols-2 lg:grid-cols-4">
            <Field label="Name *">
              <input value={form.name} onChange={(e) => set({ name: e.target.value })} className={inputCls} />
            </Field>
            <Field label="Parent category">
              <Select value={form.parentCategory} onChange={(v) => set({ parentCategory: v })}
                allLabel="Top level" options={parentOptions} />
            </Field>
            <Field label="Class">
              <Select value={form.productClass} onChange={(v) => set({ productClass: v })}
                allLabel="Any" options={PRODUCT_CLASSES} />
            </Field>
            <Field label="Sort order">
              <input type="number" value={form.sortOrder}
                onChange={(e) => set({ sortOrder: e.target.value })} className={inputCls} />
            </Field>
            <Field label="Emoji">
              <input value={form.emoji} onChange={(e) => set({ emoji: e.target.value })} className={inputCls} />
            </Field>
            <Field label="Icon">
              <input value={form.icon} onChange={(e) => set({ icon: e.target.value })} className={inputCls} />
            </Field>
            <Field label="Image URL">
              <input value={form.imageUrl} onChange={(e) => set({ imageUrl: e.target.value })} className={inputCls} />
            </Field>
            <div className="flex items-end pb-2">
              <Check label="Active" checked={form.isActive} onChange={(v) => set({ isActive: v })} />
            </div>
          </div>
          <Field label="Description">
            <textarea value={form.description} rows={2}
              onChange={(e) => set({ description: e.target.value })} className={inputCls} />
          </Field>
          <div className="flex justify-end gap-2">
            <button onClick={() => setForm(null)} className={btnGhost}>Cancel</button>
            <button disabled={save.isPending || !form.name.trim()}
              onClick={() => save.mutate(form)} className={btnPrimary}>
              {save.isPending ? "Saving…" : "Save category"}
            </button>
          </div>
        </Glass>
      )}

      {moveTarget && (
        <Glass className="space-y-3 p-4">
          <div className="font-semibold">Move products into “{moveTarget.name}”</div>
          <input value={moveSearch} onChange={(e) => setMoveSearch(e.target.value)}
            placeholder="Search products…" className={inputCls} />
          <div className="max-h-64 space-y-1 overflow-y-auto">
            {(moveProductsQ.data?.items ?? []).map((p) => (
              <Check key={p.id} label={`${p.name} (${p.category})`}
                checked={moveIds.includes(p.id)}
                onChange={(v) => setMoveIds((ids) =>
                  v ? [...ids, p.id] : ids.filter((x) => x !== p.id))} />
            ))}
            {moveProductsQ.isLoading && <div className="text-sm text-white/40">Loading…</div>}
            {moveProductsQ.isError && <Notice kind="error">{errMsg(moveProductsQ.error)}</Notice>}
          </div>
          <div className="flex justify-end gap-2">
            <button onClick={() => setMoveTarget(null)} className={btnGhost}>Cancel</button>
            <button disabled={move.isPending || !moveIds.length}
              onClick={() => move.mutate()} className={btnPrimary}>
              Move {moveIds.length || ""} products
            </button>
          </div>
        </Glass>
      )}

      {!items.length ? <Empty title="No categories yet" />
        : <div className="space-y-2">{roots.map((c) => row(c, 0))}</div>}
    </div>
  );
}
