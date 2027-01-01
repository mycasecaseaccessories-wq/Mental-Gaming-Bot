import { useQuery } from "@tanstack/react-query";
import { useLocation, useRoute } from "wouter";
import { Layout } from "@/components/Layout";
import { Glass } from "@/components/Glass";
import { EmptyState, Skeleton } from "@/components/EmptyState";
import { api, ApiError, type Product, type Me } from "@/lib/api";
import { ks, cn } from "@/lib/format";
import { haptic } from "@/lib/telegram";

export default function ProductDetailPage() {
  const [, params] = useRoute<{ id: string }>("/product/:id");
  const [, navigate] = useLocation();
  const id = params?.id || "";

  const pQ = useQuery({
    queryKey: ["product", id],
    queryFn: () => api.get<Product>(`/products/${id}`),
    enabled: !!id,
  });
  const meQ = useQuery({ queryKey: ["me"], queryFn: () => api.get<Me>("/me") });

  const product = pQ.data;
  const isComingSoon = product?.status === "coming_soon";
  const isOutOfStock = !!product && !isComingSoon && (product.status === "out_of_stock" || !product.inStock);
  const canBuy = !!product && product.inStock && !isComingSoon && !isOutOfStock;
  // A 404 is a genuinely missing product; any other failure is a load error
  // the user can retry.
  const isNotFound = pQ.error instanceof ApiError && pQ.error.status === 404;

  return (
    <Layout title="Product" showBack showNav={false}>
      {pQ.isLoading ? (
        <div className="space-y-3">
          <Skeleton className="h-56" />
          <Skeleton className="h-20" />
        </div>
      ) : pQ.isError && !product && !isNotFound ? (
        <EmptyState
          icon={<span className="text-2xl">⚠️</span>}
          title="Couldn't load product"
          hint="Check your connection and try again."
          action={
            <button
              onClick={() => { haptic("selection"); pQ.refetch(); }}
              disabled={pQ.isFetching}
              className="pressable min-h-11 px-5 rounded-full bg-primary text-primary-foreground text-sm font-semibold disabled:opacity-50"
              data-testid="button-retry"
            >
              {pQ.isFetching ? "Retrying…" : "Retry"}
            </button>
          }
        />
      ) : !product ? (
        <EmptyState title="Product not found" />
      ) : (
        <div className="space-y-4">
          <Glass className="overflow-hidden">
            <div className="aspect-[4/3] bg-white/5 flex items-center justify-center text-6xl">
              {product.imageUrl
                ? <img src={product.imageUrl} alt={product.name} className={cn("w-full h-full object-cover", !product.inStock && "opacity-60")} />
                : <span className={cn(!product.inStock && "opacity-60")}>🎮</span>}
            </div>
            <div className="p-4">
              <div className="text-xs text-muted-foreground">
                {product.category} · {product.region}
              </div>
              <h2 className="text-xl font-bold mt-0.5">{product.name}</h2>
              <div className="mt-3 flex items-baseline gap-2">
                <span className="text-2xl font-bold text-primary">{ks(product.effectivePrice)}</span>
                {product.onSale && (
                  <span className="text-sm line-through text-muted-foreground">
                    {ks(product.price)}
                  </span>
                )}
              </div>
              {meQ.data && meQ.data.tierDiscountPct > 0 && (
                <div className="mt-1 text-xs text-primary">
                  {meQ.data.tier} tier saves you {meQ.data.tierDiscountPct}% more at checkout
                </div>
              )}
              {/* Same product info the bot card shows */}
              <div className="mt-3 space-y-1 text-sm">
                <div>📦 Stock: {isComingSoon
                  ? "Coming soon"
                  : product.stockCount === -1
                    ? "Unlimited"
                    : product.inStock
                      ? `${product.stockCount ?? ""} left`
                      : "Out of stock"}</div>
                {product.planDuration && <div>🗓 Duration: {product.planDuration}</div>}
                {product.accountSource && <div>👤 Account: {product.accountSource}</div>}
                {product.accountType && <div>📌 Plan: {product.accountType}</div>}
                {(product.warrantyNote || (product.warrantyDays ?? 0) > 0) && (
                  <div>🛡 Warranty: {product.warrantyNote || `${product.warrantyDays} days`}</div>
                )}
                {product.waitingTime && <div>⏱ Waiting time: {product.waitingTime}</div>}
              </div>
              {product.description && (
                <p className="mt-3 text-sm text-muted-foreground whitespace-pre-wrap">
                  {product.description}
                </p>
              )}
              {isComingSoon ? (
                <div className="mt-3 text-sm text-primary">
                  🔜 Coming soon — check back soon or ask Support.
                </div>
              ) : isOutOfStock && (
                <div className="mt-3 text-sm text-rose-300">
                  Currently out of stock — check back soon or ask Support.
                </div>
              )}
            </div>
          </Glass>

          <div className="fixed inset-x-0 bottom-0 z-40 px-4 pb-[max(16px,env(safe-area-inset-bottom))] pt-3 bg-gradient-to-t from-background to-transparent">
            <button
              disabled={!canBuy}
              onClick={() => {
                haptic("medium");
                navigate(`/order/${product.id}`);
              }}
              className="pressable w-full bg-primary text-primary-foreground rounded-2xl py-4 font-semibold disabled:opacity-50"
              data-testid="button-buy"
            >
              {isComingSoon
                ? "🔜 Coming Soon"
                : isOutOfStock
                  ? "Out of stock"
                  : `Buy for ${ks(product.effectivePrice)}`}
            </button>
          </div>
        </div>
      )}
    </Layout>
  );
}
