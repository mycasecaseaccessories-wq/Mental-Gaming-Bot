// Customer-facing preview: Mini App card + simplified bot text.
// Cost / supplier fields are deliberately never shown here.
import { Glass } from "@/components/Glass";
import { ks } from "@/lib/format";
import type { AdminProduct } from "@/lib/adminProducts";
import { Badge, statusTone, stockLabel } from "./ui";

export type PreviewData = Pick<AdminProduct,
  "name" | "category" | "region" | "description" | "imageUrl" | "emoji"
  | "finalPrice" | "originalPrice" | "flashSalePrice" | "status" | "stockCount"
  | "productType" | "deliveryMode" | "waitingTime" | "warrantyDays" | "warrantyNote"
  | "planDuration" | "accountType"> & { variants?: { name: string; price: number }[] };

export default function Preview({ p }: { p: PreviewData }) {
  const price = p.flashSalePrice ?? p.finalPrice;
  const botLines = [
    `${p.emoji || "🎮"} ${p.name || "Product name"}`,
    p.description ? `\n${p.description}` : "",
    `\n💰 Price: ${ks(price || 0)}`,
    p.originalPrice && p.originalPrice > price ? `🏷️ Was: ${ks(p.originalPrice)}` : "",
    `📦 Stock: ${stockLabel(p.stockCount)}`,
    p.planDuration ? `⏳ Plan: ${p.planDuration}` : "",
    p.accountType ? `👤 Type: ${p.accountType}` : "",
    p.waitingTime ? `🕐 Waiting: ${p.waitingTime}` : "",
    p.warrantyDays ? `🛡️ Warranty: ${p.warrantyDays} days${p.warrantyNote ? ` (${p.warrantyNote})` : ""}` : "",
    p.variants?.length
      ? `\nOptions:\n${p.variants.map((v) => `• ${v.name} — ${ks(v.price)}`).join("\n")}`
      : "",
  ].filter(Boolean).join("\n");

  return (
    <div className="grid gap-3 md:grid-cols-2">
      <Glass className="overflow-hidden">
        <div className="border-b border-white/5 px-4 py-2 text-xs text-muted-foreground">Mini App card</div>
        <div className="flex gap-3 p-4">
          <div className="h-20 w-20 shrink-0 overflow-hidden rounded-2xl bg-white/5">
            {p.imageUrl
              ? <img src={p.imageUrl} alt="" className="h-full w-full object-cover" />
              : <div className="grid h-full place-items-center text-3xl">{p.emoji || "🎮"}</div>}
          </div>
          <div className="min-w-0">
            <div className="font-semibold">{p.name || "Product name"}</div>
            <div className="text-xs text-muted-foreground">{p.category} · {p.region}</div>
            <div className="mt-1.5 text-lg font-bold text-primary">{ks(price || 0)}</div>
            {p.originalPrice != null && p.originalPrice > price && (
              <div className="text-xs text-white/40 line-through">{ks(p.originalPrice)}</div>
            )}
            <div className="mt-2 flex gap-1.5">
              <Badge tone={statusTone(p.status)}>{p.status}</Badge>
              <Badge>Stock: {stockLabel(p.stockCount)}</Badge>
            </div>
          </div>
        </div>
        {p.description && <p className="px-4 pb-4 text-sm text-white/70">{p.description}</p>}
      </Glass>
      <Glass className="overflow-hidden">
        <div className="border-b border-white/5 px-4 py-2 text-xs text-muted-foreground">Bot message (simplified)</div>
        <pre className="whitespace-pre-wrap p-4 font-sans text-sm leading-relaxed text-white/85">{botLines}</pre>
      </Glass>
    </div>
  );
}
