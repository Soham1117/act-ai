import { hermesReporting } from "@/server/hermes-reporting";
import { runApprovedBenefitWrite } from "@/server/hermes-benefits-approved";
import { endEnrollment } from "@/server/hermes-benefits-enrollments";

export function POST(request: Request) {
  return hermesReporting(request, "benefit-enrollments:end", (context) => runApprovedBenefitWrite(request, context, endEnrollment));
}
