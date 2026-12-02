/**
 * Mass-hours rules shared by the admin UI action and the Hermes API.
 * Not a "use server" module: callers must already be authenticated.
 */
import { applyDailyLunch } from "@/server/lunch";
import { businessDateOnly } from "@/lib/format";
import { businessLocalToDate, computeEntryTotals, validateEntryTimes } from "@/lib/time-rules";
import { resolveHourlyRate } from "@/lib/time-rate";
import type { Tx } from "@/server/time-core";

export type MassHoursRequest = {
  employeeIds: string[];
  date: string;
  clockInTime: string;
  clockOutTime: string;
  jobCode: string;
  breakMin: number;
  reason: string;
  approve?: boolean;
};

function localStamp(date: string, hm: string): Date {
  const parsed = businessLocalToDate(`${date}T${hm}`);
  if (!parsed) throw new Error(`Invalid local time ${date} ${hm}`);
  return parsed;
}

/** One break centred in the shift; null when no break is requested. */
function middleBreak(clockIn: Date, clockOut: Date, breakMin: number) {
  if (breakMin <= 0) return null;
  const mid = (clockIn.getTime() + clockOut.getTime()) / 2;
  return {
    startTime: new Date(mid - (breakMin * 60_000) / 2),
    endTime: new Date(mid + (breakMin * 60_000) / 2),
  };
}

export function planMassHours(data: Pick<MassHoursRequest, "date" | "clockInTime" | "clockOutTime" | "breakMin">) {
  const clockIn = localStamp(data.date, data.clockInTime);
  const clockOut = localStamp(data.date, data.clockOutTime);
  const brk = middleBreak(clockIn, clockOut, data.breakMin);
  const breaks = brk ? [{ id: undefined, ...brk }] : [];
  const timeErr = validateEntryTimes({ clockIn, clockOut, breaks });
  const totals = timeErr ? null : computeEntryTotals({ clockIn, clockOut, breaks });
  return { clockIn, clockOut, brk, timeErr, totals };
}

type Plan = ReturnType<typeof planMassHours>;

/** Create one person's entry; skipped when it overlaps an existing entry. Run inside the employee lock. */
export async function createMassHoursEntryInTx(
  tx: Tx,
  employeeId: string,
  req: Pick<MassHoursRequest, "jobCode" | "reason" | "approve">,
  p: Plan,
  adminUserId: string,
  approverEmployeeId: string | null,
) {
  const { clockIn, clockOut, brk, totals } = p;
  const overlap = await tx.timeEntry.findFirst({
    where: {
      employeeId,
      clockIn: { lt: clockOut },
      OR: [{ clockOut: null }, { clockOut: { gt: clockIn } }],
    },
    select: { id: true },
  });
  if (overlap) return { skipped: true as const };

  const rate = await resolveHourlyRate(tx, employeeId, req.jobCode);
  const entry = await tx.timeEntry.create({
    data: {
      employeeId,
      date: businessDateOnly(clockIn),
      clockIn,
      clockOut,
      jobCode: req.jobCode,
      rate,
      source: "MANUAL",
      status: req.approve ? "APPROVED" : "COMPLETED",
      approvalStatus: req.approve ? "APPROVED" : "PENDING",
      approvedById: req.approve ? approverEmployeeId : null,
      approvalDate: req.approve ? new Date() : null,
      approvalNotes: req.approve ? "Approved via mass hours." : null,
      totalBreakMin: totals!.totalBreakMin,
      totalWorkMin: totals!.totalWorkMin,
      lastEditedById: adminUserId,
      editReason: `Mass hours: ${req.reason}`,
      ...(brk
        ? {
            breaks: {
              create: {
                startTime: brk.startTime,
                endTime: brk.endTime,
                durationMin: totals!.totalBreakMin,
                type: "BREAK" as const,
              },
            },
          }
        : {}),
    },
    select: { id: true },
  });
  await applyDailyLunch(tx, "employee", employeeId, businessDateOnly(clockIn));
  return { skipped: false as const, id: entry.id };
}
