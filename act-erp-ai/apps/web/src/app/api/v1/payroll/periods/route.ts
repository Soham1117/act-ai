import { db } from "@/lib/db";
import { periodState } from "@/lib/payroll-period";
import { dateOnlyToString, parseDateOnly } from "@/lib/time-rules";
import { hermesReporting } from "@/server/hermes-reporting";
import { loadPeriodCounts } from "@/server/payroll-close";

const periodLimit = 30;

export function GET(request: Request) {
  return hermesReporting(request, "payroll-periods:read", async () => {
    const query = new URL(request.url).searchParams;
    const from = query.get("from") ?? "";
    const to = query.get("to") ?? "";
    const start = parseDateOnly(from);
    const end = parseDateOnly(to);
    const target = "PayrollCalendar";
    if (!start || !end || start > end || end.getTime() - start.getTime() >= 366 * 86_400_000) {
      return {
        response: Response.json({ error: "Provide an inclusive pay-date range of up to 366 days." }, { status: 400 }),
        target,
      };
    }

    const metadata = { from, to };
    const rows = await db.payrollCalendar.findMany({
      where: { payDate: { gte: start, lte: end } },
      select: { id: true, title: true, payPeriodStart: true, payPeriodEnd: true, payDate: true, closedAt: true },
      orderBy: [{ payDate: "desc" }, { id: "asc" }],
      take: periodLimit + 1,
    });
    if (rows.length > periodLimit) {
      return {
        response: Response.json({ error: "More than 30 pay periods match. Use a shorter date range." }, { status: 422 }),
        target,
        metadata,
      };
    }
    const counts = await loadPeriodCounts(rows);
    const periods = rows.map((row) => {
      const { pending, open } = counts.get(row.id) ?? { pending: 0, open: 0 };
      return {
        id: row.id,
        title: row.title,
        from: dateOnlyToString(row.payPeriodStart),
        to: dateOnlyToString(row.payPeriodEnd),
        payDate: dateOnlyToString(row.payDate),
        state: periodState({
          start: row.payPeriodStart, end: row.payPeriodEnd, closedAt: row.closedAt, pending, open,
        }),
        pending,
        open,
      };
    });
    return {
      response: Response.json({ periods }),
      target,
      metadata: { ...metadata, resultCount: periods.length },
    };
  });
}
