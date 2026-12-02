import type { Prisma } from "@prisma/client";
import { formatDateOnly } from "@/lib/format";
import { formatShiftRange } from "@/lib/schedule-rules";
import { lockScheduleEmployees } from "@/server/schedule-create";

export async function deleteScheduleInTransaction(tx: Prisma.TransactionClient, id: string, expectedUpdatedAt?: Date) {
  const subject = await tx.schedule.findUnique({ where: { id }, select: { employeeId: true } });
  if (!subject) return null;
  await lockScheduleEmployees(tx, [subject.employeeId]);
  const current = await tx.schedule.findUnique({ where: { id } });
  if (!current || (expectedUpdatedAt && current.updatedAt.getTime() !== expectedUpdatedAt.getTime())) return null;
  const result = await tx.schedule.deleteMany({ where: { id, updatedAt: expectedUpdatedAt } });
  return result.count === 1 ? current : null;
}

export function shiftCancelledNotification(shift: { date: Date; startTime: string; endTime: string; jobCode: string }) {
  return {
    type: "SCHEDULE" as const,
    title: "A shift was cancelled",
    message: `${formatDateOnly(shift.date)}, ${formatShiftRange(shift.startTime, shift.endTime)} (${shift.jobCode}) was removed from your schedule.`,
    link: "/dashboard/schedule",
  };
}
