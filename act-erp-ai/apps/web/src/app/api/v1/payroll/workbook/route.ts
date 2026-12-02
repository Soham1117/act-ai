import { hermesReporting } from "@/server/hermes-reporting";
import { loadPayrollWorkbook } from "@/server/payroll-workbook-data";
import { workbookResponse } from "@/server/reporting-workbook";

export function GET(request: Request) {
  return hermesReporting(request, "payroll-workbooks:export", async () => {
    const query = new URL(request.url).searchParams;
    const periodId = query.get("periodId") ?? "";
    const count = query.get("count") ?? "1";
    if (!/^[A-Za-z0-9_-]{1,80}$/.test(periodId) || !/^[1-6]$/.test(count)) {
      return {
        response: Response.json({ error: "Provide a payroll period ID and a period count from 1 to 6." }, { status: 400 }),
        target: "PayrollCalendar",
      };
    }

    const target = `PayrollCalendar:${periodId}`;
    const result = await loadPayrollWorkbook(periodId, Number(count));
    if (!result) return { response: new Response(null, { status: 404 }), target };

    return {
      response: workbookResponse(result.xlsx, result.filename),
      target,
      metadata: {
        periods: result.periods,
        from: result.from,
        to: result.to,
        pendingEntries: result.pendingCount,
        bytes: result.xlsx.length,
      },
    };
  });
}
