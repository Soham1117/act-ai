import { approvedWrite } from "@/server/hermes-requests-write";
import { leaveApprove } from "@/server/hermes-requests-ops";

export function POST(request: Request) {
  return approvedWrite(request, leaveApprove);
}
