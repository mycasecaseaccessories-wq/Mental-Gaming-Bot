import { useEffect, useMemo, useRef, useState } from "react";
import { useQuery } from "@tanstack/react-query";
import { Link, useLocation } from "wouter";
import {
  ChevronRight, Clock3, Info, PackageCheck, ShieldCheck, Sparkles, Zap,
} from "lucide-react";
import { Layout } from "@/components/Layout";
import { Glass } from "@/components/Glass";
import { EmptyState, Skeleton } from "@/components/EmptyState";
import {
  AvailabilityPill, ErrorRetry, PriceBlock, ProductImage, ProductRow,
  SectionHeader, compareAtPrice, discountPct, flagBadges, productAvailability,
} from "@/components/shop";
import {
  api, ApiError,
  type Me, type ProductDetail, type ProductVariant,
} from "@/lib/api";
import { ks, cn } from "@/lib/format";
import { haptic } from "@/lib/telegram";

/** Product id from /product/:id (and the /products/:id alias). */
function useProductId(): string {
  const [loc] = useLocation();
  return useMemo(() => {
    const parts = loc.split("/").filter(Boolean);
    return parts.length >= 2 ? decodeURIComponent(parts[1]) : "";
  }, [loc]);
}

export default function ProductDetailPage() {
  const [, navigate] = useLocation();
  const id = useProductId();

  const pQ = useQuery({
    queryKey: ["product", id],
    queryFn: () => api.get<ProductDetail>(`/products/${encodeURIComponent(id)}`),
    enabled: !!id,
  });
  const meQ = useQuery({ queryKey: ["me"], queryFn: () => api.get<Me>("/me") });

  const product = pQ.data;
  const availability = product ? productAvailability(product) : "out_of_stock";

  // Phase 5 variant selection: when variants exist the customer must pick
  // one explicitly (nothing preselected) — Buy stays disabled until an
  // in-stock variant is chosen, and there is no main-product purchase.
  // Product-level status (coming_soon/out_of_stock/hidden) still blocks
  // everything, but main-product stockCount 0 does not block a variant
  // that has stock (mirrors POST /orders).
  const variants = product?.variants ?? [];
  const hasVariants = variants.length > 0;
  const [selectedVariantId, setSelectedVariantId] = useState<string | null>(null);
  useEffect(() => { setSelectedVariantId(null); }, [id]);
  const selectedVariant =
    variants.find((v) => v.variantId === selectedVariantId && v.inStock) ?? null;
  const productBlocked =
    !product ||
    product.status === "coming_soon" ||
    product.status === "out_of_stock" ||
    product.status === "hidden";
  const anyVariantInStock = variants.some((v) => v.inStock);
  const canBuy = hasVariants
    ? !productBlocked && !!selectedVariant
    : !!product && availability === "in_stock";
  // For display only: a variant product whose main stock is 0 is not
  // "out of stock" while a variant can be bought.
  const displayAvailability =
    hasVariants && !productBlocked && anyVariantInStock ? "in_stock" : availability;
  const isNotFound = pQ.error instanceof ApiError && pQ.error.status === 404;

  const gallery = useMemo(() => {
    if (!product) return [];
    const urls = [product.imageUrl, ...(product.galleryImages ?? [])].filter(
      (u): u is string => !!u
    );
    return [...new Set(urls)];
  }, [product]);

  return (
    <Layout title="Product" showBack showNav={false}>
      <div className="mx-auto max-w-4xl pb-28 pt-3">
        {pQ.isLoading ? (
          <div className="space-y-3">
            <Skeleton className="aspect-[4/3] w-full" />
            <Skeleton className="h-6 w-2/3" />
            <Skeleton className="h-20 w-full" />
          </div>
        ) : pQ.isError && !product && !isNotFound ? (
          <ErrorRetry
            title="Couldn't load product"
            onRetry={() => pQ.refetch()}
            retrying={pQ.isFetching}
          />
        ) : !product ? (
          <EmptyState
            title="Product not found"
            hint="It may have been removed. · ဒီပစ္စည်းကို မတွေ့ပါ"
            action={
              <Link
                href="/shop"
                className="pressable inline-flex min-h-11 items-center rounded-full bg-primary px-5 text-sm font-semibold text-primary-foreground"
              >
                Browse shop
              </Link>
            }
          />
        ) : (
          <div className="space-y-5">
            {/* Breadcrumb: class → parent catalog → catalog */}
            <nav aria-label="Breadcrumb" className="flex flex-wrap items-center gap-1 text-xs text-muted-foreground">
              {product.productClass && (
                <>
                  <Link
                    href={product.productClass === "GAME" ? "/game" : "/digital"}
                    className="pressable flex min-h-8 items-center rounded-full px-2 font-medium hover:text-primary"
                  >
                    {product.productClass === "GAME" ? "Game" : "Digital"}
                  </Link>
                  <ChevronRight className="h-3.5 w-3.5" aria-hidden />
                </>
              )}
              {product.parentCatalog && (
                <>
                  <Link
                    href={`/shop?catalogId=${product.parentCatalog.id}`}
                    className="pressable flex min-h-8 items-center rounded-full px-2 font-medium hover:text-primary"
                  >
                    {product.parentCatalog.name}
                  </Link>
                  <ChevronRight className="h-3.5 w-3.5" aria-hidden />
                </>
              )}
              {product.catalog ? (
                <Link
                  href={`/shop?catalogId=${product.catalog.id}`}
                  className="pressable flex min-h-8 items-center rounded-full px-2 font-semibold text-primary"
                >
                  {product.catalog.name}
                </Link>
              ) : (
                <span className="px-2 font-semibold text-primary">{product.category}</span>
              )}
            </nav>

            <Gallery
              images={gallery}
              name={product.name}
              emoji={product.emoji}
              dimmed={displayAvailability !== "in_stock"}
            />

            <Glass className="p-5">
              <div className="flex flex-wrap items-center gap-1.5">
                {product.onSale && (
                  <span className="inline-flex items-center gap-1 rounded-md bg-rose-500 px-2 py-0.5 text-[11px] font-bold text-white">
                    <Zap className="h-3 w-3" /> Flash Sale
                    {discountPct(product) ? ` −${discountPct(product)}%` : ""}
                  </span>
                )}
                {flagBadges(product).map((b) => (
                  <span
                    key={b.key}
                    className="rounded-md border border-primary/40 bg-primary/10 px-2 py-0.5 text-[11px] font-semibold text-primary"
                  >
                    {b.label}
                  </span>
                ))}
                {product.productClass && (
                  <span className="rounded-md bg-white/10 px-2 py-0.5 text-[11px] font-medium text-muted-foreground">
                    {product.productClass === "GAME" ? "Game" : "Digital"}
                  </span>
                )}
              </div>

              <h1 className="mt-2.5 text-xl font-bold leading-snug tracking-tight sm:text-2xl">
                {product.name}
              </h1>
              <div className="mt-1 text-xs text-muted-foreground">
                {[product.brand, product.category, product.region].filter(Boolean).join(" · ")}
                {product.sku ? ` · SKU ${product.sku}` : ""}
              </div>

              <div className="mt-3">
                <PriceBlock product={product} size="lg" />
              </div>
              {product.onSale && product.flashSaleEnd && (
                <div className="mt-1 flex items-center gap-1 text-xs font-medium text-rose-300">
                  <Clock3 className="h-3.5 w-3.5" />
                  Flash sale ends {new Date(product.flashSaleEnd).toLocaleString()}
                </div>
              )}
              {meQ.data && meQ.data.tierDiscountPct > 0 && (
                <div className="mt-1 text-xs text-primary">
                  {meQ.data.tier} tier saves you {meQ.data.tierDiscountPct}% more at checkout
                </div>
              )}
              <div className="mt-2.5">
                {hasVariants && !productBlocked ? (
                  <span className="inline-flex items-center gap-1 text-[11px] font-medium text-emerald-300">
                    <span className="h-1.5 w-1.5 rounded-full bg-emerald-400" aria-hidden />
                    {anyVariantInStock
                      ? "Choose a variant below"
                      : "All variants out of stock"}
                  </span>
                ) : (
                  <>
                    <AvailabilityPill product={product} />
                    {availability === "in_stock" && product.stockCount === -1 && (
                      <span className="ml-2 text-[11px] text-muted-foreground">Unlimited stock</span>
                    )}
                  </>
                )}
              </div>

              <dl className="mt-4 space-y-2 text-sm">
                {product.planDuration && <InfoRow label="Duration" value={product.planDuration} />}
                {product.accountType && <InfoRow label="Plan" value={product.accountType} />}
                {(product.warrantyNote || (product.warrantyDays ?? 0) > 0) && (
                  <InfoRow
                    label="Warranty"
                    value={product.warrantyNote || `${product.warrantyDays} days`}
                    icon={<ShieldCheck className="h-4 w-4 text-primary" />}
                  />
                )}
                {product.waitingTime && (
                  <InfoRow
                    label="Waiting time"
                    value={product.waitingTime}
                    icon={<Clock3 className="h-4 w-4 text-primary" />}
                  />
                )}
                {product.maxQuantity != null && product.maxQuantity > 0 && (
                  <InfoRow label="Max per order" value={String(product.maxQuantity)} />
                )}
              </dl>

              {product.tags && product.tags.length > 0 && (
                <div className="mt-4 flex flex-wrap gap-1.5">
                  {product.tags.map((tag) => (
                    <Link
                      key={tag}
                      href={`/search?q=${encodeURIComponent(tag)}`}
                      className="pressable flex min-h-8 items-center rounded-full bg-white/[.07] px-2.5 text-[11px] text-muted-foreground hover:text-primary"
                    >
                      #{tag}
                    </Link>
                  ))}
                </div>
              )}

              {product.description && (
                <p className="mt-4 whitespace-pre-wrap text-sm leading-6 text-muted-foreground">
                  {product.description}
                </p>
              )}

              {product.status === "coming_soon" && (
                <p className="mt-4 flex items-center gap-1.5 text-sm text-primary">
                  <Sparkles className="h-4 w-4" /> Coming soon — check back soon or ask Support.
                </p>
              )}
              {displayAvailability === "out_of_stock" && product.status !== "coming_soon" && (
                <p className="mt-4 text-sm text-rose-300">
                  Currently out of stock — check back soon or ask Support.
                </p>
              )}

              {product.checkoutFields && product.checkoutFields.length > 0 && (
                <div className="mt-4 rounded-xl border border-white/10 bg-white/[.04] p-3 text-xs text-muted-foreground">
                  <span className="font-semibold text-foreground">You'll need at checkout: </span>
                  {[...product.checkoutFields]
                    .sort((a, b) => (a.sortOrder ?? 0) - (b.sortOrder ?? 0))
                    .map((f) => f.label)
                    .join(", ")}
                </div>
              )}
            </Glass>

            {hasVariants && (
              <VariantsSection
                variants={variants}
                selectedVariantId={selectedVariant?.variantId ?? null}
                productBlocked={productBlocked}
                onSelect={(variantId) => {
                  haptic("selection");
                  setSelectedVariantId(variantId);
                }}
              />
            )}

            {product.related && product.related.length > 0 && (
              <section className="space-y-3">
                <SectionHeader eyebrow="More like this" title="Related products" />
                <ProductRow products={product.related} />
              </section>
            )}

            {/* Sticky buy bar (safe-area aware) */}
            <div className="fixed inset-x-0 bottom-0 z-40 px-4 pb-[max(16px,env(safe-area-inset-bottom))] pt-3 bg-gradient-to-t from-background via-background/90 to-transparent">
              <div className="mx-auto max-w-4xl">
                <button
                  disabled={!canBuy}
                  onClick={() => {
                    haptic("medium");
                    navigate(
                      selectedVariant
                        ? `/order/${product.id}?variantId=${encodeURIComponent(selectedVariant.variantId)}`
                        : `/order/${product.id}`
                    );
                  }}
                  className="pressable min-h-14 w-full rounded-2xl bg-primary text-base font-bold text-primary-foreground disabled:opacity-50"
                  data-testid="button-buy"
                >
                  {product.status === "coming_soon"
                    ? "Coming Soon"
                    : hasVariants && !productBlocked && !selectedVariant
                      ? anyVariantInStock
                        ? "Select a variant"
                        : "Out of stock"
                      : displayAvailability === "out_of_stock"
                        ? "Out of stock"
                        : `Buy for ${ks(selectedVariant ? selectedVariant.price : product.effectivePrice)}`}
                </button>
                {!selectedVariant && compareAtPrice(product) && canBuy && (
                  <p className="mt-1.5 text-center text-[11px] text-muted-foreground">
                    <span className="line-through">{ks(compareAtPrice(product)!)}</span>
                    {discountPct(product) ? ` · save ${discountPct(product)}%` : ""}
                  </p>
                )}
              </div>
            </div>
          </div>
        )}
      </div>
    </Layout>
  );
}

function InfoRow({ label, value, icon }: { label: string; value: string; icon?: React.ReactNode }) {
  return (
    <div className="flex items-center gap-2">
      {icon ?? <PackageCheck className="h-4 w-4 text-primary" />}
      <dt className="text-muted-foreground">{label}:</dt>
      <dd className="font-medium">{value}</dd>
    </div>
  );
}

/** Swipeable gallery with thumbnails; falls back to one image / emoji tile. */
function Gallery({
  images, name, emoji, dimmed,
}: {
  images: string[];
  name: string;
  emoji?: string;
  dimmed?: boolean;
}) {
  const [active, setActive] = useState(0);
  const scrollerRef = useRef<HTMLDivElement>(null);

  if (images.length === 0) {
    return (
      <Glass className="overflow-hidden">
        <ProductImage src={null} alt={name} emoji={emoji} dimmed={dimmed} className="aspect-[4/3] w-full text-6xl" />
      </Glass>
    );
  }

  const goTo = (index: number) => {
    setActive(index);
    const el = scrollerRef.current;
    if (el) el.scrollTo({ left: index * el.clientWidth, behavior: "smooth" });
  };

  return (
    <div className="space-y-2">
      <Glass className="overflow-hidden">
        <div
          ref={scrollerRef}
          onScroll={(e) => {
            const el = e.currentTarget;
            const index = Math.round(el.scrollLeft / Math.max(1, el.clientWidth));
            if (index !== active) setActive(index);
          }}
          className="scrollbar-hide flex snap-x snap-mandatory overflow-x-auto"
        >
          {images.map((src, i) => (
            <div key={`${src}-${i}`} className="w-full shrink-0 snap-center">
              <ProductImage
                src={src}
                alt={i === 0 ? name : `${name} — image ${i + 1}`}
                emoji={emoji}
                dimmed={dimmed}
                eager={i === 0}
                className="aspect-[4/3] w-full"
              />
            </div>
          ))}
        </div>
      </Glass>
      {images.length > 1 && (
        <div className="scrollbar-hide flex gap-2 overflow-x-auto pb-1">
          {images.map((src, i) => (
            <button
              key={`thumb-${src}-${i}`}
              onClick={() => { haptic("selection"); goTo(i); }}
              aria-label={`Show image ${i + 1}`}
              aria-current={active === i}
              className={cn(
                "pressable shrink-0 overflow-hidden rounded-xl border-2",
                active === i ? "border-primary" : "border-transparent opacity-60"
              )}
            >
              <ProductImage src={src} alt="" emoji={emoji} className="h-14 w-14" />
            </button>
          ))}
        </div>
      )}
    </div>
  );
}

/**
 * Selectable variants (Phase 5): radio-like rows. Out-of-stock and
 * coming-soon variants are shown but disabled. Nothing is preselected —
 * the sticky Buy button stays disabled until an in-stock variant is
 * chosen, and checkout then orders that variant at its own price.
 */
function VariantsSection({
  variants, selectedVariantId, onSelect, productBlocked,
}: {
  variants: ProductVariant[];
  selectedVariantId: string | null;
  onSelect: (variantId: string) => void;
  productBlocked: boolean;
}) {
  return (
    <Glass className="p-5">
      <h2 className="text-base font-bold">Select a variant</h2>
      <p className="mt-1.5 flex gap-1.5 text-xs leading-5 text-muted-foreground">
        <Info className="mt-0.5 h-3.5 w-3.5 shrink-0" />
        <span>
          Choose one variant to buy — its price applies at checkout.
          · Variant တစ်ခု ရွေးပါ
        </span>
      </p>
      <div className="mt-3 space-y-2" role="radiogroup" aria-label="Variants">
        {variants.map((v) => {
          const selected = v.variantId === selectedVariantId;
          const disabled = productBlocked || !v.inStock;
          return (
            <button
              key={v.variantId || v.name}
              type="button"
              role="radio"
              aria-checked={selected}
              disabled={disabled}
              onClick={() => onSelect(v.variantId)}
              data-testid={`variant-${v.variantId}`}
              className={cn(
                "pressable flex w-full items-center gap-3 rounded-2xl border p-3 text-left",
                selected
                  ? "border-primary bg-primary/10"
                  : "border-white/10 bg-white/[.03]",
                disabled && "opacity-50"
              )}
            >
              <span
                aria-hidden
                className={cn(
                  "flex h-5 w-5 shrink-0 items-center justify-center rounded-full border-2",
                  selected ? "border-primary" : "border-white/25"
                )}
              >
                {selected && <span className="h-2.5 w-2.5 rounded-full bg-primary" />}
              </span>
              <ProductImage
                src={v.imageUrl}
                alt={v.name}
                dimmed={!v.inStock}
                className="h-12 w-12 shrink-0 rounded-xl text-xl"
              />
              <span className="min-w-0 flex-1">
                <span className="block truncate text-sm font-semibold">{v.name}</span>
                {Object.keys(v.attributes).length > 0 && (
                  <span className="mt-0.5 block truncate text-[11px] text-muted-foreground">
                    {Object.entries(v.attributes)
                      .map(([k, val]) => `${k}: ${val}`)
                      .join(" · ")}
                  </span>
                )}
                <span className={cn("mt-0.5 block text-[11px] font-medium", v.inStock ? "text-emerald-300" : "text-rose-300")}>
                  {v.status === "coming_soon"
                    ? "Coming soon"
                    : v.inStock
                      ? v.stockCount > 0
                        ? `In stock · ${v.stockCount} left`
                        : "In stock"
                      : "Out of stock"}
                </span>
              </span>
              <span className="shrink-0 text-right">
                <span className="block text-sm font-bold text-primary">{ks(v.price)}</span>
                {v.originalPrice && v.originalPrice > v.price && (
                  <span className="block text-[11px] text-muted-foreground line-through">
                    {ks(v.originalPrice)}
                  </span>
                )}
              </span>
            </button>
          );
        })}
      </div>
    </Glass>
  );
}
