import type { Prisma } from "@prisma/client";
import type { LEAVE_TYPES } from "@/lib/leave-balance";
import type { LeaveFailure } from "@/server/leave-submit";

export type LeaveAdjustment = {
  employeeId: string;
  leaveType: (typeof LEAVE_TYPES)[number];
  year: number;
  days: number;
  reason: string;
};

/** Rounds to 0.1 day and validates; returns the rounded days or a failure. */
export function validateLeaveAdjustmentDays(days: number): LeaveFailure | { days: number } {
  const rounded = Math.round(days * 10) / 10;
  if (rounded === 0)
    return {
      error: "Enter a non-zero number of days (use a minus sign to deduct).",
      errorCode: "errors.leave.enterANonzeroNumberOfDays_e5af1",
    };
  if (Math.abs(rounded) > 365)
    return { error: "That adjustment is too large.", errorCode: "errors.leave.thatAdjustmentIsTooLarge_5e3aa" };
  return { days: rounded };
}

/** `data.days` must already be validated. `createdById` is the admin's user ID. */
export async function createLeaveAdjustment(
  client: Prisma.TransactionClient,
  data: LeaveAdjustment,
  createdById: string,
): Promise<LeaveFailure | { id: string }> {
  const employee = await client.employee.findUnique({
    where: { id: data.employeeId },
    select: { id: true, name: true },
  });
  if (!employee)
    return {
      error: "That employee no longer exists. Refresh the page.",
      errorCode: "errors.leave.thatEmployeeNoLongerExistsRefresh_a4033",
    };
  const row = await client.leaveAdjustment.create({
    data: {
      employeeId: data.employeeId,
      year: data.year,
      leaveType: data.leaveType,
      days: data.days,
      reason: data.reason,
      createdById,
    },
  });
  return { id: row.id };
}

export function leaveAdjustedNotification(data: LeaveAdjustment) {
  const { days } = data;
  return {
    translationKey: "notificationTemplates.leaveAdjusted",
    translationParams: {
      leaveType: data.leaveType,
      year: data.year,
      days,
      note: data.reason,
    },
    type: "LEAVE" as const,
    title: "Leave balance adjusted",
    message: `Your ${data.leaveType.toLowerCase()} leave balance for ${data.year} was adjusted by ${days > 0 ? "+" : ""}${days} day(s). Reason: ${data.reason}`,
    link: "/dashboard/leave",
  };
}
