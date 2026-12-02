import { hermesReporting } from "@/server/hermes-reporting";
import { runApprovedBenefitWrite } from "@/server/hermes-benefits-approved";
import { overrideEligibility } from "@/server/hermes-benefits-policies";

export function POST(request: Request) {
  return hermesReporting(request, "benefit-eligibility:override", (context) => runApprovedBenefitWrite(request, context, overrideEligibility));
}
