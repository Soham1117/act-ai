import { db } from "@/lib/db";
import { BUSINESS_TIME_ZONE } from "@/lib/format";
import { dateOnlyToString } from "@/lib/time-rules";
import { hermesReporting } from "@/server/hermes-reporting";
import { closedPeriodMessage } from "@/server/payroll-close";

const breakLimit = 100;

export function GET(request: Request) {
  return hermesReporting(request, "time-corrections:read", async () => {
    const entryId = new URL(request.url).searchParams.get("entryId") ?? "";
    if (!/^[A-Za-z0-9_-]{1,80}$/.test(entryId)) {
      return { response: Response.json({ error: "Provide a time-entry ID." }, { status: 400 }), target: "TimeEntry" };
    }

    const target = `TimeEntry:${entryId}`;
    const entry = await db.timeEntry.findUnique({
      where: { id: entryId },
      select: {
        id: true,
        employeeId: true,
        date: true,
        clockIn: true,
        clockOut: true,
        jobCode: true,
        totalWorkMin: true,
        totalBreakMin: true,
        status: true,
        approvalStatus: true,
        updatedAt: true,
        breaks: {
          orderBy: [{ startTime: "asc" }, { id: "asc" }],
          take: breakLimit + 1,
          select: { id: true, startTime: true, endTime: true, durationMin: true, type: true },
        },
      },
    });
    if (!entry) return { response: new Response(null, { status: 404 }), target };
    if (entry.breaks.length > breakLimit) {
      return { response: Response.json({ error: "This time entry has more than 100 breaks." }, { status: 422 }), target };
    }

    const date = dateOnlyToString(entry.date);
    const locked = Boolean(await closedPeriodMessage(entry.date));
    return {
      response: Response.json({ timeZone: BUSINESS_TIME_ZONE, entry: { ...entry, date }, payrollLocked: locked }),
      target,
      metadata: { employeeId: entry.employeeId, date },
    };
  });
}
