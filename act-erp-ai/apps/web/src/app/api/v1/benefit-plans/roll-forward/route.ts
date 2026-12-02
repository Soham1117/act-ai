import { hermesReporting } from "@/server/hermes-reporting";
import { runApprovedBenefitWrite } from "@/server/hermes-benefits-approved";
import { rollForwardPlan } from "@/server/hermes-benefits-plans";

export function POST(request: Request) {
  return hermesReporting(request, "benefit-plans:roll-forward", (context) => runApprovedBenefitWrite(request, context, rollForwardPlan));
}
