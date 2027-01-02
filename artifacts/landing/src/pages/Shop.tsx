import { useEffect, useMemo, useState } from "react";
import { Link, useLocation, useSearch } from "wouter";
import { useInfiniteQuery, useQuery } from "@tanstack/react-query";
import {
  ArrowLeft, ChevronRight, Gamepad2, Search, SlidersHorizontal, Sparkles,
  Store, X,
} from "lucide-react";
import { Layout } from "@/components/Layout";
import { Glass } from "@/components/Glass";
import { EmptyState, Skeleton } from "@/components/EmptyState";
import {
  CatalogTile, Chip, ErrorRetry, ProductCard, ProductGridSkeleton,
  SECTION_LABELS, catalogCount, useDebouncedValue,
} from "@/components/shop";
import {
  api, productsPath,
  type Availability, type Catalog, type CatalogDetail, type ProductClass,
  type ProductFacets, type ProductQuery, type ProductSort, type SectionKey,
  type ShopResponse,
} from "@/lib/api";
import { haptic } from "@/lib/telegram";

export type CatalogMode = "all" | "GAME" | "DIGITAL" | "search";

const PAGE_SIZE = 24;
const SORT_OPTIONS: { value: ProductSort; label: string }[] = [
  { value: "default", label: "Default" },
  { value: "sortOrder", label: "Catalogue order" },
  { value: "newest", label: "Newest" },
  { value: "price_asc", label: "Price: low to high" },
  { value: "price_desc", label: "Price: high to low" },
  { value: "name", label: "Name A–Z" },
];
const AVAILABILITY_OPTIONS: { value: Availability | "all"; label: string }[] = [
  { value: "all", label: "All" },
  { value: "in_stock", label: "In stock" },
  { value: "out_of_stock", label: "Out of stock" },
  { value: "coming_soon", label: "Coming soon" },
];
const SECTION_KEYS = Object.keys(SECTION_LABELS) as SectionKey[];

const MODE_META: Record<CatalogMode, { title: string; subtitle: string; path: string }> = {
  all: { title: "Shop", subtitle: "All products · ပစ္စည်းအားလုံး", path: "/shop" },
  GAME: { title: "Game", subtitle: "Game top-ups & credits · ဂိမ်းပစ္စည်းများ", path: "/game" },
  DIGITAL: { title: "Digital", subtitle: "Digital products & subscriptions · ဒစ်ဂျစ်တယ်ပစ္စည်းများ", path: "/digital" },
  search: { title: "Search", subtitle: "Search all products · ပစ္စည်းရှာရန်", path: "/search" },
};

interface Filters {
  q: string;
  catalogId: string | null;
  category: string | null;
  brand: string | null;
  region: string | null;
  availability: Availability | "all";
  minPrice: number | null;
  maxPrice: number | null;
  sort: ProductSort;
  section: SectionKey | null;
}

function parseFilters(search: string): Filters {
  const p = new URLSearchParams(search);
  const num = (key: string) => {
    const raw = p.get(key);
    if (raw === null || raw === "") return null;
    const n = Number(raw);
    return Number.isFinite(n) && n >= 0 ? n : null;
  };
  const availability = p.get("availability");
  const sort = p.get("sort");
  const section = p.get("section");
  return {
    q: p.get("q") ?? p.get("search") ?? "",
    // Legacy deep links: ?categoryId= (announcements) and ?category=<name>.
    catalogId: p.get("catalogId") ?? p.get("categoryId") ?? p.get("subcategoryId"),
    category: p.get("category"),
    brand: p.get("brand"),
    region: p.get("region"),
    availability:
      availability === "in_stock" || availability === "out_of_stock" ||
      availability === "coming_soon"
        ? availability
        : "all",
    minPrice: num("minPrice"),
    maxPrice: num("maxPrice"),
    sort: SORT_OPTIONS.some((o) => o.value === sort) ? (sort as ProductSort) : "default",
    section: SECTION_KEYS.includes(section as SectionKey) ? (section as SectionKey) : null,
  };
}

function findCatalog(catalogs: Catalog[], id: string | null): Catalog | null {
  if (!id) return null;
  for (const root of catalogs) {
    if (root.id === id) return root;
    const sub = root.subCatalogs?.find((s) => s.id === id);
    if (sub) return sub;
  }
  return null;
}

export function CatalogPage({ mode }: { mode: CatalogMode }) {
  const meta = MODE_META[mode];
  const productClass: ProductClass | undefined =
    mode === "GAME" || mode === "DIGITAL" ? mode : undefined;
  const [, navigate] = useLocation();
  const search = useSearch();
  const filters = useMemo(() => parseFilters(search), [search]);
  const [sheetOpen, setSheetOpen] = useState(false);

  /** URL is the source of truth for filters, so deep links/back work. */
  const updateParams = (patch: Record<string, string | null>) => {
    const params = new URLSearchParams(search);
    // Normalise legacy aliases away once we write the URL ourselves.
    if ("q" in patch) params.delete("search");
    if ("catalogId" in patch) {
      params.delete("categoryId");
      params.delete("subcategoryId");
    }
    for (const [key, value] of Object.entries(patch)) {
      if (value === null || value === "") params.delete(key);
      else params.set(key, value);
    }
    const qs = params.toString();
    navigate(qs ? `${meta.path}?${qs}` : meta.path, { replace: true });
  };

  // ── Search input (debounced into the URL) ────────────────────────────────
  const [input, setInput] = useState(filters.q);
  const debouncedInput = useDebouncedValue(input, 350);
  useEffect(() => {
    if (debouncedInput.trim() !== filters.q) {
      updateParams({ q: debouncedInput.trim() || null });
    }
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [debouncedInput]);
  // Keep the box in sync when the URL changes from elsewhere (chips, links).
  useEffect(() => {
    setInput((current) => (current.trim() === filters.q ? current : filters.q));
  }, [filters.q]);

  // ── Catalogs for this mode ───────────────────────────────────────────────
  const catalogsQ = useQuery({
    queryKey: ["catalogs", productClass ?? "all"],
    queryFn: () =>
      api.get<{ catalogs: Catalog[] }>(
        productClass ? `/catalogs?productClass=${productClass}` : "/catalogs"
      ),
    staleTime: 5 * 60_000,
  });
  const rootCatalogs = catalogsQ.data?.catalogs ?? [];
  const selectedFromList = findCatalog(rootCatalogs, filters.catalogId);

  // Resolve a legacy ?category=<name> link to its catalog once loaded.
  useEffect(() => {
    if (!filters.category || filters.catalogId || !catalogsQ.data) return;
    const wanted = filters.category.trim().toLowerCase();
    for (const root of rootCatalogs) {
      const hit =
        root.name.toLowerCase() === wanted
          ? root
          : root.subCatalogs?.find((s) => s.name.toLowerCase() === wanted);
      if (hit) {
        updateParams({ catalogId: hit.id, category: null });
        return;
      }
    }
    // No catalog with that name: keep category= as a product filter.
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [catalogsQ.data, filters.category, filters.catalogId]);

  // ── Selected catalog detail (subcategories + breadcrumb) ─────────────────
  const detailQ = useQuery({
    queryKey: ["catalog", filters.catalogId],
    queryFn: () => api.get<CatalogDetail>(`/catalogs/${filters.catalogId}?limit=1`),
    enabled: !!filters.catalogId,
    staleTime: 5 * 60_000,
  });
  const detail = detailQ.data;
  const selectedName = detail?.name ?? selectedFromList?.name ?? null;
  const parentId = detail?.parentCategoryId ?? selectedFromList?.parentCategoryId ?? null;
  const parentCatalog = findCatalog(rootCatalogs, parentId);
  const subCatalogs = detail?.subCatalogs ?? selectedFromList?.subCatalogs ?? [];

  // ── Products (server-filtered, paginated) ────────────────────────────────
  const query: ProductQuery = {
    search: filters.q || undefined,
    // A selected catalog is already class-scoped via the catalog list, and
    // its products may not carry productClass individually yet — filtering
    // by both would empty a correctly classified category.
    productClass: filters.catalogId ? undefined : productClass,
    catalogId: filters.catalogId ?? undefined,
    includeChildren: !!filters.catalogId,
    category: filters.catalogId ? undefined : filters.category ?? undefined,
    brand: filters.brand ?? undefined,
    region: filters.region ?? undefined,
    availability: filters.availability,
    minPrice: filters.minPrice ?? undefined,
    maxPrice: filters.maxPrice ?? undefined,
    section: filters.section ?? undefined,
    sort: filters.sort,
    limit: PAGE_SIZE,
  };
  const productsQ = useInfiniteQuery({
    queryKey: ["products", mode, query],
    queryFn: ({ pageParam }) =>
      api.get<ShopResponse>(productsPath({ ...query, page: pageParam })),
    initialPageParam: 1,
    getNextPageParam: (last) =>
      last.hasMore ? (last.page ?? 1) + 1 : undefined,
    staleTime: 60_000,
  });
  const pages = productsQ.data?.pages ?? [];
  const products = useMemo(() => {
    const seen = new Set<string>();
    return pages.flatMap((page) => page.products).filter((p) => {
      if (seen.has(p.id)) return false;
      seen.add(p.id);
      return true;
    });
  }, [pages]);
  const total = pages[0]?.total ?? products.length;
  const facets: ProductFacets | undefined = pages[0]?.facets;

  const activeFilterCount =
    (filters.brand ? 1 : 0) + (filters.region ? 1 : 0) +
    (filters.availability !== "all" ? 1 : 0) +
    (filters.minPrice !== null || filters.maxPrice !== null ? 1 : 0) +
    (filters.section ? 1 : 0) + (filters.sort !== "default" ? 1 : 0);

  const clearFilters = () =>
    updateParams({
      brand: null, region: null, availability: null, minPrice: null,
      maxPrice: null, section: null, sort: null,
    });

  const catalogProductTotal = rootCatalogs.reduce((sum, c) => sum + catalogCount(c), 0);
  const showCatalogTiles =
    !filters.catalogId && !filters.q &&
    (catalogsQ.isLoading || rootCatalogs.length > 0);

  return (
    <Layout title={meta.title} showNav>
      <div className="mx-auto max-w-6xl space-y-5 pb-6 pt-4">
        {/* Header */}
        <div className="flex items-center gap-3">
          {filters.catalogId && (
            <button
              aria-label="Back to categories"
              onClick={() => {
                haptic("selection");
                updateParams({ catalogId: parentId, category: null });
              }}
              className="pressable glass flex h-11 w-11 shrink-0 items-center justify-center rounded-full"
              data-testid="catalog-back"
            >
              <ArrowLeft className="h-5 w-5" />
            </button>
          )}
          <div className="min-w-0">
            <h1 className="flex items-center gap-2 truncate text-2xl font-black tracking-tight">
              {mode === "GAME" && <Gamepad2 className="h-6 w-6 shrink-0 text-primary" />}
              {mode === "DIGITAL" && <Sparkles className="h-6 w-6 shrink-0 text-primary" />}
              {mode === "all" && <Store className="h-6 w-6 shrink-0 text-primary" />}
              {mode === "search" && <Search className="h-6 w-6 shrink-0 text-primary" />}
              <span className="truncate">{selectedName ?? meta.title}</span>
            </h1>
            <p className="mt-0.5 text-xs text-muted-foreground">
              {selectedName
                ? detail?.description || meta.subtitle
                : catalogsQ.data && mode !== "search" && catalogProductTotal > 0
                  ? `${meta.subtitle} · ${catalogProductTotal} products`
                  : meta.subtitle}
            </p>
          </div>
        </div>

        {/* Breadcrumb */}
        {filters.catalogId && (
          <nav aria-label="Breadcrumb" className="flex flex-wrap items-center gap-1 text-xs text-muted-foreground">
            <button
              className="pressable min-h-8 rounded-full px-2 font-medium hover:text-primary"
              onClick={() => updateParams({ catalogId: null, category: null })}
            >
              {meta.title}
            </button>
            {parentCatalog && (
              <>
                <ChevronRight className="h-3.5 w-3.5" aria-hidden />
                <button
                  className="pressable min-h-8 rounded-full px-2 font-medium hover:text-primary"
                  onClick={() => updateParams({ catalogId: parentCatalog.id })}
                >
                  {parentCatalog.name}
                </button>
              </>
            )}
            <ChevronRight className="h-3.5 w-3.5" aria-hidden />
            <span className="px-2 font-semibold text-primary">{selectedName ?? "Category"}</span>
          </nav>
        )}

        {filters.catalogId && detailQ.isError && !detail && (
          <ErrorRetry
            title="Couldn't load this category"
            onRetry={() => detailQ.refetch()}
            retrying={detailQ.isFetching}
          />
        )}

        {/* Search + filter toolbar */}
        <div className="flex items-center gap-2">
          <Glass className="flex min-h-12 flex-1 items-center gap-2 px-3.5">
            <Search className="h-4 w-4 shrink-0 text-muted-foreground" />
            <input
              value={input}
              onChange={(e) => setInput(e.target.value)}
              placeholder={
                mode === "GAME" ? "Search games, packs…"
                : mode === "DIGITAL" ? "Search digital products…"
                : "Search all products…"
              }
              className="min-w-0 flex-1 bg-transparent text-sm outline-none placeholder:text-muted-foreground"
              data-testid="input-search"
              enterKeyHint="search"
              autoFocus={mode === "search" && !filters.q}
            />
            {input && (
              <button
                aria-label="Clear search"
                onClick={() => setInput("")}
                className="pressable flex h-8 w-8 shrink-0 items-center justify-center rounded-full text-muted-foreground"
              >
                <X className="h-4 w-4" />
              </button>
            )}
          </Glass>
          <button
            onClick={() => { haptic("selection"); setSheetOpen(true); }}
            className="pressable glass relative flex min-h-12 shrink-0 items-center gap-2 rounded-2xl border border-primary/40 px-4 text-sm font-semibold"
            data-testid="button-filters"
            aria-haspopup="dialog"
          >
            <SlidersHorizontal className="h-4 w-4 text-primary" />
            <span className="hidden sm:inline">Filters</span>
            {activeFilterCount > 0 && (
              <span className="absolute -right-1.5 -top-1.5 flex h-5 min-w-5 items-center justify-center rounded-full bg-primary px-1 text-[10px] font-bold text-primary-foreground">
                {activeFilterCount}
              </span>
            )}
          </button>
        </div>

        {/* Active filter chips */}
        {(activeFilterCount > 0 || filters.category) && (
          <div className="scrollbar-hide -mx-4 flex gap-2 overflow-x-auto px-4">
            {filters.category && !filters.catalogId && (
              <RemovableChip label={filters.category} onRemove={() => updateParams({ category: null })} />
            )}
            {filters.section && (
              <RemovableChip
                label={SECTION_LABELS[filters.section].title}
                onRemove={() => updateParams({ section: null })}
              />
            )}
            {filters.brand && (
              <RemovableChip label={filters.brand} onRemove={() => updateParams({ brand: null })} />
            )}
            {filters.region && (
              <RemovableChip label={filters.region} onRemove={() => updateParams({ region: null })} />
            )}
            {filters.availability !== "all" && (
              <RemovableChip
                label={AVAILABILITY_OPTIONS.find((o) => o.value === filters.availability)?.label ?? filters.availability}
                onRemove={() => updateParams({ availability: null })}
              />
            )}
            {(filters.minPrice !== null || filters.maxPrice !== null) && (
              <RemovableChip
                label={`${filters.minPrice?.toLocaleString() ?? "0"} – ${filters.maxPrice?.toLocaleString() ?? "∞"} KS`}
                onRemove={() => updateParams({ minPrice: null, maxPrice: null })}
              />
            )}
            {filters.sort !== "default" && (
              <RemovableChip
                label={SORT_OPTIONS.find((o) => o.value === filters.sort)?.label ?? filters.sort}
                onRemove={() => updateParams({ sort: null })}
              />
            )}
            <button
              onClick={clearFilters}
              className="pressable min-h-11 shrink-0 rounded-full px-3 text-sm font-medium text-primary"
            >
              Clear all
            </button>
          </div>
        )}

        {/* Subcategory browsing */}
        {filters.catalogId && subCatalogs.length > 0 && (
          <section className="space-y-2">
            <h2 className="text-sm font-semibold text-primary">Categories</h2>
            <div className="grid grid-cols-2 gap-3 sm:grid-cols-3 lg:grid-cols-4">
              {subCatalogs.map((sub) => (
                <CatalogTile
                  key={sub.id}
                  catalog={sub}
                  onClick={() => updateParams({ catalogId: sub.id, category: null })}
                />
              ))}
            </div>
          </section>
        )}

        {/* Root catalog tiles */}
        {showCatalogTiles && (
          <section className="space-y-2">
            <h2 className="text-sm font-semibold text-primary">
              {mode === "search" ? "Browse categories" : "Categories"}
            </h2>
            {catalogsQ.isLoading ? (
              <div className="grid grid-cols-2 gap-3 sm:grid-cols-3 lg:grid-cols-4">
                {Array.from({ length: 4 }).map((_, i) => <Skeleton key={i} className="h-32" />)}
              </div>
            ) : (
              <div className="grid grid-cols-2 gap-3 sm:grid-cols-3 lg:grid-cols-4">
                {rootCatalogs.map((cat) => (
                  <CatalogTile
                    key={cat.id}
                    catalog={cat}
                    onClick={() => updateParams({ catalogId: cat.id, category: null })}
                  />
                ))}
              </div>
            )}
          </section>
        )}
        {catalogsQ.isError && !catalogsQ.data && !filters.catalogId && (
          <ErrorRetry
            title="Couldn't load categories"
            onRetry={() => catalogsQ.refetch()}
            retrying={catalogsQ.isFetching}
          />
        )}

        {/* Products */}
        <section className="space-y-3">
          <div className="flex items-center justify-between gap-3">
            <h2 className="text-sm font-semibold text-primary">
              {filters.q
                ? `Results for “${filters.q}”`
                : selectedName
                  ? `Products in ${selectedName}`
                  : mode === "search"
                    ? "All products"
                    : `${meta.title} products`}
            </h2>
            {!productsQ.isLoading && productsQ.data && (
              <span className="shrink-0 text-xs text-muted-foreground">
                Showing {products.length} of {total}
              </span>
            )}
          </div>

          {productsQ.isLoading ? (
            <ProductGridSkeleton />
          ) : productsQ.isError && !productsQ.data ? (
            <ErrorRetry
              title="Couldn't load products"
              onRetry={() => productsQ.refetch()}
              retrying={productsQ.isFetching}
            />
          ) : products.length === 0 ? (
            <EmptyState
              icon={<Search className="h-8 w-8" />}
              title={filters.q ? "No results" : "No products here yet"}
              hint={
                filters.q
                  ? "Try a different search term. · အခြားစကားလုံးဖြင့် ရှာကြည့်ပါ"
                  : mode === "GAME" || mode === "DIGITAL"
                    ? "Nothing is classified here yet — everything is still in the full shop."
                    : "Nothing here yet. · ပစ္စည်းမရှိသေးပါ"
              }
              action={
                activeFilterCount > 0 || filters.q || filters.category ? (
                  <button
                    onClick={() => {
                      setInput("");
                      updateParams({
                        q: null, category: null, brand: null, region: null,
                        availability: null, minPrice: null, maxPrice: null,
                        section: null, sort: null,
                      });
                    }}
                    className="pressable min-h-11 rounded-full bg-primary px-5 text-sm font-semibold text-primary-foreground"
                  >
                    Clear search & filters
                  </button>
                ) : mode === "GAME" || mode === "DIGITAL" ? (
                  <Link
                    href="/shop"
                    className="pressable inline-flex min-h-11 items-center rounded-full bg-primary px-5 text-sm font-semibold text-primary-foreground"
                  >
                    Browse all products
                  </Link>
                ) : undefined
              }
            />
          ) : (
            <>
              <div className="grid grid-cols-2 gap-3 sm:grid-cols-3 lg:grid-cols-4">
                {products.map((p) => <ProductCard key={p.id} product={p} />)}
              </div>
              {productsQ.hasNextPage && (
                <button
                  onClick={() => { haptic("selection"); productsQ.fetchNextPage(); }}
                  disabled={productsQ.isFetchingNextPage}
                  className="pressable min-h-12 w-full rounded-full border border-primary/50 text-sm font-semibold text-primary disabled:opacity-50"
                  data-testid="button-load-more"
                >
                  {productsQ.isFetchingNextPage
                    ? "Loading…"
                    : `Load more (${total - products.length} remaining)`}
                </button>
              )}
              {productsQ.isFetchNextPageError && (
                <ErrorRetry
                  title="Couldn't load more"
                  onRetry={() => productsQ.fetchNextPage()}
                  retrying={productsQ.isFetchingNextPage}
                />
              )}
            </>
          )}
        </section>
      </div>

      {sheetOpen && (
        <FilterSheet
          filters={filters}
          facets={facets}
          onClose={() => setSheetOpen(false)}
          onApply={(patch) => {
            updateParams(patch);
            setSheetOpen(false);
          }}
        />
      )}
    </Layout>
  );
}

function RemovableChip({ label, onRemove }: { label: string; onRemove: () => void }) {
  return (
    <span className="inline-flex min-h-11 shrink-0 items-center gap-1 rounded-full border border-primary/50 bg-primary/15 pl-4 pr-1.5 text-sm font-medium text-primary">
      {label}
      <button
        aria-label={`Remove ${label} filter`}
        onClick={() => { haptic("selection"); onRemove(); }}
        className="pressable flex h-8 w-8 items-center justify-center rounded-full"
      >
        <X className="h-4 w-4" />
      </button>
    </span>
  );
}

/** Mobile bottom sheet for sort / availability / brand / region / price. */
function FilterSheet({
  filters, facets, onClose, onApply,
}: {
  filters: Filters;
  facets?: ProductFacets;
  onClose: () => void;
  onApply: (patch: Record<string, string | null>) => void;
}) {
  const [sort, setSort] = useState<ProductSort>(filters.sort);
  const [availability, setAvailability] = useState<Availability | "all">(filters.availability);
  const [brand, setBrand] = useState<string | null>(filters.brand);
  const [region, setRegion] = useState<string | null>(filters.region);
  const [section, setSection] = useState<SectionKey | null>(filters.section);
  const [minPrice, setMinPrice] = useState(filters.minPrice?.toString() ?? "");
  const [maxPrice, setMaxPrice] = useState(filters.maxPrice?.toString() ?? "");

  useEffect(() => {
    const onKey = (e: KeyboardEvent) => { if (e.key === "Escape") onClose(); };
    document.addEventListener("keydown", onKey);
    const prevOverflow = document.body.style.overflow;
    document.body.style.overflow = "hidden";
    return () => {
      document.removeEventListener("keydown", onKey);
      document.body.style.overflow = prevOverflow;
    };
  }, [onClose]);

  const min = minPrice.trim() === "" ? null : Number(minPrice);
  const max = maxPrice.trim() === "" ? null : Number(maxPrice);
  const priceInvalid =
    (min !== null && (!Number.isFinite(min) || min < 0)) ||
    (max !== null && (!Number.isFinite(max) || max < 0)) ||
    (min !== null && max !== null && min > max);

  const reset = () => {
    setSort("default");
    setAvailability("all");
    setBrand(null);
    setRegion(null);
    setSection(null);
    setMinPrice("");
    setMaxPrice("");
  };

  return (
    <div className="fixed inset-0 z-[60]" role="dialog" aria-modal="true" aria-label="Filter and sort products">
      <button
        aria-label="Close filters"
        onClick={onClose}
        className="absolute inset-0 h-full w-full bg-black/70 backdrop-blur-sm"
      />
      <div className="sheet-enter absolute inset-x-0 bottom-0 mx-auto flex max-h-[88dvh] w-full max-w-lg flex-col rounded-t-[1.75rem] border border-primary/25 bg-[#14100B] shadow-2xl">
        <div className="flex items-center justify-between px-5 pb-2 pt-4">
          <h2 className="text-base font-bold">Filter & sort</h2>
          <button
            aria-label="Close"
            onClick={onClose}
            className="pressable glass flex h-11 w-11 items-center justify-center rounded-full"
          >
            <X className="h-5 w-5" />
          </button>
        </div>

        <div className="flex-1 space-y-6 overflow-y-auto px-5 py-3">
          <SheetSection title="Sort by">
            <div className="flex flex-wrap gap-2">
              {SORT_OPTIONS.map((o) => (
                <Chip key={o.value} active={sort === o.value} onClick={() => setSort(o.value)}>
                  {o.label}
                </Chip>
              ))}
            </div>
          </SheetSection>

          <SheetSection title="Availability">
            <div className="flex flex-wrap gap-2">
              {AVAILABILITY_OPTIONS.map((o) => (
                <Chip
                  key={o.value}
                  active={availability === o.value}
                  onClick={() => setAvailability(o.value)}
                >
                  {o.label}
                </Chip>
              ))}
            </div>
          </SheetSection>

          <SheetSection title="Collection">
            <div className="flex flex-wrap gap-2">
              {SECTION_KEYS.map((key) => (
                <Chip
                  key={key}
                  active={section === key}
                  onClick={() => setSection(section === key ? null : key)}
                >
                  {SECTION_LABELS[key].title}
                </Chip>
              ))}
            </div>
          </SheetSection>

          {facets && facets.brands.length > 0 && (
            <SheetSection title="Brand">
              <div className="flex flex-wrap gap-2">
                {facets.brands.map((f) => (
                  <Chip
                    key={f.name}
                    active={brand === f.name}
                    onClick={() => setBrand(brand === f.name ? null : f.name)}
                  >
                    {f.name} <span className="text-[11px] opacity-70">{f.count}</span>
                  </Chip>
                ))}
              </div>
            </SheetSection>
          )}

          {facets && facets.regions.length > 0 && (
            <SheetSection title="Region">
              <div className="flex flex-wrap gap-2">
                {facets.regions.map((f) => (
                  <Chip
                    key={f.name}
                    active={region === f.name}
                    onClick={() => setRegion(region === f.name ? null : f.name)}
                  >
                    {f.name} <span className="text-[11px] opacity-70">{f.count}</span>
                  </Chip>
                ))}
              </div>
            </SheetSection>
          )}

          <SheetSection title="Price (KS)">
            <div className="flex items-center gap-2">
              <input
                value={minPrice}
                onChange={(e) => setMinPrice(e.target.value.replace(/[^\d]/g, ""))}
                inputMode="numeric"
                placeholder={facets?.priceRange ? `Min ${facets.priceRange.min.toLocaleString()}` : "Min"}
                aria-label="Minimum price"
                className="min-h-12 w-full min-w-0 rounded-xl border border-white/10 bg-white/5 px-3 text-sm outline-none focus:border-primary"
              />
              <span className="text-muted-foreground" aria-hidden>–</span>
              <input
                value={maxPrice}
                onChange={(e) => setMaxPrice(e.target.value.replace(/[^\d]/g, ""))}
                inputMode="numeric"
                placeholder={facets?.priceRange ? `Max ${facets.priceRange.max.toLocaleString()}` : "Max"}
                aria-label="Maximum price"
                className="min-h-12 w-full min-w-0 rounded-xl border border-white/10 bg-white/5 px-3 text-sm outline-none focus:border-primary"
              />
            </div>
            {priceInvalid && (
              <p className="mt-2 text-xs text-rose-300">Min price must not be higher than max price.</p>
            )}
          </SheetSection>
        </div>

        <div className="flex gap-3 border-t border-white/10 px-5 pb-[max(16px,env(safe-area-inset-bottom))] pt-3">
          <button
            onClick={reset}
            className="pressable min-h-12 flex-1 rounded-full border border-primary/50 text-sm font-semibold text-primary"
          >
            Reset
          </button>
          <button
            disabled={priceInvalid}
            onClick={() =>
              onApply({
                sort: sort === "default" ? null : sort,
                availability: availability === "all" ? null : availability,
                brand,
                region,
                section,
                minPrice: min === null ? null : String(min),
                maxPrice: max === null ? null : String(max),
              })
            }
            className="pressable min-h-12 flex-[2] rounded-full bg-primary text-sm font-bold text-primary-foreground disabled:opacity-40"
            data-testid="button-apply-filters"
          >
            Show results
          </button>
        </div>
      </div>
    </div>
  );
}

function SheetSection({ title, children }: { title: string; children: React.ReactNode }) {
  return (
    <section>
      <h3 className="mb-2.5 text-xs font-semibold uppercase tracking-wider text-muted-foreground">
        {title}
      </h3>
      {children}
    </section>
  );
}

export default function ShopPage() {
  return <CatalogPage mode="all" />;
}
export function GamePage() {
  return <CatalogPage mode="GAME" />;
}
export function DigitalPage() {
  return <CatalogPage mode="DIGITAL" />;
}
export function SearchPage() {
  return <CatalogPage mode="search" />;
}
