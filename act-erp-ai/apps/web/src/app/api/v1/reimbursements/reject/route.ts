import { approvedWrite } from "@/server/hermes-requests-write";
import { reimbursementReject } from "@/server/hermes-requests-ops";

export function POST(request: Request) {
  return approvedWrite(request, reimbursementReject);
}
