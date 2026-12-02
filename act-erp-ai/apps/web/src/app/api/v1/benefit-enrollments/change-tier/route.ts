import { hermesReporting } from "@/server/hermes-reporting";
import { runApprovedBenefitWrite } from "@/server/hermes-benefits-approved";
import { changeEnrollmentTier } from "@/server/hermes-benefits-enrollments";

export function POST(request: Request) {
  return hermesReporting(request, "benefit-enrollments:change-tier", (context) => runApprovedBenefitWrite(request, context, changeEnrollmentTier));
}
