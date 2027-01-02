// Product-management activity log (audit trail, secrets sanitized server-side;
// credentialRef is shown only as hasCredentialRef).
import { useState } from "react";
import { useQuery } from "@tanstack/react-query";
import { Glass } from "@/components/Glass";
import { timeAgo } from "@/lib/format";
import { pmApi } from "@/lib/adminProducts";
import { Badge, Empty, ErrorBox, Field, Loading, Pager, inputCls } from "./ui";

export default function Activity() {
  const [action, setAction] = useState("");
  const [targetId, setTargetId] = useState("");
  const [page, setPage] = useState(1);
  const q = useQuery({
    queryKey: ["pm-activity", action, targetId, page],
    queryFn: () => pmApi.activity({ action, targetId, page }),
  });

  return (
    <div className="space-y-4">
      <Glass className="grid gap-3 p-4 sm:grid-cols-2">
        <Field label="Action filter" hint="e.g. CREATE_PRODUCT, UPDATE_PRICING_RULE, IMPORT_PRODUCTS_CSV">
          <input value={action} onChange={(e) => { setAction(e.target.value.trim()); setPage(1); }}
            placeholder="All product-management actions" className={inputCls} />
        </Field>
        <Field label="Target ID filter">
          <input value={targetId} onChange={(e) => { setTargetId(e.target.value.trim()); setPage(1); }}
            placeholder="Product / category / supplier id" className={inputCls} />
        </Field>
      </Glass>

      {q.isLoading ? <Loading />
        : q.isError ? <ErrorBox error={q.error} onRetry={() => q.refetch()} />
        : !q.data?.items.length ? <Empty title="No activity recorded" />
        : (
          <div className="space-y-2">
            {q.data.items.map((item) => (
              <Glass key={item.id} className="space-y-1.5 p-4">
                <div className="flex flex-wrap items-center gap-2">
                  <Badge tone="gold">{item.action}</Badge>
                  {item.targetType && <Badge>{item.targetType}</Badge>}
                  <span className="text-xs text-white/40">
                    {item.timestamp ? timeAgo(item.timestamp) : ""}
                    {item.adminId !== null && item.adminId !== undefined
                      ? ` · admin ${String(item.adminId)}` : ""}
                  </span>
                </div>
                {item.targetId && (
                  <div className="break-all text-xs text-muted-foreground">Target: {item.targetId}</div>
                )}
                {item.details && Object.keys(item.details).length > 0 && (
                  <pre className="overflow-x-auto rounded-lg bg-black/30 px-3 py-2 text-xs text-white/60">
                    {JSON.stringify(item.details, null, 1)}
                  </pre>
                )}
              </Glass>
            ))}
          </div>
        )}
      {q.data && <Pager page={q.data.page} pages={q.data.pages} total={q.data.total} onPage={setPage} />}
    </div>
  );
}
