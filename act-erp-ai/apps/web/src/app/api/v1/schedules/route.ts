import { db } from "@/lib/db";
import { BUSINESS_TIME_ZONE } from "@/lib/format";
import { dateOnlyToString } from "@/lib/time-rules";
import { shiftEndDate } from "@/lib/schedule-rules";
import { hermesReporting } from "@/server/hermes-reporting";
import { createHermesSchedule } from "@/server/hermes-schedule-create";
import { editHermesSchedule } from "@/server/hermes-schedule-update";
import { readEmployeeDateQuery } from "@/server/reporting-query";

const shiftLimit = 200;

export function GET(request: Request) {
  return hermesReporting(request, "schedules:read", async () => {
    const input = readEmployeeDateQuery(request);
    if (!input) {
      return {
        response: Response.json({ error: "Provide an employee ID and an inclusive date range of up to 31 days." }, { status: 400 }),
        target: "Schedule",
      };
    }

    const { employeeId, from, to, dates } = input;
    const target = `Employee:${employeeId}`;
    const metadata = { from, to };
    const employee = await db.employee.findUnique({
      where: { id: employeeId },
      select: {
        schedules: {
          where: { date: { gte: dates.from, lte: dates.to } },
          orderBy: [{ date: "asc" }, { startTime: "asc" }, { id: "asc" }],
          take: shiftLimit + 1,
          select: { id: true, date: true, startTime: true, endTime: true, jobCode: true, updatedAt: true },
        },
      },
    });
    if (!employee) return { response: new Response(null, { status: 404 }), target, metadata };
    if (employee.schedules.length > shiftLimit) {
      return {
        response: Response.json({ error: "More than 200 shifts match. Use a shorter date range." }, { status: 422 }),
        target,
        metadata,
      };
    }

    const shifts = employee.schedules.map((shift) => {
      const date = dateOnlyToString(shift.date);
      return { ...shift, date, endDate: shiftEndDate(date, shift.startTime, shift.endTime) };
    });
    return {
      response: Response.json({ employeeId, timeZone: BUSINESS_TIME_ZONE, shifts }),
      target,
      metadata: { ...metadata, resultCount: shifts.length },
    };
  });
}

export function POST(request: Request) {
  return hermesReporting(request, "schedules:create", (context) => createHermesSchedule(request, context));
}

export function PATCH(request: Request) {
  return hermesReporting(request, "schedules:update", (context) => editHermesSchedule(request, context));
}
