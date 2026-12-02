import { Prisma } from "@prisma/client";
import { z } from "zod";
import { db } from "@/lib/db";
import { formatDateOnly } from "@/lib/format";
import { parseDateOnly } from "@/lib/time-rules";
import { formatShiftRange, isValidTime, shiftEndDate, shiftsOverlap } from "@/lib/schedule-rules";

export const dateRe = /^\d{4}-\d{2}-\d{2}$/;
export const timeRe = /^\d{2}:\d{2}$/;

export const OVERLAP_MESSAGE =
  "This shift overlaps an existing shift (shifts that run past midnight count into the next day). Pick a different time window or edit the other shift first.";

export const scheduleSchema = z.object({
  employeeId: z.string().min(1),
  date: z.string().regex(dateRe),
  jobCode: z.string().trim().min(1, "Enter a job code."),
  startTime: z.string().regex(timeRe),
  endTime: z.string().regex(timeRe),
  notes: z.string().max(2000).optional(),
});

type ShiftRow = { id: string; employeeId: string; date: string; startTime: string; endTime: string };

export function ds(d: Date) {
  return d.toISOString().slice(0, 10);
}

function addDays(dateStr: string, n: number) {
  const d = parseDateOnly(dateStr)!;
  return new Date(d.getTime() + n * 86_400_000);
}

export function checkTimes(date: string, startTime: string, endTime: string): string | null {
  if (!parseDateOnly(date)) return "That date isn't valid.";
  if (!isValidTime(startTime) || !isValidTime(endTime)) return "Enter valid start and end times.";
  if (startTime === endTime) {
    return "Start and end time can't be the same. For an overnight shift, set the end earlier than the start (for example 10:00 PM to 6:00 AM).";
  }
  return null;
}

export async function checkJobCode(code: string, client: Pick<Prisma.TransactionClient, "jobCode"> = db): Promise<string | null> {
  const jc = await client.jobCode.findUnique({ where: { code } });
  if (!jc) return `Job code ${code} doesn't exist. Pick an existing job code.`;
  if (!jc.isActive) return `Job code ${code} is inactive. Pick an active job code.`;
  return null;
}

export async function loadNeighbors(
  client: Pick<Prisma.TransactionClient, "schedule">,
  employeeIds: string[],
  minDate: string,
  maxDate: string,
  excludeId?: string,
): Promise<ShiftRow[]> {
  const rows = await client.schedule.findMany({
    where: {
      employeeId: { in: employeeIds },
      date: { gte: addDays(minDate, -1), lte: addDays(maxDate, 1) },
      ...(excludeId ? { id: { not: excludeId } } : {}),
    },
    select: { id: true, employeeId: true, date: true, startTime: true, endTime: true },
  });
  return rows.map((r) => ({ ...r, date: ds(r.date) }));
}

/** Approved leave overlapping any of the given shifts -> human warnings (non-blocking). */
export async function leaveWarnings(
  shifts: { employeeId: string; date: string; startTime: string; endTime: string }[],
  client: Pick<Prisma.TransactionClient, "leaveRequest"> = db,
): Promise<string[]> {
  if (shifts.length === 0) return [];
  const employeeIds = [...new Set(shifts.map((s) => s.employeeId))];
  const dates = shifts.map((s) => s.date).sort();
  const from = parseDateOnly(dates[0]!)!;
  const to = addDays(dates[dates.length - 1]!, 1);
  const leaves = await client.leaveRequest.findMany({
    where: {
      employeeId: { in: employeeIds },
      status: "APPROVED",
      startDate: { lte: to },
      endDate: { gte: from },
    },
    select: {
      employeeId: true,
      leaveType: true,
      startDate: true,
      endDate: true,
      employee: { select: { name: true } },
    },
  });
  const warnings: string[] = [];
  for (const s of shifts) {
    const end = shiftEndDate(s.date, s.startTime, s.endTime);
    for (const l of leaves) {
      if (l.employeeId !== s.employeeId) continue;
      if (ds(l.startDate) <= end && ds(l.endDate) >= s.date) {
        warnings.push(
          `${l.employee.name} has approved ${String(l.leaveType).toLowerCase().replace(/_/g, " ")} leave (${formatDateOnly(l.startDate)} to ${formatDateOnly(l.endDate)}) overlapping ${formatDateOnly(parseDateOnly(s.date))}.`,
        );
        break;
      }
    }
  }
  if (warnings.length > 6) {
    const extra = warnings.length - 5;
    return [...warnings.slice(0, 5), `...and ${extra} more shifts overlap approved leave.`];
  }
  return warnings;
}



export async function lockScheduleEmployees(tx: Prisma.TransactionClient, employeeIds: string[]) {
  // Sort the actual lock keys so overlapping bulk writes acquire them in the same order.
  // The locking and overlap query are separate statements so a waiter sees committed shifts.
  await tx.$queryRaw`SELECT pg_advisory_xact_lock(1373149516, employee_lock.key)::text
    FROM (
      SELECT DISTINCT hashtext(employee_id) AS key
      FROM unnest(ARRAY[${Prisma.join(employeeIds)}]::text[]) AS employees(employee_id)
      ORDER BY key
    ) AS employee_lock`;
}

export async function insertValidatedSchedule(
  tx: Prisma.TransactionClient,
  data: z.input<typeof scheduleSchema>,
  createdById?: string,
) {
  const jobCode = data.jobCode.toUpperCase();
  const timeErr = checkTimes(data.date, data.startTime, data.endTime);
  if (timeErr) return { ok: false, error: timeErr, status: 400 } as const;
  const jcErr = await checkJobCode(jobCode, tx);
  if (jcErr) return { ok: false, error: jcErr, status: 422 } as const;

  const employee = await tx.employee.findUnique({
    where: { id: data.employeeId },
    select: { id: true, name: true, employmentStatus: true },
  });
  if (!employee) return { ok: false, error: "That employee no longer exists.", status: 404 } as const;
  if (employee.employmentStatus !== "ACTIVE") {
    return { ok: false, error: `${employee.name} isn't an active employee, so they can't be scheduled.`, status: 422 } as const;
  }

  const neighbors = await loadNeighbors(tx, [employee.id], data.date, data.date);
  if (neighbors.some((n) => shiftsOverlap(data, n))) return { ok: false, error: OVERLAP_MESSAGE, status: 409 } as const;

  const created = await tx.schedule.create({
    data: {
      employeeId: employee.id,
      date: parseDateOnly(data.date)!,
      jobCode,
      startTime: data.startTime,
      endTime: data.endTime,
      notes: data.notes?.trim() || null,
      createdById,
    },
  });
  return { ok: true, created, jobCode } as const;
}

export function newShiftNotification(shift: { date: Date; startTime: string; endTime: string; jobCode: string }) {
  return {
    type: "SCHEDULE" as const,
    title: "New shift scheduled",
    message: `${formatDateOnly(shift.date)}, ${formatShiftRange(shift.startTime, shift.endTime)} (${shift.jobCode}).`,
    link: "/dashboard/schedule",
  };
}
