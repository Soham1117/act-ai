import { hermesReporting } from "@/server/hermes-reporting";
import { listHermesWatchFindings } from "@/server/hermes-admin-watch";

export function GET(request: Request) {
  return hermesReporting(request, "watch-findings:read", () => listHermesWatchFindings(request));
}
