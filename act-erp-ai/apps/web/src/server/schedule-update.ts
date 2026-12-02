import type { Prisma } from "@prisma/client";
import { z } from "zod";
import { formatDateOnly } from "@/lib/format";
import { formatShiftRange, shiftsOverlap } from "@/lib/schedule-rules";
import { parseDateOnly } from "@/lib/time-rules";
import { checkJobCode, checkTimes, dateRe, ds, loadNeighbors, OVERLAP_MESSAGE, timeRe } from "@/server/schedule-create";

export const updateScheduleSchema = z.object({
  id: z.string().min(1),
  date: z.string().regex(dateRe).optional(),
  jobCode: z.string().trim().min(1).optional(),
  startTime: z.string().regex(timeRe).optional(),
  endTime: z.string().regex(timeRe).optional(),
  notes: z.string().max(2000).optional().nullable(),
});

export async function updateValidatedSchedule(
  tx: Prisma.TransactionClient,
  data: z.infer<typeof updateScheduleSchema>,
  expectedUpdatedAt?: Date,
) {
  const existing = await tx.schedule.findUnique({
    where: { id: data.id },
    include: { employee: { select: { id: true, name: true, employmentStatus: true } } },
  });
  if (!existing) {
    return { error: "That shift no longer exists. Refresh the page and try again." };
  }
  if (expectedUpdatedAt && existing.updatedAt.getTime() !== expectedUpdatedAt.getTime()) {
    return { error: "That shift changed. Read the current revision before editing." };
  }
  if (existing.employee.employmentStatus !== "ACTIVE") {
    return { error: `${existing.employee.name} isn't an active employee, so their shifts can't be edited. Delete the shift instead.` };
  }

  const next = {
    date: data.date ?? ds(existing.date),
    startTime: data.startTime ?? existing.startTime,
    endTime: data.endTime ?? existing.endTime,
    jobCode: (data.jobCode ?? existing.jobCode).toUpperCase(),
  };
  const timeErr = checkTimes(next.date, next.startTime, next.endTime);
  if (timeErr) return { error: timeErr };
  if (next.jobCode !== existing.jobCode) {
    const jcErr = await checkJobCode(next.jobCode, tx);
    if (jcErr) return { error: jcErr };
  }

  const neighbors = await loadNeighbors(tx, [existing.employeeId], next.date, next.date, existing.id);
  if (neighbors.some((n) => shiftsOverlap(next, n))) return { error: OVERLAP_MESSAGE };

  const updated = await tx.schedule.update({
    where: { id: data.id, updatedAt: expectedUpdatedAt },
    data: {
      date: parseDateOnly(next.date)!,
      startTime: next.startTime,
      endTime: next.endTime,
      jobCode: next.jobCode,
      notes:
        data.notes === undefined ? existing.notes : data.notes?.trim() ? data.notes.trim() : null,
    },
  });
  return { existing, next, updated };
}

type Shift = { date: Date; startTime: string; endTime: string; jobCode: string };

export function shiftChangeNotification(existing: Shift, updated: Shift) {
  if (existing.date.getTime() === updated.date.getTime() && existing.startTime === updated.startTime &&
      existing.endTime === updated.endTime && existing.jobCode === updated.jobCode) return null;
  return {
    type: "SCHEDULE" as const,
    title: "Your shift was changed",
    message: `Was ${formatDateOnly(existing.date)}, ${formatShiftRange(existing.startTime, existing.endTime)}. Now ${formatDateOnly(updated.date)}, ${formatShiftRange(updated.startTime, updated.endTime)} (${updated.jobCode}).`,
    link: "/dashboard/schedule",
  };
}
