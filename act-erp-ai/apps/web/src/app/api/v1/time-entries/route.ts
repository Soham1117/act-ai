import { db } from "@/lib/db";
import { BUSINESS_TIME_ZONE } from "@/lib/format";
import { dateOnlyToString } from "@/lib/time-rules";
import { hermesReporting } from "@/server/hermes-reporting";
import { readEmployeeDateQuery } from "@/server/reporting-query";

const entryLimit = 200;

export function GET(request: Request) {
  return hermesReporting(request, "time-entries:read", async () => {
    const input = readEmployeeDateQuery(request);
    if (!input) {
      return {
        response: Response.json({ error: "Provide an employee ID and an inclusive date range of up to 31 days." }, { status: 400 }),
        target: "TimeEntry",
      };
    }

    const { employeeId, from, to, dates } = input;
    const target = `Employee:${employeeId}`;
    const metadata = { from, to };
    const employee = await db.employee.findUnique({
      where: { id: employeeId },
      select: {
        timeEntries: {
          where: { date: { gte: dates.from, lte: dates.to } },
          orderBy: [{ date: "asc" }, { clockIn: "asc" }, { id: "asc" }],
          take: entryLimit + 1,
          select: {
            id: true,
            date: true,
            clockIn: true,
            clockOut: true,
            totalBreakMin: true,
            totalWorkMin: true,
            jobCode: true,
            status: true,
            approvalStatus: true,
          },
        },
      },
    });
    if (!employee) return { response: new Response(null, { status: 404 }), target, metadata };
    if (employee.timeEntries.length > entryLimit) {
      return {
        response: Response.json({ error: "More than 200 entries match. Use a shorter date range." }, { status: 422 }),
        target,
        metadata,
      };
    }

    const entries = employee.timeEntries.map((entry) => ({ ...entry, date: dateOnlyToString(entry.date) }));
    return {
      response: Response.json({ employeeId, timeZone: BUSINESS_TIME_ZONE, entries }),
      target,
      metadata: { ...metadata, resultCount: entries.length },
    };
  });
}
