import { approvedWrite } from "@/server/hermes-requests-write";
import { leaveBalanceAdjust } from "@/server/hermes-requests-ops";

export function POST(request: Request) {
  return approvedWrite(request, leaveBalanceAdjust);
}
