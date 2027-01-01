import { useEffect, useMemo, useState } from "react";
import { Link } from "wouter";
import { useQuery } from "@tanstack/react-query";
import { Search, ArrowLeft, ChevronRight } from "lucide-react";
import { Layout } from "@/components/Layout";
import { Glass } from "@/components/Glass";
import { EmptyState, Skeleton } from "@/components/EmptyState";
import { api, ApiError, type ShopResponse, type Catalog, type CatalogDetail, type Product } from "@/lib/api";
import { ks, cn } from "@/lib/format";
import { haptic } from "@/lib/telegram";

const CATEGORY_ICONS: Record<string, string> = {
  "Mobile Legends": "🗡️",
  "PUBG Mobile": "🎯",
  "Free Fire": "🔥",
  "Genshin Impact": "🌟",
  "Valorant": "💥",
  "Steam": "🎮",
  "Google Play": "▶️",
  "App Store": "🍎",
  "Netflix": "🎬",
  "Spotify": "🎵",
  "PlayStation": "🕹️",
  "Xbox": "🎮",
};
function catIcon(name: string) {
  for (const [k, v] of Object.entries(CATEGORY_ICONS)) {
    if (name.toLowerCase().includes(k.toLowerCase())) return v;
  }
  return "🎮";
}

type NavState =
  | { view: "root" }
  | { view: "catalog"; catalogId: string; catalogName: string; parentId?: string; parentName?: string };

export default function ShopPage() {
  const [nav, setNav] = useState<NavState>({ view: "root" });
  const [q, setQ] = useState("");

  // Debounce search input 300ms before it drives the query / search view.
  // Clearing (or dropping to ≤1 char) exits search immediately.
  const [debouncedQ, setDebouncedQ] = useState("");
  useEffect(() => {
    const t = setTimeout(() => setDebouncedQ(q), 300);
    return () => clearTimeout(t);
  }, [q]);
  const searchTerm = q.trim().length > 1 ? debouncedQ.trim() : "";

  // Root catalogs
  const rootQ = useQuery({
    queryKey: ["catalogs"],
    queryFn: () => api.get<{ catalogs: Catalog[] }>("/catalogs"),
    staleTime: 5 * 60 * 1000,
  });

  // Announcement deep links can open a selected category directly. Resolve
  // against the live root catalog response so the storefront never relies on
  // stale category names or hard-coded IDs.
  useEffect(() => {
    const params = new URLSearchParams(window.location.search);
    const requestedId = params.get("categoryId");
    const requestedName = params.get("category");
    if (!requestedId && !requestedName) return;

    const match = rootQ.data?.catalogs?.find((catalog) =>
      requestedId
        ? catalog.id === requestedId
        : catalog.name.toLowerCase() === requestedName!.trim().toLowerCase()
    );
    if (match) {
      setNav({ view: "catalog", catalogId: match.id, catalogName: match.name });
    }
  }, [rootQ.data?.catalogs]);

  // Catalog detail (sub-catalogs + products) when drilling in
  const selectedId = nav.view === "catalog" ? nav.catalogId : null;
  const detailQ = useQuery({
    queryKey: ["catalog", selectedId],
    queryFn: () => api.get<CatalogDetail>(`/catalogs/${selectedId}`),
    enabled: selectedId !== null,
    staleTime: 5 * 60 * 1000,
  });

  // Search (global, not scoped to the open catalog)
  const searchQ = useQuery({
    queryKey: ["search", searchTerm],
    queryFn: () => api.get<ShopResponse>(`/products?search=${encodeURIComponent(searchTerm)}`),
    enabled: searchTerm.length > 1,
    staleTime: 60_000,
  });

  // ── Search view ────────────────────────────────────────────────────────────
  if (searchTerm.length > 1) {
    const results = searchQ.data?.products ?? [];
    return (
      <Layout title="Search" showNav>
        <div className="space-y-4 pt-1">
          <SearchBar q={q} setQ={setQ} onBack={() => setQ("")} placeholder="Search all products…" />
          {searchQ.isLoading ? (
            <ProductSkeleton />
          ) : searchQ.isError && !searchQ.data ? (
            <ErrorState
              title="Search failed"
              hint="Couldn't load results. Check your connection and try again."
              onRetry={() => searchQ.refetch()}
              retrying={searchQ.isFetching}
            />
          ) : results.length === 0 ? (
            <EmptyState title="No results" hint="Try a different search term." />
          ) : (
            <ProductGrid products={results} resetKey={`search:${searchTerm}`} />
          )}
        </div>
      </Layout>
    );
  }

  // ── Catalog drill-in view ──────────────────────────────────────────────────
  if (nav.view === "catalog") {
    const detail = detailQ.data;
    const hasSubCats = (detail?.subCatalogs?.length ?? 0) > 0;
    const hasProducts = (detail?.products?.length ?? 0) > 0;
    const isNotFound = detailQ.error instanceof ApiError && detailQ.error.status === 404;

    return (
      <Layout title={nav.catalogName} showNav>
        <div className="space-y-4 pt-1">
          <div className="flex items-center gap-2">
            <button
              onClick={() => {
                haptic("selection");
                if (nav.parentId) {
                  setNav({ view: "catalog", catalogId: nav.parentId, catalogName: nav.parentName! });
                } else {
                  setNav({ view: "root" });
                }
              }}
              className="pressable h-9 w-9 rounded-full glass border border-white/10 flex items-center justify-center flex-shrink-0"
            >
              <ArrowLeft className="h-4 w-4" />
            </button>
            {/* Search is global, so the placeholder must not claim it is
                scoped to this catalog. */}
            <SearchBar q={q} setQ={setQ} placeholder="Search all products…" />
          </div>

          {detailQ.isLoading ? (
            <div className="grid grid-cols-2 gap-3">
              {Array.from({ length: 4 }).map((_, i) => <Skeleton key={i} className="h-28" />)}
            </div>
          ) : detailQ.isError && !detail && !isNotFound ? (
            <ErrorState
              title="Couldn't load category"
              hint="Check your connection and try again."
              onRetry={() => detailQ.refetch()}
              retrying={detailQ.isFetching}
            />
          ) : !detail ? (
            <EmptyState title="Not found" hint="Category unavailable." />
          ) : (
            <>
              {hasSubCats && (
                <section className="space-y-3">
                  {hasProducts && (
                    <h3 className="text-sm font-semibold text-primary">Categories</h3>
                  )}
                  <div className="grid grid-cols-2 gap-3">
                    {detail.subCatalogs.map((sub) => (
                      <button
                        key={sub.id}
                        onClick={() => { haptic("selection"); setNav({ view: "catalog", catalogId: sub.id, catalogName: sub.name, parentId: nav.catalogId, parentName: nav.catalogName }); }}
                        className="pressable text-left"
                      >
                        <Glass className="p-4 flex flex-col gap-2 h-full">
                          <div className="w-12 h-12 rounded-xl overflow-hidden flex items-center justify-center text-2xl bg-white/5 flex-shrink-0">
                            {sub.imageUrl
                              ? <img src={sub.imageUrl} alt={sub.name} className="w-full h-full object-cover" />
                              : <span>{catIcon(sub.name)}</span>}
                          </div>
                          <div className="text-sm font-semibold leading-tight">{sub.name}</div>
                          <div className="mt-auto flex items-center justify-between gap-2">
                            {sub.productCount > 0 ? (
                              <span className="text-[10px] text-muted-foreground">
                                {sub.productCount} {sub.productCount === 1 ? "product" : "products"}
                              </span>
                            ) : <span />}
                            <ChevronRight className="h-3 w-3 text-muted-foreground flex-shrink-0" />
                          </div>
                        </Glass>
                      </button>
                    ))}
                  </div>
                </section>
              )}

              {/* Direct products show even when sub-catalogs exist. */}
              {hasProducts ? (
                <section className="space-y-3">
                  {hasSubCats && (
                    <h3 className="text-sm font-semibold text-primary">Products</h3>
                  )}
                  <ProductGrid products={detail.products} resetKey={`catalog:${nav.catalogId}`} />
                </section>
              ) : !hasSubCats ? (
                <EmptyState title="No products" hint="Nothing here yet." />
              ) : null}
            </>
          )}
        </div>
      </Layout>
    );
  }

  // ── Root catalog grid ──────────────────────────────────────────────────────
  const rootCatalogs = rootQ.data?.catalogs ?? [];

  return (
    <Layout title="Shop" showNav>
      <div className="space-y-4 pt-1">
        <SearchBar q={q} setQ={setQ} placeholder="Search games, packs…" />

        {rootQ.isLoading ? (
          <div className="grid grid-cols-2 gap-3">
            {Array.from({ length: 6 }).map((_, i) => <Skeleton key={i} className="h-28" />)}
          </div>
        ) : rootQ.isError && !rootQ.data ? (
          <ErrorState
            title="Couldn't load shop"
            hint="Check your connection and try again."
            onRetry={() => rootQ.refetch()}
            retrying={rootQ.isFetching}
          />
        ) : rootCatalogs.length === 0 ? (
          <EmptyState title="No categories yet" hint="Products will appear here." />
        ) : (
          <div className="grid grid-cols-2 gap-3">
            {rootCatalogs.map((cat) => {
              const hasSubs = (cat.subCatalogs?.length ?? 0) > 0;
              const totalCount = hasSubs
                ? (cat.subCatalogs ?? []).reduce((s, c) => s + c.productCount, 0)
                : cat.productCount;
              return (
                <button
                  key={cat.id}
                  onClick={() => { haptic("selection"); setNav({ view: "catalog", catalogId: cat.id, catalogName: cat.name }); }}
                  className="pressable text-left"
                  data-testid={`cat-${cat.name}`}
                >
                  <Glass className="p-4 flex flex-col gap-2 h-full">
                    <div className="w-12 h-12 rounded-xl overflow-hidden flex items-center justify-center text-2xl bg-white/5">
                      {cat.imageUrl
                        ? <img src={cat.imageUrl} alt={cat.name} className="w-full h-full object-cover" />
                        : <span>{catIcon(cat.name)}</span>}
                    </div>
                    <div className="text-sm font-semibold leading-tight">{cat.name}</div>
                    <div className="text-[10px] text-muted-foreground">
                      {hasSubs
                        ? `${cat.subCatalogs!.length} categories`
                        : `${totalCount} ${totalCount === 1 ? "product" : "products"}`}
                    </div>
                  </Glass>
                </button>
              );
            })}
          </div>
        )}
      </div>
    </Layout>
  );
}

// ── Sub-components ─────────────────────────────────────────────────────────

function ErrorState({ title, hint, onRetry, retrying }: {
  title: string;
  hint: string;
  onRetry: () => void;
  retrying?: boolean;
}) {
  return (
    <EmptyState
      icon={<span className="text-2xl">⚠️</span>}
      title={title}
      hint={hint}
      action={
        <button
          onClick={() => { haptic("selection"); onRetry(); }}
          disabled={retrying}
          className="pressable min-h-11 px-5 rounded-full bg-primary text-primary-foreground text-sm font-semibold disabled:opacity-50"
          data-testid="button-retry"
        >
          {retrying ? "Retrying…" : "Retry"}
        </button>
      }
    />
  );
}

function SearchBar({ q, setQ, placeholder, onBack }: {
  q: string;
  setQ: (v: string) => void;
  placeholder?: string;
  onBack?: () => void;
}) {
  return (
    <Glass className={cn("flex items-center gap-2 px-3 py-2", onBack && "flex-1")}>
      <Search className="h-4 w-4 text-muted-foreground flex-shrink-0" />
      <input
        value={q}
        onChange={(e) => setQ(e.target.value)}
        placeholder={placeholder ?? "Search…"}
        className="bg-transparent outline-none flex-1 text-sm placeholder:text-muted-foreground"
        data-testid="input-search"
      />
      {q && (
        <button onClick={() => setQ("")} className="text-muted-foreground text-xs">✕</button>
      )}
    </Glass>
  );
}

function ProductSkeleton() {
  return (
    <div className="grid grid-cols-2 gap-3">
      {Array.from({ length: 6 }).map((_, i) => <Skeleton key={i} className="h-44" />)}
    </div>
  );
}

type SortKey = "default" | "price-asc" | "price-desc" | "name";
const PAGE_SIZE = 24;

function ProductGrid({ products, resetKey }: { products: Product[]; resetKey: string }) {
  const [inStockOnly, setInStockOnly] = useState(false);
  const [sort, setSort] = useState<SortKey>("default");
  const [visibleCount, setVisibleCount] = useState(PAGE_SIZE);

  // Reset pagination whenever the catalog/search context or the
  // filter/sort changes, so a stale "load more" depth never carries over.
  useEffect(() => {
    setVisibleCount(PAGE_SIZE);
  }, [resetKey, inStockOnly, sort]);

  const filtered = useMemo(() => {
    const list = inStockOnly ? products.filter((p) => p.inStock) : [...products];
    // Default: in-stock first, out-of-stock last, stable within each group.
    // Explicit sorts: the chosen key is primary, availability is the
    // secondary tie-break (out-of-stock last within equal price/name).
    const byAvailability = (a: Product, b: Product) => Number(b.inStock) - Number(a.inStock);
    switch (sort) {
      case "price-asc":
        list.sort((a, b) => a.effectivePrice - b.effectivePrice || byAvailability(a, b));
        break;
      case "price-desc":
        list.sort((a, b) => b.effectivePrice - a.effectivePrice || byAvailability(a, b));
        break;
      case "name":
        list.sort((a, b) => a.name.localeCompare(b.name) || byAvailability(a, b));
        break;
      default:
        list.sort(byAvailability);
    }
    return list;
  }, [products, inStockOnly, sort]);

  const shown = filtered.slice(0, visibleCount);
  const hasMore = filtered.length > shown.length;

  return (
    <div className="space-y-3">
      {/* Grid controls: gold-accent pills, wrap on narrow screens,
          ≥44px touch height. */}
      <div className="flex flex-wrap items-center gap-2">
        <button
          onClick={() => { haptic("selection"); setInStockOnly((v) => !v); }}
          aria-pressed={inStockOnly}
          className={cn(
            "pressable min-h-11 px-4 rounded-full border text-sm font-medium",
            inStockOnly
              ? "bg-primary text-primary-foreground border-primary"
              : "glass border-primary/40 text-muted-foreground"
          )}
          data-testid="toggle-in-stock"
        >
          In stock only
        </button>
        <label className="glass flex min-h-11 items-center gap-2 rounded-full border border-primary/40 px-4 text-sm text-muted-foreground">
          <span>Sort</span>
          <select
            value={sort}
            onChange={(e) => setSort(e.target.value as SortKey)}
            className="min-h-11 bg-transparent font-medium text-foreground outline-none [color-scheme:dark]"
            aria-label="Sort products"
            data-testid="select-sort"
          >
            <option value="default">Default</option>
            <option value="price-asc">Price ↑</option>
            <option value="price-desc">Price ↓</option>
            <option value="name">Name</option>
          </select>
        </label>
        <span className="ml-auto text-xs text-muted-foreground">
          Showing {shown.length} of {filtered.length}{" "}
          {filtered.length === 1 ? "product" : "products"}
        </span>
      </div>

      {filtered.length === 0 ? (
        <EmptyState
          title="No in-stock products"
          hint="Turn off “In stock only” to see everything."
        />
      ) : (
        <>
          <div className="grid grid-cols-2 gap-3">
            {shown.map((p) => (
              <Link key={p.id} href={`/product/${p.id}`} data-testid={`product-${p.id}`}>
                <Glass className="pressable p-3 h-full flex flex-col">
                  <div className="aspect-square rounded-xl bg-white/5 mb-2 overflow-hidden flex items-center justify-center text-3xl">
                    {p.imageUrl
                      ? <img src={p.imageUrl} alt={p.name} className={cn("w-full h-full object-cover", !p.inStock && "opacity-50")} />
                      : <span className={cn(!p.inStock && "opacity-50")}>🎮</span>}
                  </div>
                  <div className="text-xs font-medium line-clamp-2 min-h-[2rem]">{p.name}</div>
                  {(p.planDuration || p.accountType) && (
                    <div className="mt-1 flex flex-wrap gap-1">
                      {p.planDuration && (
                        <span className="text-[10px] px-1.5 py-0.5 rounded-full bg-white/10 text-muted-foreground">🗓 {p.planDuration}</span>
                      )}
                      {p.accountType && (
                        <span className="text-[10px] px-1.5 py-0.5 rounded-full bg-white/10 text-muted-foreground">📌 {p.accountType}</span>
                      )}
                    </div>
                  )}
                  <div className="mt-auto pt-1 flex items-baseline gap-1">
                    <span className="text-sm font-bold text-primary">{ks(p.effectivePrice)}</span>
                    {p.onSale && (
                      <span className="text-[10px] line-through text-muted-foreground">
                        {ks(p.price)}
                      </span>
                    )}
                  </div>
                  {p.status === "coming_soon" ? (
                    <span className="mt-1 w-fit text-[10px] px-1.5 py-0.5 rounded-full bg-primary/15 text-primary border border-primary/30">
                      🔜 Coming Soon
                    </span>
                  ) : !p.inStock && (
                    <div className="text-[10px] text-rose-300 mt-0.5">Out of stock</div>
                  )}
                </Glass>
              </Link>
            ))}
          </div>

          {hasMore && (
            <button
              onClick={() => { haptic("selection"); setVisibleCount((c) => c + PAGE_SIZE); }}
              className="pressable min-h-11 w-full rounded-full border border-primary/50 text-primary text-sm font-semibold"
              data-testid="button-load-more"
            >
              Load more ({filtered.length - shown.length} remaining)
            </button>
          )}
        </>
      )}
    </div>
  );
}
