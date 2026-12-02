import { deleteApprovedPaystub } from "@/server/hermes-payroll-paystubs";

export const runtime = "nodejs";

export function POST(request: Request) {
  return deleteApprovedPaystub(request);
}
