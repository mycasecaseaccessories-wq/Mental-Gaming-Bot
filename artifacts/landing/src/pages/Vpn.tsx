import { useRef, useState } from "react";
import { useQuery, useMutation, useQueryClient } from "@tanstack/react-query";
import { useLocation } from "wouter";
import { Layout } from "@/components/Layout";
import { Glass } from "@/components/Glass";
import { EmptyState, Skeleton } from "@/components/EmptyState";
import { api, ApiError, type VpnHub, type VpnKey } from "@/lib/api";
import { ks, cn } from "@/lib/format";
import { haptic } from "@/lib/telegram";

/**
 * 🌐 Outline VPN — Mini App mirror of the bot VPN hub.
 * Same backend data: trial, packages, my keys, renew, region change.
 */
export default function VpnPage() {
  const qc = useQueryClient();
  const [, navigate] = useLocation();
  const [serverId, setServerId] = useState<string | null>(null);
  const [planId, setPlanId] = useState<string | null>(null);
  const [months, setMonths] = useState(1);
  const [msg, setMsg] = useState<string | null>(null);
  const [copied, setCopied] = useState<string | null>(null);
  const buyKey = useRef(crypto.randomUUID());
  const renewKey = useRef(crypto.randomUUID());

  const hubQ = useQuery({
    queryKey: ["vpn"],
    queryFn: () => api.get<VpnHub>("/vpn"),
  });
  const hub = hubQ.data;
  const server = hub?.servers.find((s) => s.id === serverId) ?? hub?.servers[0];
  const plan = hub?.plans.find((p) => p.id === planId) ?? hub?.plans[0];
  const price = plan?.prices[String(months)];

  const invalidate = () => qc.invalidateQueries({ queryKey: ["vpn"] });
  const onError = (e: unknown) => {
    if (e instanceof ApiError && e.status === 402) {
      setMsg("Wallet မလောက်ပါ — Top-up အရင် လုပ်ပါ။");
    } else {
      setMsg(e instanceof Error ? e.message : "မရပါ၊ ထပ်စမ်းပါ။");
    }
  };

  const trialMut = useMutation({
    mutationFn: () => api.post<{ key: VpnKey }>("/vpn/trial", {}),
    onSuccess: () => { haptic("medium"); setMsg("🎉 Trial Key ရပါပြီ — My Keys မှာ ကြည့်ပါ။"); invalidate(); },
    onError,
  });
  const buyMut = useMutation({
    mutationFn: () => api.post<{ key: VpnKey; total: number }>("/vpn/purchase", {
      serverId: server!.id, planId: plan!.id, months,
    }, { "Idempotency-Key": buyKey.current }),
    onSuccess: (r) => { buyKey.current = crypto.randomUUID(); haptic("medium"); setMsg(`🎉 VPN Key ရပါပြီ (${ks(r.total)})`); invalidate(); },
    onError,
  });
  const renewMut = useMutation({
    mutationFn: (keyId: string) => api.post<{ key: VpnKey; total: number }>(`/vpn/keys/${keyId}/renew`, { months }, { "Idempotency-Key": renewKey.current }),
    onSuccess: (r) => { renewKey.current = crypto.randomUUID(); haptic("medium"); setMsg(`✅ Renew ပြီးပါပြီ (${ks(r.total)})`); invalidate(); },
    onError,
  });
  const regionMut = useMutation({
    mutationFn: ({ keyId, targetId }: { keyId: string; targetId: string }) =>
      api.post<{ key: VpnKey }>(`/vpn/keys/${keyId}/region`, { serverId: targetId }),
    onSuccess: () => { haptic("medium"); setMsg("✅ Region ချိန်းပြီးပါပြီ — Key အသစ် သုံးပါ။"); invalidate(); },
    onError,
  });

  const copyKey = async (key: VpnKey) => {
    try {
      await navigator.clipboard.writeText(key.accessUrl);
      setCopied(key.id);
      haptic("selection");
      setTimeout(() => setCopied(null), 2000);
    } catch {
      setMsg("Copy မရပါ — key ကို ဖိပြီး copy လုပ်ပါ။");
    }
  };

  return (
    <Layout title="🌐 Outline VPN">
      {hubQ.isLoading ? (
        <div className="space-y-3">
          <Skeleton className="h-28" /><Skeleton className="h-40" /><Skeleton className="h-40" />
        </div>
      ) : !hub ? (
        <EmptyState title="VPN မရသေးပါ" hint="ခဏနေမှ ထပ်စမ်းပါ။" />
      ) : (
        <div className="space-y-4 pb-28">
          <div className="flex items-center justify-between text-sm">
            <span className="text-muted-foreground">Wallet</span>
            <span className="font-bold">{ks(hub.walletKs)}</span>
          </div>
          {msg && (
            <Glass className="p-3 text-sm">{msg}</Glass>
          )}

          {/* Free trial */}
          {hub.trial.enabled && !hub.trial.claimed && (
            <Glass className="p-4">
              <div className="text-lg font-bold">🎁 Free Trial — {hub.trial.dataLimitGb}GB / {hub.trial.durationDays} ရက်</div>
              <p className="mt-1 text-sm text-muted-foreground">
                တစ်ယောက် တစ်ခါပဲ · သက်တမ်း/data ကုန်ရင် key ပျက်မယ်
              </p>
              <button
                disabled={trialMut.isPending || !hub.servers.length}
                onClick={() => trialMut.mutate()}
                className="pressable mt-3 w-full rounded-2xl bg-primary py-3 font-semibold text-white disabled:opacity-50"
                data-testid="button-vpn-trial"
              >
                {hub.servers.length ? "✅ Trial ယူမယ်" : "🟡 Server မကြာမီ"}
              </button>
            </Glass>
          )}

          {/* Region selector */}
          <div>
            <div className="mb-2 text-sm font-semibold">🌍 Region</div>
            {hub.servers.length ? (
              <div className="flex flex-wrap gap-2">
                {hub.servers.map((s) => (
                  <button
                    key={s.id}
                    onClick={() => { setServerId(s.id); haptic("selection"); }}
                    className={cn(
                      "pressable rounded-full border px-3 py-2 text-sm",
                      server?.id === s.id
                        ? "border-primary bg-primary/15 text-primary"
                        : "border-white/10 text-muted-foreground"
                    )}
                  >
                    {s.flag} {s.region} {s.isOnline ? "🟢" : "🟡"} {s.loadPercent}%
                  </button>
                ))}
              </div>
            ) : (
              <Glass className="p-4 text-sm text-muted-foreground">🟡 Server မကြာမီ ရရှိနိုင်မည်</Glass>
            )}
          </div>

          {/* Packages */}
          <div>
            <div className="mb-2 text-sm font-semibold">📦 Package ဝယ်ရန်</div>
            <div className="mb-3 flex gap-2">
              {[1, 3, 6, 12].map((m) => (
                <button
                  key={m}
                  onClick={() => { setMonths(m); haptic("selection"); }}
                  className={cn(
                    "pressable flex-1 rounded-full border py-2 text-sm",
                    months === m
                      ? "border-primary bg-primary/15 text-primary"
                      : "border-white/10 text-muted-foreground"
                  )}
                >
                  {m} လ{(hub.discounts[String(m)] ?? 0) > 0 && ` -${hub.discounts[String(m)]}%`}
                </button>
              ))}
            </div>
            <div className="grid grid-cols-2 gap-3">
              {hub.plans.map((p) => (
                <button
                  key={p.id}
                  onClick={() => { setPlanId(p.id); haptic("selection"); }}
                  className="pressable text-left"
                >
                  <Glass className={cn("h-full p-4", plan?.id === p.id && "border border-primary/60")}>
                    <div className="text-base font-bold">{p.name}</div>
                    <div className="mt-1 text-sm text-primary font-semibold">
                      {ks(p.prices[String(months)]?.total ?? p.priceKs)}
                    </div>
                    <div className="text-xs text-muted-foreground">
                      {months} လ{(p.prices[String(months)]?.discountPct ?? 0) > 0 &&
                        ` · -${p.prices[String(months)].discountPct}%`}
                    </div>
                  </Glass>
                </button>
              ))}
            </div>
            {hub.plans.some((p) => p.deviceLimit) && (
              <div className="mt-2 text-xs text-muted-foreground">
                📱 Device အရေအတွက်ပါတဲ့ package တွေက fair-use လမ်းညွှန်ချက်ပါ —
                Outline က device အရေအတွက်ကို အလိုအလျောက် မကန့်သတ်နိုင်ပါ။
                Key မျှသုံးရင် data/speed မျှသုံးရပါမယ်။
              </div>
            )}
          </div>

          {/* My keys */}
          <div>
            <div className="mb-2 text-sm font-semibold">🔑 My Keys</div>
            {hub.keys.length === 0 ? (
              <Glass className="p-4 text-sm text-muted-foreground">
                Active key မရှိသေးပါ — 🎁 Free Trial ယူပါ (သို့) 📦 Package ဝယ်ပါ။
              </Glass>
            ) : (
              <div className="space-y-3">
                {hub.keys.map((key) => {
                  const ratio = key.dataLimitGb
                    ? Math.min(1, key.usedGb / key.dataLimitGb) : 1;
                  const others = hub.servers.filter((s) => s.id !== key.server?.id);
                  return (
                    <Glass key={key.id} className="p-4">
                      <div className="flex items-center justify-between">
                        <div className="font-bold">
                          {key.server?.flag} {key.server?.region}
                          {key.isFree ? " · 🎁 Trial" : key.plan ? ` · ${key.plan.name}` : ""}
                        </div>
                        <div className="text-xs text-muted-foreground">
                          ⏳ {key.daysLeft === null ? "∞" : `${key.daysLeft} ရက်`}
                        </div>
                      </div>
                      <div className="mt-2 h-2 overflow-hidden rounded-full bg-white/10">
                        <div className="h-full bg-primary" style={{ width: `${ratio * 100}%` }} />
                      </div>
                      <div className="mt-1 text-xs text-muted-foreground">
                        {key.usedGb}GB / {key.dataLimitGb ? `${key.dataLimitGb}GB` : "Unlimited"}
                        {key.expiresAt && ` · ${key.expiresAt.slice(0, 10)} ကုန်`}
                      </div>
                      <div className="mt-2 break-all rounded-xl bg-black/25 p-2 font-mono text-[11px]">
                        {key.accessUrl}
                      </div>
                      <div className="mt-3 flex gap-2">
                        <button
                          onClick={() => copyKey(key)}
                          className="pressable flex-1 rounded-xl border border-white/10 py-2 text-sm"
                        >
                          {copied === key.id ? "✅ Copied" : "📋 Copy Key"}
                        </button>
                        {key.plan && (
                          <button
                            disabled={renewMut.isPending}
                            onClick={() => renewMut.mutate(key.id)}
                            className="pressable flex-1 rounded-xl border border-white/10 py-2 text-sm disabled:opacity-50"
                          >
                            🔄 Renew {months} လ
                          </button>
                        )}
                      </div>
                      {others.length > 0 && (
                        <div className="mt-2 flex flex-wrap gap-2">
                          {others.map((s) => (
                            <button
                              key={s.id}
                              disabled={regionMut.isPending}
                              onClick={() => regionMut.mutate({ keyId: key.id, targetId: s.id })}
                              className="pressable rounded-full border border-white/10 px-3 py-1.5 text-xs disabled:opacity-50"
                            >
                              🔀 {s.flag} {s.region}
                            </button>
                          ))}
                        </div>
                      )}
                    </Glass>
                  );
                })}
              </div>
            )}
          </div>

          <Glass className="p-4 text-sm text-muted-foreground">
            📖 သုံးနည်း: Outline app ဒေါင်း → key copy → app ထဲ Add Server မှာ paste → Connect။
            Key ကို သူများကို မမျှပါနဲ့။
          </Glass>

          {/* Fixed checkout */}
          <div className="fixed inset-x-0 bottom-16 z-40 px-4 pb-[max(12px,env(safe-area-inset-bottom))] pt-3 bg-gradient-to-t from-background to-transparent md:bottom-0">
            {plan && price && hub.walletKs < price.total ? (
              <button
                onClick={() => navigate("/topup")}
                className="pressable w-full rounded-2xl bg-primary py-4 font-semibold text-white"
              >
                💳 Top-up လုပ်ရန် (လို {ks(price.total - hub.walletKs)})
              </button>
            ) : (
              <button
                disabled={!server || !plan || buyMut.isPending}
                onClick={() => buyMut.mutate()}
                className="pressable w-full rounded-2xl bg-primary py-4 font-semibold text-white disabled:opacity-50"
                data-testid="button-vpn-buy"
              >
                {server && plan && price
                  ? `✅ ဝယ်မယ် — ${plan.name} × ${months} လ · ${ks(price.total)}`
                  : "🟡 Server မကြာမီ"}
              </button>
            )}
          </div>
        </div>
      )}
    </Layout>
  );
}
