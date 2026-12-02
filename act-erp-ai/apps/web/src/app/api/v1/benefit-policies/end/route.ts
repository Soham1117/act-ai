import { hermesReporting } from "@/server/hermes-reporting";
import { runApprovedBenefitWrite } from "@/server/hermes-benefits-approved";
import { endPolicy } from "@/server/hermes-benefits-policies";

export function POST(request: Request) {
  return hermesReporting(request, "benefit-policies:end", (context) => runApprovedBenefitWrite(request, context, endPolicy));
}
