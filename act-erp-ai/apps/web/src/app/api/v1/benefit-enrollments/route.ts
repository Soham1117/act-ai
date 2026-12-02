import { hermesReporting } from "@/server/hermes-reporting";
import { runApprovedBenefitWrite } from "@/server/hermes-benefits-approved";
import { createEnrollment } from "@/server/hermes-benefits-enrollments";

export function POST(request: Request) {
  return hermesReporting(request, "benefit-enrollments:create", (context) => runApprovedBenefitWrite(request, context, createEnrollment));
}
