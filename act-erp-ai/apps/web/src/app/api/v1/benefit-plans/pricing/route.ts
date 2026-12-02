import { hermesReporting } from "@/server/hermes-reporting";
import { runApprovedBenefitWrite } from "@/server/hermes-benefits-approved";
import { updatePricing } from "@/server/hermes-benefits-plans";

export function POST(request: Request) {
  return hermesReporting(request, "benefit-plan-pricing:update", (context) => runApprovedBenefitWrite(request, context, updatePricing));
}
