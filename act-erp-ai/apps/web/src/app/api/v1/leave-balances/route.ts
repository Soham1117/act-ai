import { currentLeaveYear, loadLeaveBalances } from "@/lib/leave-balance-db";
import { validRecordId } from "@/server/hermes-record-page";
import { hermesReporting } from "@/server/hermes-reporting";

export function GET(request: Request) {
  return hermesReporting(request, "leave-balances:read", async () => {
    const params = new URL(request.url).searchParams;
    const employeeId = params.get("employeeId");
    const requestedYear = params.get("year");
    const year = requestedYear === null ? currentLeaveYear() : Number(requestedYear);
    if (!validRecordId(employeeId) || (requestedYear !== null && !/^\d{4}$/.test(requestedYear)) || year < 1900 || year > 2200) {
      return {
        response: Response.json({ error: "Provide a valid employee ID and a year from 1900 to 2200." }, { status: 400 }),
        target: "LeaveBalance",
      };
    }

    const target = `Employee:${employeeId}`;
    const balances = await loadLeaveBalances(employeeId, year);
    if (!balances) return { response: new Response(null, { status: 404 }), target, metadata: { year } };
    return {
      response: Response.json({ employeeId, ...balances }),
      target,
      metadata: { year },
    };
  });
}
