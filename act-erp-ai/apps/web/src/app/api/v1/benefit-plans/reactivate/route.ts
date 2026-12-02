import { hermesReporting } from "@/server/hermes-reporting";
import { runApprovedBenefitWrite } from "@/server/hermes-benefits-approved";
import { reactivatePlan } from "@/server/hermes-benefits-plans";

export function POST(request: Request) {
  return hermesReporting(request, "benefit-plans:reactivate", (context) => runApprovedBenefitWrite(request, context, reactivatePlan));
}
