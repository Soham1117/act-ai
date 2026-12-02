import { hermesReporting } from "@/server/hermes-reporting";
import { readHermesPolicy, updateHermesPolicy } from "@/server/hermes-admin-policy";

export function GET(request: Request) {
  return hermesReporting(request, "watch-policy:read", async () => ({
    response: Response.json(await readHermesPolicy()),
    target: "WatchRuleConfig:policy",
  }));
}

export function POST(request: Request) {
  return hermesReporting(request, "watch-policy:update", (context) => updateHermesPolicy(request, context));
}
