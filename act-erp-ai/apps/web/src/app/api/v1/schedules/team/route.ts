import { db } from "@/lib/db";
import { BUSINESS_TIME_ZONE } from "@/lib/format";
import { shiftEndDate } from "@/lib/schedule-rules";
import { dateOnlyToString } from "@/lib/time-rules";
import { hermesReporting } from "@/server/hermes-reporting";
import { reportingDateRange } from "@/server/reporting-workbook";

const shiftLimit = 200;

export function GET(request: Request) {
  return hermesReporting(request, "team-schedules:read", async () => {
    const query = new URL(request.url).searchParams;
    const departmentId = query.get("departmentId") ?? "";
    const from = query.get("from") ?? "";
    const to = query.get("to") ?? "";
    const dates = reportingDateRange({ from, to });
    if (!dates || !/^[A-Za-z0-9_-]{1,80}$/.test(departmentId)) {
      return {
        response: Response.json({ error: "Provide a department ID and an inclusive range of up to 31 days." }, { status: 400 }),
        target: "Schedule",
      };
    }

    const target = `Department:${departmentId}`;
    const metadata = { from, to };
    const rows = await db.schedule.findMany({
      where: { employee: { departmentId }, date: { gte: dates.from, lte: dates.to } },
      orderBy: [{ date: "asc" }, { startTime: "asc" }, { id: "asc" }],
      take: shiftLimit + 1,
      select: { id: true, employeeId: true, date: true, startTime: true, endTime: true, jobCode: true },
    });
    if (rows.length > shiftLimit) {
      return {
        response: Response.json({ error: "More than 200 shifts match. Use a shorter date range." }, { status: 422 }),
        target,
        metadata,
      };
    }
    const shifts = rows.map((row) => {
      const date = dateOnlyToString(row.date);
      return { ...row, date, endDate: shiftEndDate(date, row.startTime, row.endTime) };
    });
    return {
      response: Response.json({ departmentId, timeZone: BUSINESS_TIME_ZONE, shifts }),
      target,
      metadata: { ...metadata, resultCount: shifts.length },
    };
  });
}
