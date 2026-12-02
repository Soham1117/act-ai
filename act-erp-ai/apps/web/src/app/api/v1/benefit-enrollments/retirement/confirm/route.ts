import { hermesReporting } from "@/server/hermes-reporting";
import { runApprovedBenefitWrite } from "@/server/hermes-benefits-approved";
import { confirmElection } from "@/server/hermes-benefits-enrollments";

export function POST(request: Request) {
  return hermesReporting(request, "retirement-elections:confirm", (context) => runApprovedBenefitWrite(request, context, confirmElection));
}
