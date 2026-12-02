import { hermesReporting } from "@/server/hermes-reporting";
import { readHermesSettings } from "@/server/hermes-admin-reads";

export function GET(request: Request) {
  return hermesReporting(request, "settings:read", () => readHermesSettings());
}
