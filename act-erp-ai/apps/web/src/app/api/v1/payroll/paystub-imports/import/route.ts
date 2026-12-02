import { importApprovedPaystubs } from "@/server/hermes-payroll-paystubs";

export const runtime = "nodejs";

export function POST(request: Request) {
  return importApprovedPaystubs(request);
}
