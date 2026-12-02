import { hermesReporting } from "@/server/hermes-reporting";
import { actOnHermesFinding } from "@/server/hermes-admin-watch";

export function POST(request: Request) {
  return hermesReporting(request, "watch-findings:act", (context) => actOnHermesFinding(request, context));
}
