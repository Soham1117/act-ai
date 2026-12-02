import { changeApprovedPayrollPeriod } from "@/server/hermes-payroll-period";

export function POST(request: Request) {
  return changeApprovedPayrollPeriod(request, "reopen");
}
