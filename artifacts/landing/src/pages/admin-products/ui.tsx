// Shared Black & Gold admin primitives for Product Management sections.
import { useState, type ReactNode } from "react";
import { AlertTriangle, Inbox, RefreshCw } from "lucide-react";
import { Glass } from "@/components/Glass";
import { EmptyState, Skeleton } from "@/components/EmptyState";
import { errMsg } from "@/lib/adminProducts";

export const inputCls =
  "w-full rounded-lg border border-white/10 bg-black/30 px-3 py-2 text-sm text-white outline-none focus:border-primary";
export const btnPrimary =
  "pressable inline-flex items-center justify-center gap-2 rounded-xl bg-primary px-4 py-2.5 text-sm font-semibold text-primary-foreground disabled:opacity-50";
export const btnGhost =
  "pressable inline-flex items-center justify-center gap-2 rounded-xl border border-white/10 px-4 py-2.5 text-sm disabled:opacity-40";
export const btnSmall =
  "pressable inline-flex items-center gap-1 rounded-lg border border-white/10 px-2.5 py-1.5 text-xs disabled:opacity-40";

export function Field({ label, children, hint }: { label: string; children: ReactNode; hint?: string }) {
  return (
    <label className="block space-y-1 text-xs text-muted-foreground">
      <span>{label}</span>
      {children}
      {hint && <span className="block text-[11px] text-white/40">{hint}</span>}
    </label>
  );
}

export function Select({
  value, onChange, options, allLabel,
}: {
  value: string; onChange: (v: string) => void;
  options: readonly (string | readonly [string, string])[];
  allLabel?: string;
}) {
  const opts = options.map((o) => (typeof o === "string" ? [o, o] as const : o));
  return (
    <select value={value} onChange={(e) => onChange(e.target.value)} className={inputCls}>
      {allLabel !== undefined && <option value="">{allLabel}</option>}
      {opts.map(([v, l]) => <option key={v} value={v}>{l}</option>)}
    </select>
  );
}

export function Check({
  label, checked, onChange,
}: { label: string; checked: boolean; onChange: (v: boolean) => void }) {
  return (
    <label className="flex cursor-pointer items-center gap-2 text-sm">
      <input type="checkbox" checked={checked} onChange={(e) => onChange(e.target.checked)}
        className="h-4 w-4 accent-[#d4af37]" />
      {label}
    </label>
  );
}

const TONES: Record<string, string> = {
  gold: "bg-primary/15 text-primary border-primary/30",
  green: "bg-emerald-500/10 text-emerald-400 border-emerald-500/30",
  red: "bg-rose-500/10 text-rose-400 border-rose-500/30",
  amber: "bg-amber-500/10 text-amber-400 border-amber-500/30",
  blue: "bg-sky-500/10 text-sky-400 border-sky-500/30",
  muted: "bg-white/5 text-white/50 border-white/10",
};
export function Badge({ tone = "muted", children }: { tone?: keyof typeof TONES; children: ReactNode }) {
  return (
    <span className={`inline-flex items-center rounded-full border px-2 py-0.5 text-[11px] font-medium ${TONES[tone]}`}>
      {children}
    </span>
  );
}

export function statusTone(status: string): keyof typeof TONES {
  if (status === "active" || status === "ACTIVE" || status === "AVAILABLE") return "green";
  if (status === "hidden" || status === "DISABLED" || status === "INACTIVE") return "red";
  if (status === "out_of_stock" || status === "UNAVAILABLE" || status === "MAINTENANCE") return "amber";
  if (status === "coming_soon" || status === "UNKNOWN") return "blue";
  return "muted";
}

export function ErrorBox({ error, onRetry }: { error: unknown; onRetry?: () => void }) {
  return (
    <Glass className="flex flex-col items-center gap-3 p-6 text-center">
      <AlertTriangle className="h-6 w-6 text-amber-400" />
      <div className="text-sm text-white/80">{errMsg(error)}</div>
      {onRetry && (
        <button onClick={onRetry} className={btnSmall}><RefreshCw className="h-3.5 w-3.5" /> Retry</button>
      )}
    </Glass>
  );
}

export function Loading({ rows = 3 }: { rows?: number }) {
  return (
    <div className="grid gap-3 sm:grid-cols-2 lg:grid-cols-3">
      {Array.from({ length: rows }).map((_, i) => <Skeleton key={i} className="h-28" />)}
    </div>
  );
}

export function Empty({ title, hint }: { title: string; hint?: string }) {
  return <EmptyState icon={<Inbox className="h-6 w-6" />} title={title} hint={hint} />;
}

export function Notice({ kind, children }: { kind: "error" | "ok" | "warn"; children: ReactNode }) {
  const cls = kind === "error"
    ? "border-rose-500/30 bg-rose-500/10 text-rose-300"
    : kind === "warn"
      ? "border-amber-500/30 bg-amber-500/10 text-amber-300"
      : "border-emerald-500/30 bg-emerald-500/10 text-emerald-300";
  return <div className={`rounded-xl border px-3 py-2 text-sm ${cls}`}>{children}</div>;
}

/** Two-step inline confirm (no window.confirm — Telegram WebView friendly). */
export function ConfirmButton({
  label, confirmLabel, onConfirm, pending, danger,
}: {
  label: ReactNode; confirmLabel: string; onConfirm: () => void;
  pending?: boolean; danger?: boolean;
}) {
  const [armed, setArmed] = useState(false);
  if (!armed) {
    return (
      <button type="button" disabled={pending} onClick={() => setArmed(true)}
        className={`${btnSmall} ${danger ? "text-rose-400" : ""}`}>{label}</button>
    );
  }
  return (
    <span className="inline-flex items-center gap-1">
      <button type="button" disabled={pending}
        onClick={() => { setArmed(false); onConfirm(); }}
        className={`${btnSmall} border-rose-500/40 bg-rose-500/15 text-rose-300`}>
        {pending ? "…" : confirmLabel}
      </button>
      <button type="button" onClick={() => setArmed(false)} className={btnSmall}>Cancel</button>
    </span>
  );
}

export function Pager({
  page, pages, total, onPage,
}: { page: number; pages: number; total: number; onPage: (p: number) => void }) {
  return (
    <div className="flex items-center justify-between text-xs text-muted-foreground">
      <span>{total} total</span>
      <div className="flex items-center gap-2">
        <button disabled={page <= 1} onClick={() => onPage(Math.max(1, page - 1))} className={btnSmall}>Previous</button>
        <span>Page {page} / {pages}</span>
        <button disabled={page >= pages} onClick={() => onPage(page + 1)} className={btnSmall}>Next</button>
      </div>
    </div>
  );
}

export const stockLabel = (n: number | null | undefined): string =>
  n === null || n === undefined ? "—" : n < 0 ? "Unlimited" : String(n);

export const numOrNull = (v: string): number | null => {
  const t = v.trim();
  if (t === "") return null;
  const n = Number(t);
  return Number.isFinite(n) ? n : null;
};
