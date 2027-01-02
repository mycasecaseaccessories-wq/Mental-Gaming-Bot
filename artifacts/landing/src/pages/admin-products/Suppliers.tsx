// Supplier manager (Phase 2 /admin/supply). Credentials are never entered or
// shown here — only the env-var name (credentialRef, e.g. SUPPLIER_ACME).
// The API returns hasCredentialRef only; replacing it needs explicit confirm.
import { useState } from "react";
import { useMutation, useQuery, useQueryClient } from "@tanstack/react-query";
import { KeyRound, Plus } from "lucide-react";
import { Glass } from "@/components/Glass";
import { timeAgo } from "@/lib/format";
import {
  AUTH_TYPES, CAPABILITIES, CURRENCIES, SUPPLIER_STATUSES, SUPPLIER_TYPES,
  errMsg, supplyApi, type Supplier,
} from "@/lib/adminProducts";
import {
  Badge, Check, Empty, ErrorBox, Field, Loading, Notice, Select,
  btnGhost, btnPrimary, btnSmall, inputCls, statusTone,
} from "./ui";

interface SupplierForm {
  id?: string; code: string; name: string; supplierType: string; status: string;
  supportedCurrencies: string[]; supportedCapabilities: string[];
  apiBaseUrl: string; authType: string;
  credentialRef: string; replaceCredential: boolean; hadCredential: boolean;
}
const empty: SupplierForm = {
  code: "", name: "", supplierType: "MANUAL", status: "INACTIVE",
  supportedCurrencies: ["MMK"], supportedCapabilities: [],
  apiBaseUrl: "", authType: "NONE",
  credentialRef: "", replaceCredential: false, hadCredential: false,
};
const toForm = (s: Supplier): SupplierForm => ({
  id: s.supplierId, code: s.code, name: s.name, supplierType: s.supplierType,
  status: s.status, supportedCurrencies: s.supportedCurrencies ?? ["MMK"],
  supportedCapabilities: s.supportedCapabilities ?? [],
  apiBaseUrl: s.apiBaseUrl ?? "", authType: s.authType ?? "NONE",
  credentialRef: "", replaceCredential: false, hadCredential: s.hasCredentialRef,
});

export default function Suppliers() {
  const qc = useQueryClient();
  const [form, setForm] = useState<SupplierForm | null>(null);
  const q = useQuery({ queryKey: ["pm-suppliers"], queryFn: supplyApi.suppliers });
  const invalidate = () => {
    qc.invalidateQueries({ queryKey: ["pm-suppliers"] });
    qc.invalidateQueries({ queryKey: ["pm-dashboard"] });
  };
  const save = useMutation({
    mutationFn: (f: SupplierForm) => {
      const common: Record<string, unknown> = {
        name: f.name.trim(), status: f.status,
        supportedCurrencies: f.supportedCurrencies,
        supportedCapabilities: f.supportedCapabilities,
        apiBaseUrl: f.apiBaseUrl.trim() || null, authType: f.authType,
      };
      // Only send credentialRef when creating, or when the admin explicitly
      // confirmed replacing the existing reference.
      if (!f.id || f.replaceCredential) {
        common.credentialRef = f.credentialRef.trim() || null;
      }
      return f.id
        ? supplyApi.patchSupplier(f.id, common)
        : supplyApi.createSupplier({ ...common, code: f.code.trim(), supplierType: f.supplierType });
    },
    onSuccess: () => { setForm(null); invalidate(); },
  });
  const setStatus = useMutation({
    mutationFn: ({ id, activate }: { id: string; activate: boolean }) =>
      supplyApi.supplierStatus(id, activate),
    onSuccess: invalidate,
  });

  if (q.isLoading) return <Loading />;
  if (q.isError) return <ErrorBox error={q.error} onRetry={() => q.refetch()} />;
  const items = q.data?.items ?? [];
  const set = (patch: Partial<SupplierForm>) => setForm((f) => (f ? { ...f, ...patch } : f));
  const toggleList = (key: "supportedCurrencies" | "supportedCapabilities", v: string, on: boolean) =>
    setForm((f) => f && ({ ...f, [key]: on ? [...f[key], v] : f[key].filter((x) => x !== v) }));
  const credentialValid = !form?.credentialRef.trim()
    || /^SUPPLIER_[A-Z0-9_]{1,64}$/.test(form.credentialRef.trim());

  return (
    <div className="space-y-4">
      <div className="flex items-center justify-between">
        <div className="text-sm text-muted-foreground">{items.length} suppliers</div>
        <button onClick={() => setForm(empty)} className={btnPrimary}>
          <Plus className="h-4 w-4" /> Add supplier
        </button>
      </div>
      {save.isError && <Notice kind="error">{errMsg(save.error)}</Notice>}
      {setStatus.isError && <Notice kind="error">{errMsg(setStatus.error)}</Notice>}

      {form && (
        <Glass className="space-y-4 p-4">
          <div className="font-semibold">{form.id ? `Edit — ${form.name}` : "New supplier"}</div>
          <div className="grid gap-3 sm:grid-cols-2 lg:grid-cols-4">
            <Field label="Code *" hint={form.id ? "Cannot be changed" : "lowercase, e.g. acme"}>
              <input value={form.code} disabled={Boolean(form.id)}
                onChange={(e) => set({ code: e.target.value })} className={`${inputCls} disabled:opacity-50`} />
            </Field>
            <Field label="Name *">
              <input value={form.name} onChange={(e) => set({ name: e.target.value })} className={inputCls} />
            </Field>
            <Field label="Type" hint={form.id ? "Cannot be changed" : undefined}>
              <Select value={form.supplierType} onChange={(v) => set({ supplierType: v })} options={SUPPLIER_TYPES} />
            </Field>
            <Field label="Status">
              <Select value={form.status} onChange={(v) => set({ status: v })} options={SUPPLIER_STATUSES} />
            </Field>
            <Field label="API base URL" hint="https only, no credentials/query">
              <input value={form.apiBaseUrl} onChange={(e) => set({ apiBaseUrl: e.target.value })} className={inputCls} />
            </Field>
            <Field label="Auth type">
              <Select value={form.authType} onChange={(v) => set({ authType: v })} options={AUTH_TYPES} />
            </Field>
          </div>
          <div className="grid gap-4 sm:grid-cols-2">
            <div>
              <div className="mb-2 text-xs text-muted-foreground">Supported currencies</div>
              <div className="flex flex-wrap gap-4">
                {CURRENCIES.map((c) => (
                  <Check key={c} label={c} checked={form.supportedCurrencies.includes(c)}
                    onChange={(v) => toggleList("supportedCurrencies", c, v)} />
                ))}
              </div>
            </div>
            <div>
              <div className="mb-2 text-xs text-muted-foreground">Capabilities</div>
              <div className="flex flex-wrap gap-4">
                {CAPABILITIES.map((c) => (
                  <Check key={c} label={c} checked={form.supportedCapabilities.includes(c)}
                    onChange={(v) => toggleList("supportedCapabilities", c, v)} />
                ))}
              </div>
            </div>
          </div>
          <div className="space-y-2 rounded-2xl border border-white/10 bg-black/20 p-4">
            <div className="flex items-center gap-2 text-sm font-medium">
              <KeyRound className="h-4 w-4 text-primary" /> Credential reference
              {form.id && (
                <Badge tone={form.hadCredential ? "green" : "muted"}>
                  {form.hadCredential ? "credential set (masked)" : "no credential set"}
                </Badge>
              )}
            </div>
            <p className="text-xs text-white/40">
              Enter only the environment variable name that holds the secret on the
              server (e.g. SUPPLIER_ACME). Never paste the secret itself.
            </p>
            {form.id && form.hadCredential && (
              <Check label="Replace the existing credential reference"
                checked={form.replaceCredential}
                onChange={(v) => set({ replaceCredential: v })} />
            )}
            {(!form.id || !form.hadCredential || form.replaceCredential) && (
              <Field label="credentialRef (env var name)"
                hint={credentialValid ? undefined : "Must match SUPPLIER_[A-Z0-9_]+"}>
                <input value={form.credentialRef} placeholder="SUPPLIER_ACME"
                  onChange={(e) => set({ credentialRef: e.target.value })} className={inputCls} />
              </Field>
            )}
          </div>
          <div className="flex justify-end gap-2">
            <button onClick={() => setForm(null)} className={btnGhost}>Cancel</button>
            <button disabled={save.isPending || !form.name.trim() || (!form.id && !form.code.trim()) || !credentialValid}
              onClick={() => save.mutate(form)} className={btnPrimary}>
              {save.isPending ? "Saving…" : "Save supplier"}
            </button>
          </div>
        </Glass>
      )}

      {!items.length ? <Empty title="No suppliers yet" hint="Add an API or manual supplier to source products from." />
        : (
          <div className="grid gap-3 sm:grid-cols-2">
            {items.map((s) => (
              <Glass key={s.supplierId} className="space-y-2 p-4">
                <div className="flex flex-wrap items-center gap-2">
                  <span className="font-semibold">{s.name}</span>
                  <Badge tone="gold">{s.supplierType}</Badge>
                  <Badge tone={statusTone(s.status)}>{s.status}</Badge>
                  <Badge tone={s.hasCredentialRef ? "green" : "muted"}>
                    {s.hasCredentialRef ? "credential ••••" : "no credential"}
                  </Badge>
                </div>
                <div className="text-xs text-muted-foreground">
                  {s.code} · {(s.supportedCurrencies ?? []).join("/")} · auth {s.authType}
                  {s.mappedCount !== undefined && ` · ${s.activeMappingCount ?? 0}/${s.mappedCount} mappings active`}
                </div>
                {(s.supportedCapabilities ?? []).length > 0 && (
                  <div className="flex flex-wrap gap-1">
                    {s.supportedCapabilities.map((c) => <Badge key={c}>{c}</Badge>)}
                  </div>
                )}
                <div className="text-xs text-white/40">
                  Connection: {s.connectionStatus ?? "—"}
                  {s.lastSuccessfulConnectionAt && ` · last ok ${timeAgo(s.lastSuccessfulConnectionAt)}`}
                  {s.lastError && ` · last error: ${s.lastError}`}
                </div>
                <div className="flex gap-2 pt-1">
                  <button onClick={() => setForm(toForm(s))} className={btnSmall}>Edit</button>
                  {s.status !== "ACTIVE"
                    ? <button disabled={setStatus.isPending} className={btnSmall}
                        onClick={() => setStatus.mutate({ id: s.supplierId, activate: true })}>Activate</button>
                    : <button disabled={setStatus.isPending} className={btnSmall}
                        onClick={() => setStatus.mutate({ id: s.supplierId, activate: false })}>Disable</button>}
                </div>
              </Glass>
            ))}
          </div>
        )}
    </div>
  );
}
