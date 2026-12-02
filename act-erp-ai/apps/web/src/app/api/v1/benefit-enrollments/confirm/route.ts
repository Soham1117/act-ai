import { hermesReporting } from "@/server/hermes-reporting";
import { runApprovedBenefitWrite } from "@/server/hermes-benefits-approved";
import { confirmEnrollment } from "@/server/hermes-benefits-enrollments";

export function POST(request: Request) {
  return hermesReporting(request, "benefit-enrollments:confirm", (context) => runApprovedBenefitWrite(request, context, confirmEnrollment));
}
