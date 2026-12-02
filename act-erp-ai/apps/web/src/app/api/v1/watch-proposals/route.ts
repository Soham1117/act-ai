import { hermesReporting } from "@/server/hermes-reporting";
import { listHermesWatchProposals } from "@/server/hermes-admin-reads";

export function GET(request: Request) {
  return hermesReporting(request, "watch-proposals:read", () => listHermesWatchProposals(request));
}
