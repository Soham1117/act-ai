import { hermesReporting } from "@/server/hermes-reporting";
import { listHermesAuditEvents } from "@/server/hermes-admin-reads";

export function GET(request: Request) {
  return hermesReporting(request, "audit-events:read", () => listHermesAuditEvents(request));
}
