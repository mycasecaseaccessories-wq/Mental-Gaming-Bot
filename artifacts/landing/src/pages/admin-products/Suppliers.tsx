// Supplier manager (Phase 2 /admin/supply + Phase 7 framework). Credentials
// are never entered or shown here — only the env-var name (credentialRef,
// e.g. SUPPLIER_ACME). The API returns hasCredentialRef/masked only;
// replacing it needs explicit confirm. Phase 7: only a MOCK supplier (badge
// shown) can pass test-connection/balance/sync — real suppliers return
// explicit NOT_CONFIGURED / UNSUPPORTED, never a fake success.
import { useState } from "react";
import { useMutation, useQuery, useQueryClient } from "@tanstack/react-query";
import { KeyRound, Plus } from "lucide-react";
import { Glass } from "@/components/Glass";
import { timeAgo } from "@/lib/format";
import {
  AUTH_TYPES, CAPABILITIES, CURRENCIES, SUPPLIER_STATUSES, SUPPLIER_TYPES,
  errMsg, supplyApi, type OrderPrepDraft, type Supplier, type SyncPreview,
  type TestConnectionResult,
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
  isMock: boolean; apiVersion: string; accountIdentifier: string;
  timeoutMs: string; retryMaxAttempts: string; retryBaseDelayMs: string;
}
const empty: SupplierForm = {
  code: "", name: "", supplierType: "MANUAL", status: "INACTIVE",
  supportedCurrencies: ["MMK"], supportedCapabilities: [],
  apiBaseUrl: "", authType: "NONE",
  credentialRef: "", replaceCredential: false, hadCredential: false,
  isMock: false, apiVersion: "", accountIdentifier: "",
  timeoutMs: "10000", retryMaxAttempts: "2", retryBaseDelayMs: "500",
};
const toForm = (s: Supplier): SupplierForm => ({
  id: s.supplierId, code: s.code, name: s.name, supplierType: s.supplierType,
  status: s.status, supportedCurrencies: s.supportedCurrencies ?? ["MMK"],
  supportedCapabilities: s.supportedCapabilities ?? [],
  apiBaseUrl: s.apiBaseUrl ?? "", authType: s.authType ?? "NONE",
  credentialRef: "", replaceCredential: false, hadCredential: s.hasCredentialRef,
  isMock: Boolean(s.isMock), apiVersion: s.apiVersion ?? "",
  accountIdentifier: s.accountIdentifier ?? "",
  timeoutMs: String(s.timeoutMs ?? 10000),
  retryMaxAttempts: String(s.retry?.maxAttempts ?? 2),
  retryBaseDelayMs: String(s.retry?.baseDelayMs ?? 500),
});

export default function Suppliers() {
  const qc = useQueryClient();
  const [form, setForm] = useState<SupplierForm | null>(null);
  const [detailId, setDetailId] = useState<string | null>(null);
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
        isMock: f.isMock,
        apiVersion: f.apiVersion.trim() || null,
        accountIdentifier: f.accountIdentifier.trim() || null,
        timeoutMs: Number(f.timeoutMs) || 10000,
        retry: {
          maxAttempts: Number(f.retryMaxAttempts) || 0,
          baseDelayMs: Number(f.retryBaseDelayMs) || 0,
          maxDelayMs: Math.max(Number(f.retryBaseDelayMs) || 0, 5000),
        },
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
            <Field label="API version" hint="optional, e.g. v1">
              <input value={form.apiVersion} onChange={(e) => set({ apiVersion: e.target.value })} className={inputCls} />
            </Field>
            <Field label="Account identifier" hint="non-secret account id only — never a key/password">
              <input value={form.accountIdentifier} onChange={(e) => set({ accountIdentifier: e.target.value })} className={inputCls} />
            </Field>
            <Field label="Timeout (ms)" hint="1000–60000">
              <input value={form.timeoutMs} inputMode="numeric" onChange={(e) => set({ timeoutMs: e.target.value })} className={inputCls} />
            </Field>
            <Field label="Retry attempts" hint="0–5">
              <input value={form.retryMaxAttempts} inputMode="numeric" onChange={(e) => set({ retryMaxAttempts: e.target.value })} className={inputCls} />
            </Field>
            <Field label="Retry base delay (ms)">
              <input value={form.retryBaseDelayMs} inputMode="numeric" onChange={(e) => set({ retryBaseDelayMs: e.target.value })} className={inputCls} />
            </Field>
          </div>
          <div className="space-y-1">
            <Check label="Mock supplier (test adapter only — no real connection, balance or orders)"
              checked={form.isMock} onChange={(v) => set({ isMock: v })} />
            {form.isMock && (
              <p className="text-xs text-amber-300">
                Mock mode: test connection, balance and sync return labelled sample
                data. Nothing is ever sent to a real supplier.
              </p>
            )}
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
                  {s.isMock && <Badge tone="amber">MOCK — not a real supplier</Badge>}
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
                <div className="text-xs text-white/40">
                  Balance: {s.balance?.amount
                    ? `${s.balance.amount} ${s.balance.currency ?? ""} (${s.balance.effectiveStatus}${s.balance.mock ? ", mock" : ""}${s.balance.updatedAt ? `, ${timeAgo(s.balance.updatedAt)}` : ""})`
                    : `— (${s.balance?.effectiveStatus ?? "UNKNOWN"})`}
                  {s.apiVersion && ` · API ${s.apiVersion}`}
                  {s.accountIdentifier && ` · account ${s.accountIdentifier}`}
                </div>
                <div className="flex gap-2 pt-1">
                  <button onClick={() => setForm(toForm(s))} className={btnSmall}>Edit</button>
                  {s.status !== "ACTIVE"
                    ? <button disabled={setStatus.isPending} className={btnSmall}
                        onClick={() => setStatus.mutate({ id: s.supplierId, activate: true })}>Activate</button>
                    : <button disabled={setStatus.isPending} className={btnSmall}
                        onClick={() => setStatus.mutate({ id: s.supplierId, activate: false })}>Disable</button>}
                  <button className={btnSmall}
                    onClick={() => setDetailId(detailId === s.supplierId ? null : s.supplierId)}>
                    {detailId === s.supplierId ? "Hide API tools" : "API tools"}
                  </button>
                </div>
              </Glass>
            ))}
          </div>
        )}
      {detailId && items.find((s) => s.supplierId === detailId) && (
        <SupplierApiTools supplier={items.find((s) => s.supplierId === detailId)!} />
      )}
    </div>
  );
}

// ── Phase 7 API tools: test connection, balance, sync preview, mappings,
// API logs, order-prep draft. Mock suppliers are labelled everywhere; real
// suppliers surface NOT_CONFIGURED / UNSUPPORTED instead of fake data.
const LOG_TYPES = ["TEST_CONNECTION", "BALANCE", "PRODUCT_SYNC_PREVIEW", "COST_SYNC", "AVAILABILITY_SYNC", "ORDER_PREP"];
const LOG_STATUSES = ["SUCCESS", "MOCK_SUCCESS", "ERROR", "NOT_CONFIGURED", "UNSUPPORTED", "RATE_LIMITED", "TIMEOUT"];

function SupplierApiTools({ supplier }: { supplier: Supplier }) {
  const qc = useQueryClient();
  const id = supplier.supplierId;
  const [testResult, setTestResult] = useState<TestConnectionResult | null>(null);
  const [preview, setPreview] = useState<SyncPreview | null>(null);
  const [previewJson, setPreviewJson] = useState("");
  const [draft, setDraft] = useState<OrderPrepDraft | null>(null);
  const [logType, setLogType] = useState("");
  const [logStatus, setLogStatus] = useState("");
  const [actionMsg, setActionMsg] = useState<string | null>(null);

  const invalidate = () => {
    qc.invalidateQueries({ queryKey: ["pm-suppliers"] });
    qc.invalidateQueries({ queryKey: ["pm-supplier-logs", id] });
    qc.invalidateQueries({ queryKey: ["pm-supplier-mappings", id] });
  };
  const test = useMutation({
    mutationFn: () => supplyApi.testConnection(id),
    onSuccess: (r) => { setTestResult(r); invalidate(); },
  });
  const balance = useMutation({
    mutationFn: () => supplyApi.refreshBalance(id),
    onSuccess: (r) => { setActionMsg(r.message ?? `Balance status: ${r.balance.effectiveStatus}`); invalidate(); },
  });
  const runPreview = useMutation({
    mutationFn: () => {
      const text = previewJson.trim();
      if (!text) return supplyApi.syncPreview(id);
      const parsed = JSON.parse(text) as Record<string, unknown>[];
      if (!Array.isArray(parsed)) throw new Error("Paste a JSON array of external products");
      return supplyApi.syncPreview(id, parsed);
    },
    onSuccess: (r) => { setPreview(r); invalidate(); },
  });
  const sync = useMutation({
    mutationFn: (kind: "costs" | "availability") =>
      kind === "costs" ? supplyApi.syncCosts(id) : supplyApi.syncAvailability(id),
    onSuccess: (r) => {
      const updated = r.results.filter((x) => x["result"] === "UPDATED").length;
      setActionMsg(`${r.message} (${updated}/${r.results.length} updated${r.mock ? ", MOCK" : ""})`);
      invalidate();
    },
  });
  const mappingsQ = useQuery({
    queryKey: ["pm-supplier-mappings", id],
    queryFn: () => supplyApi.mappings({ supplierId: id, page: 1 }),
  });
  const disableMapping = useMutation({
    mutationFn: (mappingId: string) => supplyApi.disableMapping(mappingId),
    onSuccess: invalidate,
  });
  const orderPrep = useMutation({
    mutationFn: (mappingId: string) => supplyApi.orderPrep(id, { mappingId, quantity: 1 }),
    onSuccess: (r) => { setDraft(r.draft); invalidate(); },
  });
  const logsQ = useQuery({
    queryKey: ["pm-supplier-logs", id, logType, logStatus],
    queryFn: () => supplyApi.apiLogs({ supplierId: id, type: logType || undefined, status: logStatus || undefined, page: 1, limit: 20 }),
  });
  const anyError = test.error ?? balance.error ?? runPreview.error ?? sync.error ?? orderPrep.error;

  return (
    <Glass className="space-y-4 p-4">
      <div className="flex flex-wrap items-center gap-2">
        <span className="font-semibold">API tools — {supplier.name}</span>
        {supplier.isMock
          ? <Badge tone="amber">MOCK adapter</Badge>
          : <Badge tone="muted">no real adapter installed</Badge>}
        <Badge tone={statusTone(supplier.status)}>{supplier.status}</Badge>
        <span className="text-xs text-white/40">
          credential {supplier.credentialRefMasked ?? "not set"} · timeout {supplier.timeoutMs ?? 10000}ms
          {" "}· retry {supplier.retry?.maxAttempts ?? 2}×
        </span>
      </div>
      {anyError ? <Notice kind="error">{errMsg(anyError)}</Notice> : null}
      {actionMsg && <Notice kind="warn">{actionMsg}</Notice>}

      <div className="flex flex-wrap gap-2">
        <button disabled={test.isPending} onClick={() => test.mutate()} className={btnSmall}>
          {test.isPending ? "Testing…" : "Test connection"}
        </button>
        <button disabled={balance.isPending} onClick={() => balance.mutate()} className={btnSmall}>
          {balance.isPending ? "Refreshing…" : "Refresh balance"}
        </button>
        <button disabled={sync.isPending} onClick={() => sync.mutate("costs")} className={btnSmall}>
          Sync costs{supplier.isMock ? " (mock)" : ""}
        </button>
        <button disabled={sync.isPending} onClick={() => sync.mutate("availability")} className={btnSmall}>
          Sync availability{supplier.isMock ? " (mock)" : ""}
        </button>
      </div>
      <p className="text-xs text-white/40">
        Balance: {supplier.balance?.amount
          ? `${supplier.balance.amount} ${supplier.balance.currency ?? ""} — ${supplier.balance.effectiveStatus}${supplier.balance.stale ? " (stale)" : ""}${supplier.balance.mock ? " (mock, not real money)" : ""}`
          : `unknown (${supplier.balance?.effectiveStatus ?? "UNKNOWN"})`}
        {" "}· Connection: {supplier.connectionStatus ?? "—"}
        {supplier.lastSuccessfulConnectionAt && ` · last success ${timeAgo(supplier.lastSuccessfulConnectionAt)}`}
        {supplier.lastError && ` · last error: ${supplier.lastError}`}
      </p>
      {testResult && (
        <Notice kind={testResult.ok ? "warn" : "error"}>
          {testResult.mock ? "[MOCK] " : ""}{testResult.status} — {testResult.message}
          {testResult.capabilities.length > 0 && ` Capabilities: ${testResult.capabilities.join(", ")}.`}
        </Notice>
      )}

      <div className="space-y-2">
        <div className="text-sm font-medium">Product sync preview (read-only)</div>
        <p className="text-xs text-white/40">
          {supplier.isMock
            ? "Uses the mock catalog, or paste a JSON array of external products to preview against existing mappings."
            : "No adapter: paste a JSON array of external products to preview, otherwise the result is NOT_CONFIGURED / UNSUPPORTED."}
          {" "}Preview never imports, activates or reprices anything.
        </p>
        <textarea value={previewJson} onChange={(e) => setPreviewJson(e.target.value)} rows={3}
          placeholder='[{"externalProductId":"EXT-1","externalSku":"","externalVariantId":"","name":"Item","cost":"1000","currency":"MMK","availability":"AVAILABLE"}]'
          className={`${inputCls} font-mono text-xs`} />
        <button disabled={runPreview.isPending} onClick={() => runPreview.mutate()} className={btnSmall}>
          {runPreview.isPending ? "Previewing…" : "Run preview"}
        </button>
        {preview && (
          <div className="space-y-2">
            <div className="text-xs text-white/60">
              {preview.mock ? "[MOCK] " : ""}{preview.status} — {preview.message}{" "}
              total {preview.summary.total} · new {preview.summary.new} · changed {preview.summary.changed}
              {" "}· unchanged {preview.summary.unchanged} · duplicate {preview.summary.duplicate} · invalid {preview.summary.invalid}
            </div>
            {preview.items.length > 0 && (
              <div className="overflow-x-auto">
                <table className="w-full text-left text-xs">
                  <thead className="text-white/40">
                    <tr><th className="py-1 pr-2">External ID</th><th className="py-1 pr-2">Variant</th>
                      <th className="py-1 pr-2">Name</th><th className="py-1 pr-2">Cost</th>
                      <th className="py-1 pr-2">Availability</th><th className="py-1 pr-2">Action</th><th className="py-1">Changes</th></tr>
                  </thead>
                  <tbody>
                    {preview.items.map((it, i) => (
                      <tr key={i} className="border-t border-white/5">
                        <td className="py-1 pr-2">{it.externalProductId}{it.externalSku ? ` / ${it.externalSku}` : ""}</td>
                        <td className="py-1 pr-2">{it.externalVariantId || "—"}</td>
                        <td className="py-1 pr-2">{it.name || "—"}</td>
                        <td className="py-1 pr-2">{it.cost ? `${it.cost} ${it.currency ?? ""}` : "—"}</td>
                        <td className="py-1 pr-2">{it.availability}</td>
                        <td className="py-1 pr-2"><Badge tone={it.action === "NEW" ? "blue" : it.action === "CHANGED" ? "amber" : "muted"}>{it.action}</Badge></td>
                        <td className="py-1">{it.changes.join("; ")}</td>
                      </tr>
                    ))}
                  </tbody>
                </table>
              </div>
            )}
            {preview.errors.map((e) => (
              <div key={e.index} className="text-xs text-rose-300">Row {e.index}: {e.error}</div>
            ))}
          </div>
        )}
      </div>

      <div className="space-y-2">
        <div className="text-sm font-medium">Mappings</div>
        {mappingsQ.isLoading ? <div className="text-xs text-white/40">Loading mappings…</div>
          : mappingsQ.isError ? <Notice kind="error">{errMsg(mappingsQ.error)}</Notice>
          : !(mappingsQ.data?.items.length) ? <div className="text-xs text-white/40">No mappings for this supplier.</div>
          : (
            <div className="overflow-x-auto">
              <table className="w-full text-left text-xs">
                <thead className="text-white/40">
                  <tr><th className="py-1 pr-2">External</th><th className="py-1 pr-2">Variant (ext → internal)</th>
                    <th className="py-1 pr-2">Cost</th><th className="py-1 pr-2">Availability</th>
                    <th className="py-1 pr-2">Sync</th><th className="py-1 pr-2">Status</th><th className="py-1">Actions</th></tr>
                </thead>
                <tbody>
                  {mappingsQ.data.items.map((m) => (
                    <tr key={m.id} className="border-t border-white/5">
                      <td className="py-1 pr-2">{m.externalProductId}{m.externalSku ? ` / ${m.externalSku}` : ""}<br />
                        <span className="text-white/40">{m.supplierProductName}</span></td>
                      <td className="py-1 pr-2">{m.externalVariantId || "—"} → {m.internalVariantId || "product"}</td>
                      <td className="py-1 pr-2">{m.supplierCost} {m.supplierCurrency}
                        {m.previousCost && <span className="text-white/40"> (was {m.previousCost})</span>}</td>
                      <td className="py-1 pr-2"><Badge tone={statusTone(m.availability)}>{m.availability}</Badge></td>
                      <td className="py-1 pr-2">{m.syncStatus ?? "NEVER_SYNCED"}
                        {m.lastSyncedAt && <span className="text-white/40"> · {timeAgo(m.lastSyncedAt)}</span>}</td>
                      <td className="py-1 pr-2"><Badge tone={statusTone(m.status)}>{m.status}</Badge></td>
                      <td className="py-1">
                        <div className="flex gap-1">
                          {m.status === "ACTIVE" && (
                            <button disabled={disableMapping.isPending} className={btnSmall}
                              onClick={() => disableMapping.mutate(m.id)}>Disable</button>
                          )}
                          <button disabled={orderPrep.isPending || m.status !== "ACTIVE"} className={btnSmall}
                            onClick={() => orderPrep.mutate(m.id)}>Order prep</button>
                        </div>
                      </td>
                    </tr>
                  ))}
                </tbody>
              </table>
            </div>
          )}
        {draft && (
          <Notice kind="warn">
            Order draft {draft.status} — submitted: {String(draft.submitted)}
            {draft.mock ? " [MOCK]" : ""}. {draft.externalProductId} × {draft.quantity}
            {" "}= est. {draft.estimatedCost} {draft.currency}. {draft.warnings.join(" ")}
          </Notice>
        )}
      </div>

      <div className="space-y-2">
        <div className="flex flex-wrap items-center gap-2">
          <span className="text-sm font-medium">API logs</span>
          <div className="w-52"><Select value={logType} onChange={setLogType} options={LOG_TYPES} allLabel="All types" /></div>
          <div className="w-52"><Select value={logStatus} onChange={setLogStatus} options={LOG_STATUSES} allLabel="All statuses" /></div>
        </div>
        {logsQ.isLoading ? <div className="text-xs text-white/40">Loading logs…</div>
          : logsQ.isError ? <Notice kind="error">{errMsg(logsQ.error)}</Notice>
          : !(logsQ.data?.items.length) ? <div className="text-xs text-white/40">No API log entries match.</div>
          : (
            <div className="overflow-x-auto">
              <table className="w-full text-left text-xs">
                <thead className="text-white/40">
                  <tr><th className="py-1 pr-2">When</th><th className="py-1 pr-2">Type</th>
                    <th className="py-1 pr-2">Status</th><th className="py-1 pr-2">Duration</th><th className="py-1">Error</th></tr>
                </thead>
                <tbody>
                  {logsQ.data.items.map((l) => (
                    <tr key={l.id} className="border-t border-white/5">
                      <td className="py-1 pr-2">{l.createdAt ? timeAgo(l.createdAt) : "—"}</td>
                      <td className="py-1 pr-2">{l.type}{l.isMock ? " [MOCK]" : ""}</td>
                      <td className="py-1 pr-2">{l.status}</td>
                      <td className="py-1 pr-2">{l.durationMs !== null ? `${l.durationMs}ms` : "—"}</td>
                      <td className="py-1">{l.errorCode ? `${l.errorCode}: ` : ""}{l.errorMessage ?? ""}</td>
                    </tr>
                  ))}
                </tbody>
              </table>
            </div>
          )}
      </div>
    </Glass>
  );
}
