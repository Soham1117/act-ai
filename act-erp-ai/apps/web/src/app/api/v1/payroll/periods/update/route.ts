import { changePayrollCalendar } from "@/server/hermes-payroll-calendar";

export function POST(request: Request) {
  return changePayrollCalendar(request, "update");
}
