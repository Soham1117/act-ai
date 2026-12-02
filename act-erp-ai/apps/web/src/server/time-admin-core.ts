/**
 * Admin time-correction rules shared by the admin UI actions (`actions/time-admin.ts`)
 * and the Hermes API. Deliberately NOT a "use server" module: these helpers take a
 * transaction and no session, so only call them from code that has already authenticated.
 */
import type { TimeBreak, TimeEntry } from "@prisma/client";
import { applyDailyLunch } from "@/server/lunch";
import { businessDateOnly, formatBusinessTime, formatDateOnly } from "@/lib/format";
import {
  ADMIN_MAX_SHIFT_MS,
  BUSINESS_TZ,
  breakMinutes,
  businessLocalToDate,
  computeEntryTotals,
  isStaleShift,
  validateEntryTimes,
  MAX_SHIFT_MINUTES,
} from "@/lib/time-rules";
import { resolveHourlyRate } from "@/lib/time-rate";
import { closeOpenEntry, type Tx } from "@/server/time-core";

export type EntryWithBreaks = TimeEntry & { breaks: TimeBreak[] };
export type ParsedBreak = { id?: string; startTime: Date; endTime: Date | null };
export type CoreError = { error: string };

const OPEN: readonly string[] = ["ACTIVE", "ON_BREAK"];
export const isOpen = (e: { status: string }) => OPEN.includes(e.status);

export function snapshot(e: EntryWithBreaks) {
  return {
    clockIn: e.clockIn.toISOString(),
    clockOut: e.clockOut?.toISOString() ?? null,
    jobCode: e.jobCode,
    notes: e.timesheetNotes,
    status: e.status,
    approvalStatus: e.approvalStatus,
    totalBreakMin: e.totalBreakMin,
    totalWorkMin: e.totalWorkMin,
    autoClosed: e.autoClosed,
    breaks: e.breaks
      .slice()
      .sort((a, b) => a.startTime.getTime() - b.startTime.getTime())
      .map((b) => ({
        start: b.startTime.toISOString(),
        end: b.endTime?.toISOString() ?? null,
        durationMin: b.durationMin,
      })),
  };
}

function payableTimeChanged(
  entry: EntryWithBreaks,
  next: {
    clockIn: Date;
    clockOut: Date | null;
    jobCode: string;
    breaks: { startTime: Date; endTime: Date | null }[];
  },
): boolean {
  if (entry.clockIn.getTime() !== next.clockIn.getTime()) return true;
  if ((entry.clockOut?.getTime() ?? null) !== (next.clockOut?.getTime() ?? null)) return true;
  if (entry.jobCode !== next.jobCode) return true;

  const breakKey = (b: { startTime: Date; endTime: Date | null }) =>
    `${b.startTime.getTime()}:${b.endTime?.getTime() ?? "open"}`;
  const beforeBreaks = entry.breaks.map(breakKey).sort();
  const afterBreaks = next.breaks.map(breakKey).sort();
  return (
    beforeBreaks.length !== afterBreaks.length ||
    beforeBreaks.some((value, index) => value !== afterBreaks[index])
  );
}

export async function findOverlap(
  tx: Tx,
  employeeId: string,
  excludeId: string | null,
  start: Date,
  end: Date | null,
) {
  return tx.timeEntry.findFirst({
    where: {
      employeeId,
      ...(excludeId ? { id: { not: excludeId } } : {}),
      status: { not: "REJECTED" },
      ...(end ? { clockIn: { lt: end } } : {}),
      OR: [{ clockOut: null }, { clockOut: { gt: start } }],
    },
    select: { clockIn: true, clockOut: true },
  });
}

export function overlapMessage(o: { clockIn: Date; clockOut: Date | null }) {
  return `That time overlaps another entry (${formatDateOnly(businessDateOnly(o.clockIn))} ${formatBusinessTime(o.clockIn)} to ${o.clockOut ? formatBusinessTime(o.clockOut) : "still open"}). Adjust the times or fix the other entry first.`;
}

export async function assertJobCode(
  client: Pick<Tx, "jobCode">,
  code: string,
  unchanged?: string,
): Promise<string | null> {
  if (unchanged && code === unchanged) return null;
  const jc = await client.jobCode.findUnique({ where: { code } });
  if (!jc) return `Job code ${code} doesn't exist.`;
  if (!jc.isActive) return `Job code ${code} is inactive. Choose an active job code.`;
  return null;
}

export function parseLocal(value: string, label: string): { date: Date } | { error: string } {
  // During the repeated fall-back hour, admin-entered times consistently mean
  // the later (standard-time) occurrence. This explicit policy prevents host-
  // dependent normalization while preserving the existing datetime-local UI.
  const d = businessLocalToDate(value, BUSINESS_TZ, "later");
  if (!d) {
    return {
      error: `${label} isn't a valid America/Chicago date and time. During spring-forward, 2:00–2:59 AM does not exist; choose the actual time before or after the clock change.`,
    };
  }
  return { date: d };
}

export function parseBreaks(
  input: { id?: string; start: string; end?: string | null }[],
): { breaks: ParsedBreak[] } | { error: string } {
  const out: ParsedBreak[] = [];
  for (const b of input) {
    const s = parseLocal(b.start, "Break start");
    if ("error" in s) return s;
    let endTime: Date | null = null;
    if (b.end) {
      const e = parseLocal(b.end, "Break end");
      if ("error" in e) return e;
      endTime = e.date;
    } else {
      return { error: "Every break needs an end time. Remove the break or enter when it ended." };
    }
    out.push({ id: b.id, startTime: s.date, endTime });
  }
  return { breaks: out };
}

/** Title, message and link of the in-app notice sent to the employee after an admin correction. */
export function correctionNotice(date: Date, headline: string, reason: string) {
  return {
    type: "TIME" as const,
    title: headline,
    message: `${headline} for ${formatDateOnly(date)}. Reason: ${reason}`,
    link: "/dashboard/time-tracking",
  };
}

// ── Edit ────────────────────────────────────────────────────────────────

export type EditPlan = {
  clockIn: Date;
  clockOut: Date | null;
  jobCode: string;
  notes?: string | null;
  /** Omit for open entries. Replaces the full break list for closed entries. */
  parsedBreaks?: ParsedBreak[];
  reason: string;
  adminId: string;
};

export async function editEntryInTx(tx: Tx, id: string, p: EditPlan) {
  const entry = await tx.timeEntry.findUnique({ where: { id }, include: { breaks: true } });
  if (!entry) return { error: "That time entry no longer exists. Refresh the page." } as CoreError;
  const open = isOpen(entry);
  const { clockIn, clockOut, parsedBreaks } = p;

  if (open && clockOut) {
    return { error: "This shift is still open. Use Force clock-out to close it." };
  }
  if (open && parsedBreaks) {
    return { error: "Close the shift (force clock-out) before editing its breaks." };
  }
  if (!open && !clockOut) {
    return { error: "Enter a clock-out time, or reopen the entry instead." };
  }

  const nextBreaks: ParsedBreak[] = open
    ? entry.breaks.map((b) => ({ id: b.id, startTime: b.startTime, endTime: b.endTime }))
    : (parsedBreaks ??
      entry.breaks.map((b) => ({ id: b.id, startTime: b.startTime, endTime: b.endTime })));

  const timeErr = validateEntryTimes({
    clockIn,
    clockOut,
    breaks: nextBreaks,
    maxShiftMs: ADMIN_MAX_SHIFT_MS,
  });
  if (timeErr) return { error: timeErr };

  const overlap = await findOverlap(tx, entry.employeeId, entry.id, clockIn, clockOut);
  if (overlap) return { error: overlapMessage(overlap) };

  const before = snapshot(entry);

  if (!open) {
    const keepIds = new Set(nextBreaks.map((b) => b.id).filter(Boolean) as string[]);
    const toDelete = entry.breaks.filter((b) => !keepIds.has(b.id)).map((b) => b.id);
    if (toDelete.length) await tx.timeBreak.deleteMany({ where: { id: { in: toDelete } } });
    for (const b of nextBreaks) {
      const dur = breakMinutes(b, clockIn, clockOut!);
      if (b.id && entry.breaks.some((x) => x.id === b.id)) {
        await tx.timeBreak.update({
          where: { id: b.id },
          data: { startTime: b.startTime, endTime: b.endTime, durationMin: dur },
        });
      } else {
        await tx.timeBreak.create({
          data: {
            timeEntryId: entry.id,
            startTime: b.startTime,
            endTime: b.endTime,
            durationMin: dur,
            type: "BREAK",
          },
        });
      }
    }
  }

  const totals = clockOut
    ? computeEntryTotals({ clockIn, clockOut, breaks: nextBreaks, maxShiftMs: ADMIN_MAX_SHIFT_MS })
    : null;
  // Keep the rate stamped when the entry was worked; only re-resolve when the
  // job code changes or no rate was ever stamped. A note or time fix must not
  // rewrite pay after the employee's rate has changed.
  const rate =
    p.jobCode !== entry.jobCode || entry.rate == null
      ? await resolveHourlyRate(tx, entry.employeeId, p.jobCode)
      : entry.rate;
  const reapprovalRequired =
    entry.approvalStatus === "APPROVED" &&
    payableTimeChanged(entry, { clockIn, clockOut, jobCode: p.jobCode, breaks: nextBreaks });

  const updated = await tx.timeEntry.update({
    where: { id: entry.id },
    data: {
      clockIn,
      clockOut,
      date: businessDateOnly(clockIn),
      jobCode: p.jobCode,
      rate,
      timesheetNotes: p.notes?.trim() ? p.notes.trim() : null,
      ...(totals ? { totalBreakMin: totals.totalBreakMin, totalWorkMin: totals.totalWorkMin } : {}),
      autoClosed: false,
      lastEditedById: p.adminId,
      editReason: p.reason,
      ...(reapprovalRequired
        ? {
            status: "COMPLETED" as const,
            approvalStatus: "PENDING" as const,
            approvedById: null,
            approvalDate: null,
            approvalNotes: null,
          }
        : {}),
    },
    include: { breaks: true },
  });
  await applyDailyLunch(tx, "employee", entry.employeeId, entry.date, updated.date);
  const fresh = await tx.timeEntry.findUniqueOrThrow({ where: { id: entry.id }, include: { breaks: true } });
  return { entry, updated: fresh, before, after: snapshot(fresh), reapprovalRequired };
}

// ── Manual entry ────────────────────────────────────────────────────────

export type ManualPlan = {
  clockIn: Date;
  clockOut: Date;
  breaks: ParsedBreak[];
  jobCode: string;
  notes?: string | null;
  reason: string;
  adminId: string;
  /** Employee id of the approver when the entry is approved on entry; null leaves it pending. */
  approverEmployeeId: string | null;
};

export async function createManualEntryInTx(tx: Tx, employeeId: string, p: ManualPlan) {
  const { clockIn, clockOut } = p;
  const overlap = await findOverlap(tx, employeeId, null, clockIn, clockOut);
  if (overlap) return { error: overlapMessage(overlap) } as CoreError;
  const totals = computeEntryTotals({ clockIn, clockOut, breaks: p.breaks, maxShiftMs: ADMIN_MAX_SHIFT_MS });
  const approve = p.approverEmployeeId !== null;
  const now = new Date();
  const rate = await resolveHourlyRate(tx, employeeId, p.jobCode);
  const created = await tx.timeEntry.create({
    data: {
      employeeId,
      date: businessDateOnly(clockIn),
      clockIn,
      clockOut,
      jobCode: p.jobCode,
      rate,
      source: "MANUAL",
      status: approve ? "APPROVED" : "COMPLETED",
      approvalStatus: approve ? "APPROVED" : "PENDING",
      approvedById: p.approverEmployeeId,
      approvalDate: approve ? now : null,
      approvalNotes: approve ? "Approved when entered by admin." : null,
      totalBreakMin: totals.totalBreakMin,
      totalWorkMin: totals.totalWorkMin,
      timesheetNotes: p.notes?.trim() ? p.notes.trim() : null,
      lastEditedById: p.adminId,
      editReason: `Manual entry: ${p.reason}`,
      breaks: {
        create: p.breaks.map((b) => ({
          startTime: b.startTime,
          endTime: b.endTime,
          durationMin: breakMinutes(b, clockIn, clockOut),
          type: "BREAK" as const,
        })),
      },
    },
    include: { breaks: true },
  });
  await applyDailyLunch(tx, "employee", employeeId, created.date);
  return { created: await tx.timeEntry.findUniqueOrThrow({ where: { id: created.id }, include: { breaks: true } }) };
}

// ── Force clock-out ─────────────────────────────────────────────────────

export async function forceClockOutInTx(tx: Tx, id: string, co: Date, reason: string, adminId: string) {
  const entry = await tx.timeEntry.findUnique({ where: { id }, include: { breaks: true } });
  if (!entry) return { error: "That time entry no longer exists. Refresh the page." } as CoreError;
  if (!isOpen(entry)) {
    return { error: "That shift was already closed. Refresh the page." };
  }
  const timeErr = validateEntryTimes({
    clockIn: entry.clockIn,
    clockOut: co,
    breaks: entry.breaks.map((b) => ({ startTime: b.startTime, endTime: b.endTime })),
    maxShiftMs: ADMIN_MAX_SHIFT_MS,
  });
  if (timeErr) return { error: timeErr };
  const overlap = await findOverlap(tx, entry.employeeId, entry.id, entry.clockIn, co);
  if (overlap) return { error: overlapMessage(overlap) };

  const before = snapshot(entry);
  const closed = await closeOpenEntry(
    tx,
    entry,
    co,
    { autoClosed: false, lastEditedById: adminId, editReason: `Forced clock-out: ${reason}` },
    ADMIN_MAX_SHIFT_MS,
  );
  const after = await tx.timeEntry.findUniqueOrThrow({ where: { id: entry.id }, include: { breaks: true } });
  return { entry, closed: closed.entry, before, after: snapshot(after) };
}

// ── Delete ──────────────────────────────────────────────────────────────

export async function deleteEntryInTx(tx: Tx, id: string) {
  const entry = await tx.timeEntry.findUnique({ where: { id }, include: { breaks: true } });
  if (!entry) return null;
  await tx.timeEntry.delete({ where: { id: entry.id } });
  await applyDailyLunch(tx, "employee", entry.employeeId, entry.date);
  return entry;
}

// ── Reopen ──────────────────────────────────────────────────────────────

export async function reopenEntryInTx(tx: Tx, id: string, reason: string, adminId: string) {
  const entry = await tx.timeEntry.findUnique({ where: { id }, include: { breaks: true } });
  if (!entry) return { error: "That time entry no longer exists. Refresh the page." } as CoreError;
  if (isOpen(entry) || !entry.clockOut) {
    return { error: "That shift is already open." };
  }
  if (isStaleShift(entry.clockIn)) {
    return {
      error: `This entry started more than ${MAX_SHIFT_MINUTES / 60} hours ago, so it can't be reopened. Edit its clock-out time instead.`,
    };
  }
  const other = await tx.timeEntry.findFirst({
    where: { employeeId: entry.employeeId, status: { in: ["ACTIVE", "ON_BREAK"] } },
    select: { id: true },
  });
  if (other) {
    return { error: "This employee is currently clocked in on another entry. Close that one first." };
  }
  const before = snapshot(entry);
  const updated = await tx.timeEntry.update({
    where: { id: entry.id },
    data: {
      clockOut: null,
      status: "ACTIVE",
      approvalStatus: "PENDING",
      approvedById: null,
      approvalDate: null,
      approvalNotes: null,
      autoClosed: false,
      totalWorkMin: 0,
      totalBreakMin: entry.totalBreakMin - entry.lunchMin,
      lunchMin: 0,
      lastEditedById: adminId,
      editReason: `Reopened: ${reason}`,
    },
    include: { breaks: true },
  });
  await applyDailyLunch(tx, "employee", entry.employeeId, entry.date);
  return { entry, updated, before, after: snapshot(updated) };
}
