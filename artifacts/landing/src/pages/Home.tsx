import { useMemo, useState } from "react";
import { useQuery } from "@tanstack/react-query";
import { Link, useLocation } from "wouter";
import {
  ChevronRight, ClipboardList, Crown, Gamepad2, Plus, Search, Sparkles,
  Store, Wallet as WalletIcon, X,
} from "lucide-react";
import { Layout } from "@/components/Layout";
import { Glass } from "@/components/Glass";
import { EmptyState, Skeleton } from "@/components/EmptyState";
import {
  CatalogTile, ErrorRetry, PriceBlock, ProductImage, ProductRow,
  SECTION_LABELS, SectionHeader, catalogCount, useDebouncedValue,
} from "@/components/shop";
import {
  api, productsPath,
  type Banner, type Catalog, type Me, type SectionKey,
  type SectionsResponse, type ShopResponse,
} from "@/lib/api";
import { coin, ks } from "@/lib/format";
import { getTg, haptic } from "@/lib/telegram";

const SECTION_ORDER: SectionKey[] = [
  "flashSale", "featured", "bestSeller", "popular", "newArrival", "specialOffer",
];

export default function HomePage() {
  const [, navigate] = useLocation();
  const [input, setInput] = useState("");
  const debounced = useDebouncedValue(input.trim(), 350);

  const meQ = useQuery({ queryKey: ["me"], queryFn: () => api.get<Me>("/me") });
  const bannersQ = useQuery({
    queryKey: ["banners"],
    queryFn: () => api.get<{ banners: Banner[] }>("/banners"),
    staleTime: 60_000,
  });
  const sectionsQ = useQuery({
    queryKey: ["sections"],
    queryFn: () => api.get<SectionsResponse>("/sections?limit=10"),
    staleTime: 60_000,
  });
  const gameCatalogsQ = useQuery({
    queryKey: ["catalogs", "GAME"],
    queryFn: () => api.get<{ catalogs: Catalog[] }>("/catalogs?productClass=GAME"),
    staleTime: 5 * 60_000,
  });
  const digitalCatalogsQ = useQuery({
    queryKey: ["catalogs", "DIGITAL"],
    queryFn: () => api.get<{ catalogs: Catalog[] }>("/catalogs?productClass=DIGITAL"),
    staleTime: 5 * 60_000,
  });
  const allCatalogsQ = useQuery({
    queryKey: ["catalogs", "all"],
    queryFn: () => api.get<{ catalogs: Catalog[] }>("/catalogs"),
    staleTime: 5 * 60_000,
  });
  // Live search preview (debounced); full results live on /search.
  const previewQ = useQuery({
    queryKey: ["search-preview", debounced],
    queryFn: () =>
      api.get<ShopResponse>(productsPath({ search: debounced, limit: 6 })),
    enabled: debounced.length > 1,
    staleTime: 30_000,
  });

  const banners = bannersQ.data?.banners ?? [];
  const sections = sectionsQ.data?.sections ?? {};
  const visibleSections = SECTION_ORDER.filter((key) => (sections[key]?.length ?? 0) > 0);
  const gameCount = useMemo(
    () => (gameCatalogsQ.data?.catalogs ?? []).reduce((s, c) => s + catalogCount(c), 0),
    [gameCatalogsQ.data]
  );
  const digitalCount = useMemo(
    () => (digitalCatalogsQ.data?.catalogs ?? []).reduce((s, c) => s + catalogCount(c), 0),
    [digitalCatalogsQ.data]
  );
  const rootCatalogs = allCatalogsQ.data?.catalogs ?? [];
  const unclassified = rootCatalogs.filter((c) => !c.productClass);
  const preview = previewQ.data?.products ?? [];

  const goSearch = () => {
    const q = input.trim();
    navigate(q ? `/search?q=${encodeURIComponent(q)}` : "/search");
  };

  return (
    <Layout showNav>
      <div className="mx-auto max-w-6xl space-y-7 pb-6 pt-4">
        {/* Branding + wallet */}
        <section className="space-y-4">
          <div>
            <p className="text-[11px] font-semibold uppercase tracking-[.25em] text-primary">
              Mental Gaming Store
            </p>
            <h1 className="mt-1 text-2xl font-black tracking-tight sm:text-3xl">
              {meQ.data?.firstName
                ? `မင်္ဂလာပါ, ${meQ.data.firstName} 👋`
                : "Game & digital store"}
            </h1>
            <p className="mt-1 text-sm text-muted-foreground">
              Game top-ups, gift cards and digital products — ဂိမ်းနဲ့ ဒစ်ဂျစ်တယ်ပစ္စည်းများ
            </p>
          </div>

          {meQ.isLoading ? (
            <Skeleton className="h-32" />
          ) : meQ.data ? (
            <Glass variant="blue" className="p-5">
              <div className="flex flex-wrap items-start justify-between gap-3">
                <div>
                  <div className="flex items-center gap-1.5 text-[11px] font-semibold uppercase tracking-wider text-white/70">
                    <WalletIcon className="h-3.5 w-3.5" /> Wallet balance
                  </div>
                  <div className="mt-1 text-3xl font-black" data-testid="home-balance">
                    {ks(meQ.data.balanceKS)}
                  </div>
                  <div className="mt-0.5 text-sm text-white/80">+ {coin(meQ.data.balanceCoin)}</div>
                </div>
                <span className="inline-flex items-center gap-1 rounded-full border border-primary/40 bg-black/40 px-2.5 py-1 text-xs font-semibold text-primary">
                  <Crown className="h-3.5 w-3.5" /> {meQ.data.tier} member
                </span>
              </div>
              <div className="mt-4 flex gap-2">
                <Link
                  href="/topup"
                  onClick={() => haptic("selection")}
                  className="pressable flex min-h-12 flex-1 items-center justify-center gap-1.5 rounded-xl bg-primary text-sm font-bold text-primary-foreground"
                >
                  <Plus className="h-4 w-4" /> Top up
                </Link>
                <Link
                  href="/wallet"
                  onClick={() => haptic("selection")}
                  className="pressable glass-strong flex min-h-12 flex-1 items-center justify-center gap-1.5 rounded-xl text-sm font-semibold"
                >
                  <WalletIcon className="h-4 w-4" /> Wallet
                </Link>
                <Link
                  href="/orders"
                  onClick={() => haptic("selection")}
                  className="pressable glass-strong flex min-h-12 flex-1 items-center justify-center gap-1.5 rounded-xl text-sm font-semibold"
                >
                  <ClipboardList className="h-4 w-4" /> Orders
                </Link>
              </div>
            </Glass>
          ) : (
            <ErrorRetry
              title="Couldn't load your wallet"
              onRetry={() => meQ.refetch()}
              retrying={meQ.isFetching}
            />
          )}
        </section>

        {/* Search with live preview */}
        <section className="relative">
          <Glass className="flex min-h-13 items-center gap-2 px-4 py-1">
            <Search className="h-5 w-5 shrink-0 text-muted-foreground" />
            <input
              value={input}
              onChange={(e) => setInput(e.target.value)}
              onKeyDown={(e) => { if (e.key === "Enter") goSearch(); }}
              placeholder="Search games, gift cards, subscriptions…"
              className="min-h-11 min-w-0 flex-1 bg-transparent text-sm outline-none placeholder:text-muted-foreground"
              data-testid="input-home-search"
              enterKeyHint="search"
            />
            {input && (
              <button
                aria-label="Clear search"
                onClick={() => setInput("")}
                className="pressable flex h-9 w-9 shrink-0 items-center justify-center rounded-full text-muted-foreground"
              >
                <X className="h-4 w-4" />
              </button>
            )}
          </Glass>
          {debounced.length > 1 && (
            <Glass variant="strong" className="absolute inset-x-0 top-full z-30 mt-2 overflow-hidden p-1.5">
              {previewQ.isLoading ? (
                <div className="space-y-1 p-1">
                  <Skeleton className="h-12" />
                  <Skeleton className="h-12" />
                </div>
              ) : previewQ.isError && !previewQ.data ? (
                <button
                  onClick={() => previewQ.refetch()}
                  className="pressable min-h-11 w-full rounded-xl px-3 text-left text-sm text-rose-300"
                >
                  Search failed — tap to retry
                </button>
              ) : preview.length === 0 ? (
                <div className="px-3 py-3 text-sm text-muted-foreground">
                  No products match “{debounced}”.
                </div>
              ) : (
                <>
                  {preview.map((p) => (
                    <Link
                      key={p.id}
                      href={`/product/${p.id}`}
                      onClick={() => haptic("selection")}
                      className="pressable flex min-h-12 items-center gap-3 rounded-xl px-2 py-1.5 hover:bg-white/5"
                    >
                      <ProductImage
                        src={p.imageUrl}
                        alt={p.name}
                        emoji={p.emoji}
                        className="h-10 w-10 shrink-0 rounded-lg text-lg"
                      />
                      <span className="min-w-0 flex-1">
                        <span className="block truncate text-sm font-medium">{p.name}</span>
                        <span className="block truncate text-[11px] text-muted-foreground">
                          {p.category}
                          {p.region ? ` · ${p.region}` : ""}
                        </span>
                      </span>
                      <PriceBlock product={p} />
                    </Link>
                  ))}
                  <button
                    onClick={goSearch}
                    className="pressable flex min-h-11 w-full items-center justify-center gap-1 rounded-xl text-sm font-semibold text-primary"
                  >
                    See all results <ChevronRight className="h-4 w-4" />
                  </button>
                </>
              )}
            </Glass>
          )}
        </section>

        {/* Admin banners — real data only; nothing renders when none are live */}
        {banners.length > 0 && (
          <section aria-label="Announcements">
            <div className="scrollbar-hide -mx-4 flex snap-x gap-3 overflow-x-auto px-4">
              {banners.map((banner) => (
                <BannerCard key={banner.id} banner={banner} />
              ))}
            </div>
          </section>
        )}

        {/* Game / Digital entry cards */}
        <section className="space-y-3">
          <SectionHeader eyebrow="Browse" title="Shop by type" />
          <div className="grid grid-cols-2 gap-3">
            <ClassCard
              href="/game"
              icon={<Gamepad2 className="h-7 w-7" />}
              title="Game"
              subtitle="ဂိမ်းပစ္စည်းများ"
              count={gameCatalogsQ.data && gameCount > 0 ? gameCount : null}
              loading={gameCatalogsQ.isLoading}
            />
            <ClassCard
              href="/digital"
              icon={<Sparkles className="h-7 w-7" />}
              title="Digital"
              subtitle="ဒစ်ဂျစ်တယ်ပစ္စည်းများ"
              count={digitalCatalogsQ.data && digitalCount > 0 ? digitalCount : null}
              loading={digitalCatalogsQ.isLoading}
            />
          </div>
          {unclassified.length > 0 && (
            <Link
              href="/shop"
              onClick={() => haptic("selection")}
              className="pressable glass flex min-h-12 items-center gap-3 rounded-2xl px-4 text-sm font-medium"
            >
              <Store className="h-5 w-5 shrink-0 text-primary" />
              <span className="flex-1">Browse everything in the full shop</span>
              <ChevronRight className="h-4 w-4 text-muted-foreground" />
            </Link>
          )}
        </section>

        {/* Flag-backed sections — hidden entirely when nothing is flagged */}
        {sectionsQ.isLoading ? (
          <section className="space-y-3" aria-label="Loading sections">
            <Skeleton className="h-6 w-40" />
            <div className="flex gap-3 overflow-hidden">
              {Array.from({ length: 3 }).map((_, i) => (
                <Skeleton key={i} className="aspect-[3/4] w-40 shrink-0" />
              ))}
            </div>
          </section>
        ) : sectionsQ.isError && !sectionsQ.data ? (
          <ErrorRetry
            title="Couldn't load featured products"
            onRetry={() => sectionsQ.refetch()}
            retrying={sectionsQ.isFetching}
          />
        ) : (
          visibleSections.map((key) => (
            <section key={key} className="space-y-3">
              <SectionHeader
                eyebrow={SECTION_LABELS[key].eyebrow}
                title={SECTION_LABELS[key].title}
                actionHref={`/search?section=${key}`}
              />
              <ProductRow products={sections[key] ?? []} />
            </section>
          ))
        )}

        {/* Categories */}
        <section className="space-y-3">
          <SectionHeader eyebrow="Explore" title="Categories" actionHref="/shop" actionLabel="View all" />
          {allCatalogsQ.isLoading ? (
            <div className="grid grid-cols-2 gap-3 sm:grid-cols-3 lg:grid-cols-4">
              {Array.from({ length: 4 }).map((_, i) => <Skeleton key={i} className="h-32" />)}
            </div>
          ) : allCatalogsQ.isError && !allCatalogsQ.data ? (
            <ErrorRetry
              title="Couldn't load categories"
              onRetry={() => allCatalogsQ.refetch()}
              retrying={allCatalogsQ.isFetching}
            />
          ) : rootCatalogs.length === 0 ? (
            <EmptyState
              title="No categories yet"
              hint="Products will appear here once categories are set up."
            />
          ) : (
            <div className="grid grid-cols-2 gap-3 sm:grid-cols-3 lg:grid-cols-4">
              {rootCatalogs.slice(0, 8).map((cat) => (
                <CatalogTile
                  key={cat.id}
                  catalog={cat}
                  href={
                    cat.productClass === "GAME"
                      ? `/game?catalogId=${cat.id}`
                      : cat.productClass === "DIGITAL"
                        ? `/digital?catalogId=${cat.id}`
                        : `/shop?catalogId=${cat.id}`
                  }
                />
              ))}
            </div>
          )}
        </section>
      </div>
    </Layout>
  );
}

function ClassCard({
  href, icon, title, subtitle, count, loading,
}: {
  href: string;
  icon: React.ReactNode;
  title: string;
  subtitle: string;
  count: number | null;
  loading?: boolean;
}) {
  return (
    <Link href={href} onClick={() => haptic("selection")} className="block" data-testid={`class-${title.toLowerCase()}`}>
      <Glass variant="blue" className="pressable flex h-full flex-col gap-2 p-5">
        <span className="grid h-12 w-12 place-items-center rounded-2xl bg-primary text-primary-foreground">
          {icon}
        </span>
        <span className="text-lg font-black tracking-tight">{title}</span>
        <span className="text-xs text-muted-foreground">{subtitle}</span>
        <span className="mt-auto flex items-center justify-between pt-1 text-xs font-medium text-primary">
          {loading ? "Loading…" : count !== null ? `${count} products` : "Browse"}
          <ChevronRight className="h-4 w-4" />
        </span>
      </Glass>
    </Link>
  );
}

function BannerCard({ banner }: { banner: Banner }) {
  const [, navigate] = useLocation();
  const open = () => {
    haptic("selection");
    if (banner.targetType === "product" && banner.targetId) {
      navigate(`/product/${banner.targetId}`);
    } else if (banner.targetType === "category" && banner.targetId) {
      navigate(`/shop?catalogId=${encodeURIComponent(banner.targetId)}`);
    } else if (banner.targetType === "url" && banner.targetId) {
      // Only follow https links an admin configured; never javascript: etc.
      try {
        const url = new URL(banner.targetId);
        if (url.protocol !== "https:") return;
        const tg = getTg();
        if (tg && (url.hostname === "t.me" || url.hostname.endsWith(".t.me"))) {
          tg.openTelegramLink(url.href);
        } else {
          window.open(url.href, "_blank", "noopener,noreferrer");
        }
      } catch {
        /* invalid URL: do nothing */
      }
    } else {
      navigate("/shop");
    }
  };
  return (
    <button
      onClick={open}
      className="pressable relative h-44 w-[86%] shrink-0 snap-start overflow-hidden rounded-[1.75rem] border border-primary/25 text-left sm:w-[60%] md:h-56 lg:w-[48%]"
      data-testid={`banner-${banner.id}`}
    >
      {banner.imageUrl ? (
        <img
          src={banner.imageUrl}
          alt={banner.title}
          loading="lazy"
          decoding="async"
          className="absolute inset-0 h-full w-full object-cover"
        />
      ) : (
        <span className="absolute inset-0 bg-gradient-to-br from-primary/35 via-[#1A1409] to-black" aria-hidden />
      )}
      <span className="absolute inset-0 bg-gradient-to-r from-black/80 via-black/40 to-transparent" aria-hidden />
      <span className="absolute bottom-5 left-5 right-5 block max-w-md">
        <span className="block text-lg font-bold leading-snug text-white md:text-xl">
          {banner.title}
        </span>
        {banner.subtitle && (
          <span className="mt-1 line-clamp-2 block text-sm text-white/75">{banner.subtitle}</span>
        )}
        {banner.buttonText && (
          <span className="mt-3 inline-flex min-h-9 items-center rounded-full bg-primary px-4 text-xs font-bold text-primary-foreground">
            {banner.buttonText}
          </span>
        )}
      </span>
    </button>
  );
}
