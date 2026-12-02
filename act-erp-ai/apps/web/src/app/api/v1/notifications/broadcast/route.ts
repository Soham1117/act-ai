import { hermesReporting } from "@/server/hermes-reporting";
import { broadcastHermesNotification } from "@/server/hermes-admin-notifications";

export function POST(request: Request) {
  return hermesReporting(request, "notifications:broadcast", (context) => broadcastHermesNotification(request, context));
}
