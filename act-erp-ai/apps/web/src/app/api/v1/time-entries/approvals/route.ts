import { db } from "@/lib/db";
import { BUSINESS_TIME_ZONE } from "@/lib/format";
import { dateOnlyToString } from "@/lib/time-rules";
import { hermesReporting } from "@/server/hermes-reporting";
import { reportingDateRange } from "@/server/reporting-workbook";

const entryLimit = 200;

export function GET(request: Request) {
  return hermesReporting(request, "time-approvals:read", async () => {
    const query = new URL(request.url).searchParams;
    const from = query.get("from") ?? "";
    const to = query.get("to") ?? "";
    const employeeId = query.get("employeeId");
    const dates = reportingDateRange({ from, to });
    if (!dates || (employeeId !== null && !/^[A-Za-z0-9_-]{1,80}$/.test(employeeId))) {
      return {
        response: Response.json({ error: "Provide an inclusive range of up to 31 days and an optional employee ID." }, { status: 400 }),
        target: "TimeEntryApproval",
      };
    }

    const target = employeeId ? `Employee:${employeeId}` : "TimeEntryApproval";
    const metadata = { from, to };
    const rows = await db.timeEntry.findMany({
      where: {
        date: { gte: dates.from, lte: dates.to },
        employeeId: employeeId ?? undefined,
        approvalStatus: "PENDING",
        status: "COMPLETED",
        clockOut: { not: null },
      },
      select: {
        id: true,
        employeeId: true,
        date: true,
        clockIn: true,
        clockOut: true,
        jobCode: true,
        totalWorkMin: true,
        updatedAt: true,
      },
      orderBy: [{ date: "asc" }, { clockIn: "asc" }, { id: "asc" }],
      take: entryLimit + 1,
    });
    if (rows.length > entryLimit) {
      return {
        response: Response.json({ error: "More than 200 entries match. Use a shorter date range or specify an employee." }, { status: 422 }),
        target,
        metadata,
      };
    }

    const entries = rows.map((row) => ({ ...row, date: dateOnlyToString(row.date) }));
    return {
      response: Response.json({ timeZone: BUSINESS_TIME_ZONE, entries }),
      target,
      metadata: { ...metadata, resultCount: entries.length },
    };
  });
}
