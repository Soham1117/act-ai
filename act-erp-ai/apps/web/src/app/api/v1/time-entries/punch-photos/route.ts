import { db } from "@/lib/db";
import { BUSINESS_TIME_ZONE } from "@/lib/format";
import { dateOnlyToString } from "@/lib/time-rules";
import { hermesReporting } from "@/server/hermes-reporting";
import { readEmployeeDateQuery } from "@/server/reporting-query";

const entryLimit = 200;

/** Metadata only: whether a kiosk photo exists for each punch. Storage keys and image bytes are never returned. */
export function GET(request: Request) {
  return hermesReporting(request, "time-punch-photos:read", async (): Promise<{ response: Response; target?: string; metadata?: Record<string, string | number> }> => {
    const input = readEmployeeDateQuery(request);
    if (!input) {
      return {
        response: Response.json({ error: "Provide an employee ID and an inclusive date range of up to 31 days." }, { status: 400 }),
        target: "TimeEntry",
      };
    }
    const { employeeId, from, to, dates } = input;
    const target = `Employee:${employeeId}`;
    const rows = await db.timeEntry.findMany({
      where: { employeeId, date: { gte: dates.from, lte: dates.to }, source: "KIOSK" },
      orderBy: [{ date: "asc" }, { clockIn: "asc" }, { id: "asc" }],
      take: entryLimit + 1,
      select: {
        id: true, date: true, clockIn: true, clockOut: true, kioskLabel: true,
        clockInPhotoKey: true, clockOutPhotoKey: true,
      },
    });
    if (rows.length > entryLimit) {
      return { response: Response.json({ error: "More than 200 entries match. Use a shorter date range." }, { status: 422 }), target, metadata: { from, to } };
    }
    const entries = rows.map(({ clockInPhotoKey, clockOutPhotoKey, ...entry }) => ({
      ...entry, date: dateOnlyToString(entry.date),
      hasClockInPhoto: Boolean(clockInPhotoKey), hasClockOutPhoto: Boolean(clockOutPhotoKey),
    }));
    return {
      response: Response.json({ employeeId, timeZone: BUSINESS_TIME_ZONE, entries }),
      target,
      metadata: { from, to, resultCount: entries.length },
    };
  });
}
