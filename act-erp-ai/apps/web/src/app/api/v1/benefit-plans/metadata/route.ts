import { updateHermesPlanMetadata } from "@/server/hermes-benefits-plans";
import { hermesReporting } from "@/server/hermes-reporting";

export function PATCH(request: Request) {
  return hermesReporting(request, "benefit-plan-metadata:update", (context) => updateHermesPlanMetadata(request, context));
}
