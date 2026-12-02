import { hermesReporting } from "@/server/hermes-reporting";
import { listHermesNotifications, sendHermesNotification } from "@/server/hermes-admin-notifications";

export function GET(request: Request) {
  return hermesReporting(request, "notifications:read", () => listHermesNotifications(request));
}

export function POST(request: Request) {
  return hermesReporting(request, "notifications:send", (context) => sendHermesNotification(request, context));
}
