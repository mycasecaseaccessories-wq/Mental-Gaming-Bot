// Shared audit-log writer for admin product management routes.
// Details are sanitized (no secrets, no bulk payloads) before storage.
// Best-effort: a failed audit write is logged, never fails the mutation
// that already succeeded (same convention as admin.ts writeAudit).
import { getCollection } from "./mongodb";
import { logger } from "./logger";
import { sanitizeAuditDetails } from "../../../../lib/product-core/index.js";

export async function writeAdminAudit(
  adminId: number,
  action: string,
  targetId: string | null,
  targetType: string,
  details: Record<string, unknown> = {},
): Promise<void> {
  try {
    const logs = await getCollection("auditlogs");
    await logs.insertOne({
      adminId,
      action,
      targetId,
      targetType,
      details: sanitizeAuditDetails(details),
      timestamp: new Date(),
    } as never);
  } catch (err) {
    logger.error({ err, action }, "admin audit write failed");
  }
}
