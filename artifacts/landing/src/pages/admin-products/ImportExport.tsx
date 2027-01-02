// CSV export (download) + import with dry-run preview before apply.
// Import is OWN-products only server-side; create-only never overwrites,
// upsert updates only rows whose id matches an existing product.
import { useState } from "react";
import { useMutation, useQueryClient } from "@tanstack/react-query";
import { Download, FileUp } from "lucide-react";
import { Glass } from "@/components/Glass";
import { errMsg, pmApi, type ImportPreview } from "@/lib/adminProducts";
import { Badge, Check, Field, Notice, Select, btnGhost, btnPrimary, inputCls } from "./ui";

const IMPORT_COLUMNS =
  "id, sku, name, category, brand, productClass, productSource, productType, " +
  "deliveryMode, status, finalPrice, originalPrice, costPrice, stockCount, sortOrder, tags, description";

export default function ImportExport() {
  const qc = useQueryClient();
  const [csv, setCsv] = useState("");
  const [fileName, setFileName] = useState("");
  const [mode, setMode] = useState("create-only");
  const [preview, setPreview] = useState<ImportPreview | null>(null);
  const [confirmApply, setConfirmApply] = useState(false);

  const exportMut = useMutation({ mutationFn: pmApi.exportCsv });
  const previewMut = useMutation({
    mutationFn: () => pmApi.importPreview(csv, mode),
    onSuccess: (data) => { setPreview(data); setConfirmApply(false); },
  });
  const applyMut = useMutation({
    mutationFn: () => pmApi.importApply(csv, mode),
    onSuccess: () => {
      qc.invalidateQueries({ queryKey: ["pm-products"] });
      qc.invalidateQueries({ queryKey: ["pm-dashboard"] });
    },
  });

  const onFile = async (file: File | undefined) => {
    if (!file) return;
    setFileName(file.name);
    setCsv(await file.text());
    setPreview(null);
  };

  return (
    <div className="space-y-4">
      <Glass className="space-y-3 p-4">
        <div className="font-semibold">Export CSV</div>
        <p className="text-xs text-white/40">
          Manager-only export (includes cost). Credentials are never exported.
        </p>
        <div className="flex flex-wrap gap-2">
          {(["products", "categories", "variants"] as const).map((kind) => (
            <button key={kind} disabled={exportMut.isPending}
              onClick={() => exportMut.mutate(kind)} className={btnGhost}>
              <Download className="h-4 w-4" /> {kind}.csv
            </button>
          ))}
        </div>
        {exportMut.isError && <Notice kind="error">{errMsg(exportMut.error)}</Notice>}
        {exportMut.isSuccess && <Notice kind="ok">Download started.</Notice>}
      </Glass>

      <Glass className="space-y-3 p-4">
        <div className="font-semibold">Import products CSV</div>
        <p className="text-xs text-white/40">
          Columns: {IMPORT_COLUMNS}. Tags are pipe-separated (a|b). Only OWN
          products can be imported — supplier-sourced rows are rejected.
          Max 500 rows / 512KB.
        </p>
        <div className="grid gap-3 sm:grid-cols-2">
          <Field label="Mode">
            <Select value={mode} onChange={(v) => { setMode(v); setPreview(null); }}
              options={[["create-only", "Create only (never overwrite)"],
                ["upsert", "Upsert (update rows with matching id)"]] as const} />
          </Field>
          <Field label="CSV file">
            <label className={`${btnGhost} cursor-pointer`}>
              <FileUp className="h-4 w-4" /> {fileName || "Choose .csv file"}
              <input type="file" accept=".csv,text/csv" className="hidden"
                onChange={(e) => onFile(e.target.files?.[0])} />
            </label>
          </Field>
        </div>
        <Field label="…or paste CSV">
          <textarea value={csv} rows={6} spellCheck={false}
            onChange={(e) => { setCsv(e.target.value); setPreview(null); }}
            placeholder={"sku,name,category,finalPrice\nMLBB-86,86 Diamonds,Mobile Legends,5500"}
            className={`${inputCls} font-mono text-xs`} />
        </Field>
        {previewMut.isError && <Notice kind="error">{errMsg(previewMut.error)}</Notice>}
        <button disabled={previewMut.isPending || !csv.trim()}
          onClick={() => previewMut.mutate()} className={btnPrimary}>
          {previewMut.isPending ? "Checking…" : "Preview (dry run)"}
        </button>

        {preview && (
          <div className="space-y-3 rounded-2xl border border-white/10 bg-black/20 p-4">
            <div className="flex flex-wrap gap-2">
              <Badge>{preview.summary.total} rows</Badge>
              <Badge tone="green">{preview.summary.create} to create</Badge>
              <Badge tone="blue">{preview.summary.update} to update</Badge>
              <Badge tone={preview.summary.error ? "red" : "muted"}>{preview.summary.error} errors</Badge>
            </div>
            {preview.creates.length > 0 && (
              <div className="text-sm">
                <div className="mb-1 text-xs text-muted-foreground">Creates</div>
                {preview.creates.slice(0, 20).map((c) => (
                  <div key={c.rowNumber} className="text-xs text-white/70">
                    Row {c.rowNumber}: {c.name}{c.sku ? ` (${c.sku})` : ""}
                  </div>
                ))}
                {preview.creates.length > 20 && (
                  <div className="text-xs text-white/40">…and {preview.creates.length - 20} more</div>
                )}
              </div>
            )}
            {preview.updates.length > 0 && (
              <div className="text-sm">
                <div className="mb-1 text-xs text-muted-foreground">Updates</div>
                {preview.updates.slice(0, 20).map((u) => (
                  <div key={u.rowNumber} className="text-xs text-white/70">
                    Row {u.rowNumber}: {u.id} — {u.fields.join(", ")}
                  </div>
                ))}
              </div>
            )}
            {preview.errors.length > 0 && (
              <div className="text-sm">
                <div className="mb-1 text-xs text-rose-400">Errors (these rows will be skipped)</div>
                {preview.errors.map((e) => (
                  <div key={e.rowNumber} className="text-xs text-rose-300">
                    Row {e.rowNumber}: {e.error}
                  </div>
                ))}
              </div>
            )}
            <Check label="I reviewed the preview and confirm applying this import"
              checked={confirmApply} onChange={setConfirmApply} />
            {applyMut.isError && <Notice kind="error">{errMsg(applyMut.error)}</Notice>}
            {applyMut.isSuccess && (
              <Notice kind={applyMut.data.failed.length ? "warn" : "ok"}>
                Applied {applyMut.data.applied.length} rows
                {applyMut.data.failed.length
                  ? `, ${applyMut.data.failed.length} failed: ${applyMut.data.failed
                      .map((f) => `row ${f.rowNumber} (${f.error})`).join("; ")}`
                  : "."}
              </Notice>
            )}
            <button disabled={!confirmApply || applyMut.isPending}
              onClick={() => applyMut.mutate()} className={btnPrimary}>
              {applyMut.isPending ? "Applying…" : "Apply import"}
            </button>
          </div>
        )}
      </Glass>
    </div>
  );
}
