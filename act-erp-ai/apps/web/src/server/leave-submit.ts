import type { Prisma } from "@prisma/client";
import { businessDateOnly, formatDateOnly } from "@/lib/format";
import {
  LEAVE_TYPES,
  balanceShortfall,
  findOverlap,
  fmtDays,
  leaveDaysForRange,
  parseDateOnly,
} from "@/lib/leave-balance";
import { loadBalanceInput } from "@/lib/leave-balance-db";

const DAY_MS = 86_400_000;

export type LeaveFailure = {
  error: string;
  errorCode?: string;
  errorParams?: Record<string, string | number>;
};

export type LeaveSubmission = {
  leaveType: (typeof LEAVE_TYPES)[number];
  startDate: string; // YYYY-MM-DD
  endDate: string;
  startHalfDay?: boolean;
  endHalfDay?: boolean;
  description?: string;
};

export type ValidatedLeave = {
  start: Date;
  end: Date;
  range: { startDate: Date; endDate: Date; startHalfDay: boolean; endHalfDay: boolean };
  totalDays: number;
  noticeDays: number;
};

export function yearsSpanned(start: Date, end: Date): number[] {
  const out: number[] = [];
  for (let y = start.getUTCFullYear(); y <= end.getUTCFullYear(); y++) out.push(y);
  return out;
}

/** Date and day-count rules for a new request. `adminOverride` allows a start date in the past. */
export function validateLeaveSubmission(data: LeaveSubmission, adminOverride: boolean): LeaveFailure | ValidatedLeave {
  const start = parseDateOnly(data.startDate);
  const end = parseDateOnly(data.endDate);
  if (!start || !end)
    return {
      error: "Enter valid start and end dates.",
      errorCode: "errors.leave.enterValidStartAndEndDates_0926c",
    };
  if (end < start) {
    return {
      error: "The end date must be on or after the start date. Adjust the dates and try again.",
      errorCode: "errors.leave.theEndDateMustBeOn_02af6",
    };
  }
  if ((end.getTime() - start.getTime()) / DAY_MS > 366) {
    return {
      error: "Leave requests cannot span more than one year. Split it into separate requests.",
      errorCode: "errors.leave.leaveRequestsCannotSpanMoreThan_e148a",
    };
  }
  const today = businessDateOnly();
  if (start < today && !adminOverride) {
    return {
      error: "Start date cannot be in the past. Pick today or a later date.",
      errorCode: "errors.leave.startDateCannotBeInThe_75736",
    };
  }

  const range = {
    startDate: start,
    endDate: end,
    startHalfDay: !!data.startHalfDay,
    endHalfDay: !!data.endHalfDay,
  };
  const totalDays = leaveDaysForRange(range);
  if (totalDays <= 0) {
    return {
      error: "That range has no working days (weekends are not counted). Pick at least one weekday.",
      errorCode: "errors.leave.thatRangeHasNoWorkingDays_020d6",
    };
  }
  const noticeDays = Math.max(0, Math.round((start.getTime() - today.getTime()) / DAY_MS));
  return { start, end, range, totalDays, noticeDays };
}

/** Employee, overlap and balance checks, then the PENDING request. Run inside a Serializable transaction. */
export async function createLeaveRequestInTransaction(
  tx: Prisma.TransactionClient,
  employeeId: string,
  data: LeaveSubmission,
  validated: ValidatedLeave,
): Promise<LeaveFailure | { id: string; name: string }> {
  const { start, end, range, totalDays, noticeDays } = validated;
  const employee = await tx.employee.findUnique({
    where: { id: employeeId },
    select: { id: true, name: true, employmentStatus: true },
  });
  if (!employee) {
    return {
      error:
        "Your employee profile could not be found. Ask an admin to check your account, then try again.",
      errorCode: "businessErrors.leave.employeeMissing",
    };
  }
  if (employee.employmentStatus !== "ACTIVE" && employee.employmentStatus !== "ON_LEAVE") {
    return {
      error: "Leave can only be requested for active employees.",
      errorCode: "businessErrors.leave.employeeInactive",
    };
  }

  const existing = await tx.leaveRequest.findMany({
    where: {
      employeeId,
      status: { in: ["PENDING", "APPROVED"] },
      startDate: { lte: end },
      endDate: { gte: start },
    },
  });
  const clash = findOverlap(range, existing);
  if (clash) {
    return {
      error: `This overlaps your ${clash.status.toLowerCase()} ${clash.leaveType.toLowerCase()} leave (${formatDateOnly(clash.startDate)} to ${formatDateOnly(clash.endDate)}). Cancel that request first or choose different dates.`,
      errorCode: "businessErrors.leave.overlap",
      errorParams: {
        status: clash.status,
        type: clash.leaveType,
        startDate: clash.startDate.toISOString().slice(0, 10),
        endDate: clash.endDate.toISOString().slice(0, 10),
      },
    };
  }

  const balInput = await loadBalanceInput(employeeId, yearsSpanned(start, end), tx);
  if (balInput) {
    const short = balanceShortfall(balInput, data.leaveType, range);
    if (short) return { error: short, errorCode: "businessErrors.leave.balanceShortfall" };
  }

  const created = await tx.leaveRequest.create({
    data: {
      employeeId,
      leaveType: data.leaveType,
      startDate: start,
      endDate: end,
      startHalfDay: range.startHalfDay,
      endHalfDay: range.endHalfDay,
      totalDays,
      noticeDays,
      description: data.description?.trim() || null,
    },
  });
  return { id: created.id, name: employee.name };
}

export function leaveSubmittedNotification(name: string, data: LeaveSubmission, validated: ValidatedLeave) {
  return {
    type: "LEAVE" as const,
    title: "New leave request",
    message: `${name} requested ${fmtDays(validated.totalDays)} of ${data.leaveType.toLowerCase()} leave (${formatDateOnly(validated.start)} to ${formatDateOnly(validated.end)}).`,
    link: "/admin/leave",
  };
}
