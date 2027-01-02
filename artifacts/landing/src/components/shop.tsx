import { useEffect, useState, type ReactNode } from "react";
import { Link } from "wouter";
import { ChevronRight, Gamepad2, ImageOff, RefreshCw, Sparkles, Zap } from "lucide-react";
import { Glass } from "./Glass";
import { EmptyState, Skeleton } from "./EmptyState";
import type { Availability, Catalog, Product } from "@/lib/api";
import { ks, cn } from "@/lib/format";
import { haptic } from "@/lib/telegram";

/** Debounce a fast-changing value (search input) before it drives a query. */
export function useDebouncedValue<T>(value: T, delayMs = 350): T {
  const [debounced, setDebounced] = useState(value);
  useEffect(() => {
    const t = setTimeout(() => setDebounced(value), delayMs);
    return () => clearTimeout(t);
  }, [value, delayMs]);
  return debounced;
}

export function productAvailability(p: Product): Availability {
  if (p.availability) return p.availability;
  if (p.status === "coming_soon") return "coming_soon";
  return p.inStock ? "in_stock" : "out_of_stock";
}

export const AVAILABILITY_LABEL: Record<Availability, string> = {
  in_stock: "In stock",
  out_of_stock: "Out of stock",
  coming_soon: "Coming soon",
};

/** Real compare-at price only: originalPrice, or the pre-flash price. */
export function compareAtPrice(p: Product): number | null {
  const candidates = [
    typeof p.originalPrice === "number" ? p.originalPrice : 0,
    p.onSale ? p.price : 0,
  ];
  const compare = Math.max(...candidates);
  return compare > p.effectivePrice ? compare : null;
}

export function discountPct(p: Product): number | null {
  if (typeof p.discountPct === "number" && p.discountPct > 0) return p.discountPct;
  const compare = compareAtPrice(p);
  if (!compare) return null;
  const pct = Math.round((1 - p.effectivePrice / compare) * 100);
  return pct > 0 ? pct : null;
}

interface FlagBadge { key: string; label: string }
export function flagBadges(p: Product): FlagBadge[] {
  const badges: FlagBadge[] = [];
  if (p.isBestSeller) badges.push({ key: "bestSeller", label: "Best Seller" });
  if (p.isPopular) badges.push({ key: "popular", label: "Popular" });
  if (p.isFeatured) badges.push({ key: "featured", label: "Featured" });
  if (p.isNewArrival) badges.push({ key: "newArrival", label: "New" });
  if (p.isSpecialOffer) badges.push({ key: "specialOffer", label: "Special Offer" });
  return badges;
}

/**
 * Product/catalog image with a graceful fallback. Lazy by default; a broken
 * URL falls back to the product emoji / a neutral icon instead of a broken
 * image glyph.
 */
export function ProductImage({
  src, alt, emoji, className, imgClassName, dimmed, eager,
}: {
  src: string | null | undefined;
  alt: string;
  emoji?: string;
  className?: string;
  imgClassName?: string;
  dimmed?: boolean;
  eager?: boolean;
}) {
  const [failed, setFailed] = useState(false);
  useEffect(() => setFailed(false), [src]);
  return (
    <div className={cn("relative overflow-hidden bg-white/5", className)}>
      {src && !failed ? (
        <img
          src={src}
          alt={alt}
          loading={eager ? "eager" : "lazy"}
          decoding="async"
          onError={() => setFailed(true)}
          className={cn("h-full w-full object-cover", dimmed && "opacity-50", imgClassName)}
        />
      ) : (
        <div
          className={cn(
            "flex h-full w-full items-center justify-center bg-gradient-to-br from-primary/15 via-white/[.04] to-transparent text-4xl",
            dimmed && "opacity-50"
          )}
          aria-hidden
        >
          {emoji ? <span>{emoji}</span> : <Gamepad2 className="h-10 w-10 text-primary/60" />}
        </div>
      )}
    </div>
  );
}

export function PriceBlock({ product, size = "sm" }: { product: Product; size?: "sm" | "lg" }) {
  const compare = compareAtPrice(product);
  const pct = discountPct(product);
  const from =
    product.hasVariants && typeof product.priceFrom === "number" &&
    product.priceFrom < product.effectivePrice
      ? product.priceFrom
      : null;
  return (
    <div className="flex flex-wrap items-baseline gap-x-2 gap-y-0.5">
      <span className={cn("font-bold text-primary", size === "lg" ? "text-2xl" : "text-sm")}>
        {from !== null && <span className="mr-1 text-[11px] font-medium text-muted-foreground">From</span>}
        {ks(from ?? product.effectivePrice)}
      </span>
      {compare && (
        <span className={cn("text-muted-foreground line-through", size === "lg" ? "text-sm" : "text-[11px]")}>
          {ks(compare)}
        </span>
      )}
      {pct && (
        <span className="rounded-md bg-rose-500/15 px-1.5 py-0.5 text-[10px] font-bold text-rose-300">
          −{pct}%
        </span>
      )}
    </div>
  );
}

export function AvailabilityPill({ product }: { product: Product }) {
  const availability = productAvailability(product);
  if (availability === "in_stock") {
    const left =
      typeof product.stockCount === "number" && product.stockCount > 0
        ? ` · ${product.stockCount} left`
        : "";
    return (
      <span className="inline-flex items-center gap-1 text-[11px] font-medium text-emerald-300">
        <span className="h-1.5 w-1.5 rounded-full bg-emerald-400" aria-hidden />
        In stock{left}
      </span>
    );
  }
  if (availability === "coming_soon") {
    return (
      <span className="inline-flex w-fit items-center gap-1 rounded-full border border-primary/30 bg-primary/15 px-2 py-0.5 text-[11px] font-medium text-primary">
        <Sparkles className="h-3 w-3" /> Coming soon
      </span>
    );
  }
  return <span className="text-[11px] font-medium text-rose-300">Out of stock</span>;
}

/** One product in a grid/row. Links to the existing /product/:id route. */
export function ProductCard({ product, className }: { product: Product; className?: string }) {
  const availability = productAvailability(product);
  const pct = discountPct(product);
  const badges = flagBadges(product).slice(0, 2);
  const meta = [product.brand, product.region].filter(Boolean).join(" · ");
  return (
    <Link
      href={`/product/${product.id}`}
      onClick={() => haptic("selection")}
      data-testid={`product-${product.id}`}
      className={cn("block h-full", className)}
    >
      <Glass className="pressable flex h-full flex-col p-3 transition-colors hover:border-primary/50">
        <div className="relative mb-2">
          <ProductImage
            src={product.imageUrl}
            alt={product.name}
            emoji={product.emoji}
            dimmed={availability !== "in_stock"}
            className="aspect-square w-full rounded-xl"
          />
          <div className="absolute left-1.5 top-1.5 flex flex-col items-start gap-1">
            {product.onSale && (
              <span className="inline-flex items-center gap-0.5 rounded-md bg-rose-500 px-1.5 py-0.5 text-[10px] font-bold text-white">
                <Zap className="h-3 w-3" /> {pct ? `−${pct}%` : "SALE"}
              </span>
            )}
            {badges.map((b) => (
              <span
                key={b.key}
                className="rounded-md border border-primary/40 bg-black/70 px-1.5 py-0.5 text-[10px] font-semibold text-primary"
              >
                {b.label}
              </span>
            ))}
          </div>
        </div>
        <div className="line-clamp-2 min-h-10 text-[13px] font-semibold leading-snug">{product.name}</div>
        {meta && <div className="mt-0.5 truncate text-[11px] text-muted-foreground">{meta}</div>}
        {(product.planDuration || product.accountType) && (
          <div className="mt-1.5 flex flex-wrap gap-1">
            {product.planDuration && (
              <span className="rounded-full bg-white/10 px-1.5 py-0.5 text-[10px] text-muted-foreground">
                🗓 {product.planDuration}
              </span>
            )}
            {product.accountType && (
              <span className="rounded-full bg-white/10 px-1.5 py-0.5 text-[10px] text-muted-foreground">
                📌 {product.accountType}
              </span>
            )}
          </div>
        )}
        <div className="mt-auto pt-2">
          <PriceBlock product={product} />
          <div className="mt-1">
            <AvailabilityPill product={product} />
          </div>
        </div>
      </Glass>
    </Link>
  );
}

export function ProductGridSkeleton({ count = 6 }: { count?: number }) {
  return (
    <div className="grid grid-cols-2 gap-3 sm:grid-cols-3 lg:grid-cols-4" aria-label="Loading products">
      {Array.from({ length: count }).map((_, i) => (
        <div key={i} className="space-y-2">
          <Skeleton className="aspect-square w-full" />
          <Skeleton className="h-4 w-full" />
          <Skeleton className="h-4 w-2/3" />
        </div>
      ))}
    </div>
  );
}

export function ErrorRetry({
  title, hint, onRetry, retrying,
}: {
  title: string;
  hint?: string;
  onRetry: () => void;
  retrying?: boolean;
}) {
  return (
    <EmptyState
      icon={<ImageOff className="h-8 w-8" />}
      title={title}
      hint={hint ?? "Check your connection and try again. · အင်တာနက်ချိတ်ဆက်မှု စစ်ပြီး ထပ်ကြိုးစားပါ"}
      action={
        <button
          onClick={() => { haptic("selection"); onRetry(); }}
          disabled={retrying}
          className="pressable inline-flex min-h-11 items-center gap-2 rounded-full bg-primary px-5 text-sm font-semibold text-primary-foreground disabled:opacity-50"
          data-testid="button-retry"
        >
          <RefreshCw className={cn("h-4 w-4", retrying && "animate-spin")} />
          {retrying ? "Retrying…" : "Retry"}
        </button>
      }
    />
  );
}

export function SectionHeader({
  eyebrow, title, actionHref, actionLabel,
}: {
  eyebrow?: string;
  title: string;
  actionHref?: string;
  actionLabel?: string;
}) {
  return (
    <div className="flex items-end justify-between gap-4">
      <div className="min-w-0">
        {eyebrow && (
          <p className="text-[11px] font-semibold uppercase tracking-[.2em] text-primary">{eyebrow}</p>
        )}
        <h2 className="mt-0.5 truncate text-lg font-bold tracking-tight">{title}</h2>
      </div>
      {actionHref && (
        <Link
          href={actionHref}
          onClick={() => haptic("selection")}
          className="pressable flex shrink-0 items-center gap-0.5 text-sm font-medium text-muted-foreground hover:text-primary"
        >
          {actionLabel ?? "See all"} <ChevronRight className="h-4 w-4" />
        </Link>
      )}
    </div>
  );
}

/** Horizontal snap row of product cards (home sections, related products). */
export function ProductRow({ products }: { products: Product[] }) {
  return (
    <div className="scrollbar-hide -mx-4 flex snap-x gap-3 overflow-x-auto px-4 pb-1">
      {products.map((p) => (
        <div key={p.id} className="w-40 shrink-0 snap-start sm:w-44">
          <ProductCard product={p} />
        </div>
      ))}
    </div>
  );
}

export function catalogCount(c: Catalog): number {
  return c.totalProductCount ?? c.productCount ?? 0;
}

/** Category / subcategory tile. Count is the real API count, never invented. */
export function CatalogTile({
  catalog, onClick, href,
}: {
  catalog: Catalog;
  onClick?: () => void;
  href?: string;
}) {
  const count = catalogCount(catalog);
  const subs = catalog.subCatalogs?.length ?? 0;
  const inner = (
    <Glass className="pressable flex h-full flex-col gap-2 p-4 transition-colors hover:border-primary/50">
      <ProductImage
        src={catalog.imageUrl}
        alt={catalog.name}
        emoji={catalog.emoji || catalog.icon}
        className="h-12 w-12 rounded-xl text-2xl"
      />
      <div className="text-sm font-semibold leading-tight">{catalog.name}</div>
      {catalog.description && (
        <div className="line-clamp-2 text-[11px] leading-snug text-muted-foreground">
          {catalog.description}
        </div>
      )}
      <div className="mt-auto flex items-center justify-between gap-2 text-[11px] text-muted-foreground">
        <span>
          {count} {count === 1 ? "product" : "products"}
          {subs > 0 ? ` · ${subs} categories` : ""}
        </span>
        <ChevronRight className="h-3.5 w-3.5 shrink-0" />
      </div>
    </Glass>
  );
  if (href) {
    return (
      <Link href={href} onClick={() => haptic("selection")} className="block h-full" data-testid={`cat-${catalog.name}`}>
        {inner}
      </Link>
    );
  }
  return (
    <button
      onClick={() => { haptic("selection"); onClick?.(); }}
      className="block h-full w-full text-left"
      data-testid={`cat-${catalog.name}`}
    >
      {inner}
    </button>
  );
}

export function Chip({
  active, onClick, children, testId,
}: {
  active?: boolean;
  onClick: () => void;
  children: ReactNode;
  testId?: string;
}) {
  return (
    <button
      onClick={() => { haptic("selection"); onClick(); }}
      aria-pressed={active}
      data-testid={testId}
      className={cn(
        "pressable inline-flex min-h-11 shrink-0 items-center gap-1.5 rounded-full border px-4 text-sm font-medium",
        active
          ? "border-primary bg-primary text-primary-foreground"
          : "glass border-primary/40 text-muted-foreground"
      )}
    >
      {children}
    </button>
  );
}

export const SECTION_LABELS: Record<string, { title: string; eyebrow: string }> = {
  flashSale: { title: "Flash Sale", eyebrow: "အချိန်အကန့်အသတ်ဖြင့်" },
  featured: { title: "Featured", eyebrow: "အထူးပြသထားသော" },
  popular: { title: "Popular", eyebrow: "လူကြိုက်များ" },
  bestSeller: { title: "Best Sellers", eyebrow: "အရောင်းရဆုံး" },
  newArrival: { title: "New Arrivals", eyebrow: "အသစ်ရောက်" },
  specialOffer: { title: "Special Offers", eyebrow: "အထူးကမ်းလှမ်းချက်" },
};
