"use server";

import { z } from "zod";
import { db } from "@/lib/db";
import { requireAdmin } from "@/lib/auth";
import { audit } from "@/lib/audit";
import { notifyEmployees } from "@/lib/notify";
import { ok, fail, failFromUnknown, type ActionResult } from "@/lib/action-result";
import { businessDateOnly, formatBusinessTime } from "@/lib/format";
import {
  ADMIN_MAX_SHIFT_MS,
  MAX_SHIFT_MINUTES,
  computeEntryTotals,
  isStaleShift,
  validateEntryTimes,
} from "@/lib/time-rules";
import { revalidateTimePages, withEmployeeLock } from "@/server/time-core";
import { resolveHourlyRate } from "@/lib/time-rate";
import { closedPeriodMessage } from "@/server/payroll-close";
import {
  assertJobCode,
  correctionNotice,
  createManualEntryInTx,
  deleteEntryInTx,
  editEntryInTx,
  findOverlap,
  forceClockOutInTx,
  overlapMessage,
  parseBreaks,
  parseLocal,
  reopenEntryInTx,
  snapshot,
  type ParsedBreak,
} from "@/server/time-admin-core";

const reasonSchema = z
  .string()
  .trim()
  .min(3, "Enter a reason (at least 3 characters). It is recorded in the audit log and shown to the employee.")
  .max(500, "Keep the reason under 500 characters.");

const localTime = z.string().min(1, "Enter a date and time.");
const breakSchema = z.object({
  id: z.string().optional(),
  start: localTime,
  end: localTime.nullable().optional(),
});
const notesSchema = z.string().trim().max(1000, "Keep notes under 1000 characters.").nullable().optional();
const jobCodeSchema = z.string().trim().min(1, "Choose a job code.").max(40);

async function notifyCorrection(employeeId: string, date: Date, headline: string, reason: string) {
  await notifyEmployees([employeeId], correctionNotice(date, headline, reason));
}

// ──────────────────────────────────────────────────────────────────────
// Edit
// ──────────────────────────────────────────────────────────────────────

const editSchema = z.object({
  id: z.string().min(1),
  clockIn: localTime,
  /** Required for closed entries; must be empty for open ones (use force clock-out). */
  clockOut: localTime.nullable().optional(),
  jobCode: jobCodeSchema,
  notes: notesSchema,
  /** Omit for open entries. Replaces the full break list for closed entries. */
  breaks: z.array(breakSchema).max(20).optional(),
  reason: reasonSchema,
});

export async function adminUpdateTimeEntry(
  input: z.infer<typeof editSchema>,
): Promise<ActionResult<{ id: string; reapprovalRequired: boolean; message: string }>> {
  const admin = await requireAdmin();
  try {
    const data = editSchema.parse(input);
    const ci = parseLocal(data.clockIn, "Clock-in");
    if ("error" in ci) return fail(ci.error);
    let clockOut: Date | null = null;
    if (data.clockOut) {
      const co = parseLocal(data.clockOut, "Clock-out");
      if ("error" in co) return fail(co.error);
      clockOut = co.date;
    }
    let parsedBreaks: ParsedBreak[] | undefined;
    if (data.breaks) {
      const pb = parseBreaks(data.breaks);
      if ("error" in pb) return fail(pb.error);
      parsedBreaks = pb.breaks;
    }

    const existing = await db.timeEntry.findUnique({
      where: { id: data.id },
      select: { employeeId: true, jobCode: true, date: true },
    });
    if (!existing) return fail("That time entry no longer exists. Refresh the page.");
    const closedMsg = await closedPeriodMessage(existing.date, businessDateOnly(ci.date));
    if (closedMsg) return fail(closedMsg);
    const jcErr = await assertJobCode(db, data.jobCode, existing.jobCode);
    if (jcErr) return fail(jcErr);

    const result = await withEmployeeLock(existing.employeeId, (tx) =>
      editEntryInTx(tx, data.id, {
        clockIn: ci.date,
        clockOut,
        jobCode: data.jobCode,
        notes: data.notes,
        parsedBreaks,
        reason: data.reason,
        adminId: admin.id,
      }),
    );
    if ("error" in result) return fail(result.error!);

    await audit({
      action: "time.edit",
      resource: `TimeEntry:${result.entry.id}`,
      diff: {
        employeeId: result.entry.employeeId,
        reason: data.reason,
        before: result.before,
        after: result.after,
        reapprovalRequired: result.reapprovalRequired,
        approvalReset: result.reapprovalRequired,
      },
    });
    await notifyCorrection(
      result.entry.employeeId,
      result.updated.date,
      "An admin corrected your time entry",
      data.reason,
    );
    revalidateTimePages();
    return ok({
      id: result.entry.id,
      reapprovalRequired: result.reapprovalRequired,
      message: result.reapprovalRequired
        ? "Time entry updated. Payable time changed, so the entry is pending reapproval."
        : "Time entry updated.",
    });
  } catch (err) {
    return failFromUnknown(err);
  }
}

// ──────────────────────────────────────────────────────────────────────
// Manual entry
// ──────────────────────────────────────────────────────────────────────

const manualSchema = z.object({
  employeeId: z.string().min(1, "Choose an employee."),
  clockIn: localTime,
  clockOut: localTime,
  jobCode: jobCodeSchema,
  notes: notesSchema,
  breaks: z.array(breakSchema).max(20).optional(),
  reason: reasonSchema,
  /** Approve immediately instead of leaving it in the pending queue. */
  approve: z.boolean().optional(),
});

export async function adminCreateManualTimeEntry(
  input: z.infer<typeof manualSchema>,
): Promise<ActionResult<{ id: string }>> {
  const admin = await requireAdmin();
  try {
    const data = manualSchema.parse(input);
    if (data.approve && !admin.employeeId) {
      return fail(
        "Your admin account has no employee profile linked, so it can't approve entries. Save it as pending instead.",
      );
    }
    const ci = parseLocal(data.clockIn, "Clock-in");
    if ("error" in ci) return fail(ci.error);
    const co = parseLocal(data.clockOut, "Clock-out");
    if ("error" in co) return fail(co.error);
    const pb = parseBreaks(data.breaks ?? []);
    if ("error" in pb) return fail(pb.error);

    const employee = await db.employee.findUnique({
      where: { id: data.employeeId },
      select: { id: true, name: true },
    });
    if (!employee) return fail("That employee no longer exists.");
    const closedMsg = await closedPeriodMessage(businessDateOnly(ci.date));
    if (closedMsg) return fail(closedMsg);
    const jcErr = await assertJobCode(db, data.jobCode);
    if (jcErr) return fail(jcErr);

    const timeErr = validateEntryTimes({
      clockIn: ci.date,
      clockOut: co.date,
      breaks: pb.breaks,
      maxShiftMs: ADMIN_MAX_SHIFT_MS,
    });
    if (timeErr) return fail(timeErr);

    const result = await withEmployeeLock(employee.id, (tx) =>
      createManualEntryInTx(tx, employee.id, {
        clockIn: ci.date,
        clockOut: co.date,
        breaks: pb.breaks,
        jobCode: data.jobCode,
        notes: data.notes,
        reason: data.reason,
        adminId: admin.id,
        approverEmployeeId: data.approve ? admin.employeeId : null,
      }),
    );
    if ("error" in result) return fail(result.error!);

    await audit({
      action: "time.manual_create",
      resource: `TimeEntry:${result.created.id}`,
      diff: {
        employeeId: employee.id,
        employeeName: employee.name,
        reason: data.reason,
        approved: !!data.approve,
        after: snapshot(result.created),
      },
    });
    await notifyCorrection(
      employee.id,
      result.created.date,
      "An admin added a time entry for you",
      data.reason,
    );
    revalidateTimePages();
    return ok({ id: result.created.id });
  } catch (err) {
    return failFromUnknown(err);
  }
}

// ──────────────────────────────────────────────────────────────────────
// Missed clock-in
// ──────────────────────────────────────────────────────────────────────

const missedClockInSchema = z.object({
  employeeId: z.string().min(1, "Choose an employee."),
  clockIn: localTime,
  jobCode: jobCodeSchema,
  notes: notesSchema,
  reason: reasonSchema,
});

/**
 * For an employee who forgot to clock in and is still working: opens a shift
 * at the given time. The employee then clocks out as usual (kiosk or web).
 */
export async function adminAddMissedClockIn(
  input: z.infer<typeof missedClockInSchema>,
): Promise<ActionResult<{ id: string }>> {
  const admin = await requireAdmin();
  try {
    const data = missedClockInSchema.parse(input);
    const ci = parseLocal(data.clockIn, "Clock-in");
    if ("error" in ci) return fail(ci.error);
    const now = new Date();
    if (ci.date > now) return fail("The clock-in time can't be in the future.");
    if (isStaleShift(ci.date, now)) {
      return fail(
        `That clock-in is more than ${MAX_SHIFT_MINUTES / 60} hours ago. Add the whole shift with a clock-out time instead.`,
      );
    }
    const employee = await db.employee.findUnique({
      where: { id: data.employeeId },
      select: { id: true, name: true, employmentStatus: true },
    });
    if (!employee) return fail("That employee no longer exists.");
    if (employee.employmentStatus !== "ACTIVE") {
      return fail("This employee isn't active, so they can't clock out. Add the whole shift with a clock-out time instead.");
    }
    const closedMsg = await closedPeriodMessage(businessDateOnly(ci.date));
    if (closedMsg) return fail(closedMsg);
    const jcErr = await assertJobCode(db, data.jobCode);
    if (jcErr) return fail(jcErr);

    const result = await withEmployeeLock(employee.id, async (tx) => {
      const open = await tx.timeEntry.findFirst({
        where: { employeeId: employee.id, status: { in: ["ACTIVE", "ON_BREAK"] } },
        select: { clockIn: true },
      });
      if (open) {
        return { error: `${employee.name} is already clocked in (since ${formatBusinessTime(open.clockIn)}). Edit that entry instead.` };
      }
      const overlap = await findOverlap(tx, employee.id, null, ci.date, now);
      if (overlap) return { error: overlapMessage(overlap) };
      const created = await tx.timeEntry.create({
        data: {
          employeeId: employee.id,
          date: businessDateOnly(ci.date),
          clockIn: ci.date,
          jobCode: data.jobCode,
          rate: await resolveHourlyRate(tx, employee.id, data.jobCode),
          source: "MANUAL",
          status: "ACTIVE",
          approvalStatus: "PENDING",
          timesheetNotes: data.notes?.trim() ? data.notes.trim() : null,
          lastEditedById: admin.id,
          editReason: `Missed clock-in: ${data.reason}`,
        },
        include: { breaks: true },
      });
      return { created };
    });
    if ("error" in result) return fail(result.error!);

    await audit({
      action: "time.missed_clock_in",
      resource: `TimeEntry:${result.created.id}`,
      diff: {
        employeeId: employee.id,
        employeeName: employee.name,
        reason: data.reason,
        after: snapshot(result.created),
      },
    });
    await notifyCorrection(
      employee.id,
      result.created.date,
      `An admin clocked you in at ${formatBusinessTime(result.created.clockIn)}. Remember to clock out`,
      data.reason,
    );
    revalidateTimePages();
    return ok({ id: result.created.id });
  } catch (err) {
    return failFromUnknown(err);
  }
}

// ──────────────────────────────────────────────────────────────────────
// Force clock-out
// ──────────────────────────────────────────────────────────────────────

const forceSchema = z.object({
  id: z.string().min(1),
  clockOut: localTime,
  reason: reasonSchema,
});

export async function adminForceClockOut(
  input: z.infer<typeof forceSchema>,
): Promise<ActionResult<{ id: string }>> {
  const admin = await requireAdmin();
  try {
    const data = forceSchema.parse(input);
    const co = parseLocal(data.clockOut, "Clock-out");
    if ("error" in co) return fail(co.error);

    const found = await db.timeEntry.findUnique({
      where: { id: data.id },
      select: { employeeId: true },
    });
    if (!found) return fail("That time entry no longer exists. Refresh the page.");

    const result = await withEmployeeLock(found.employeeId, (tx) =>
      forceClockOutInTx(tx, data.id, co.date, data.reason, admin.id),
    );
    if ("error" in result) return fail(result.error!);

    await audit({
      action: "time.force_clock_out",
      resource: `TimeEntry:${result.entry.id}`,
      diff: {
        employeeId: result.entry.employeeId,
        reason: data.reason,
        before: result.before,
        after: result.after,
      },
    });
    await notifyCorrection(
      result.entry.employeeId,
      result.entry.date,
      "An admin clocked you out",
      data.reason,
    );
    revalidateTimePages();
    return ok({ id: result.entry.id });
  } catch (err) {
    return failFromUnknown(err);
  }
}

// ──────────────────────────────────────────────────────────────────────
// Delete
// ──────────────────────────────────────────────────────────────────────

const deleteSchema = z.object({ id: z.string().min(1), reason: reasonSchema });

export async function adminDeleteTimeEntry(
  input: z.infer<typeof deleteSchema>,
): Promise<ActionResult> {
  await requireAdmin();
  try {
    const data = deleteSchema.parse(input);
    const found = await db.timeEntry.findUnique({
      where: { id: data.id },
      select: { employeeId: true, date: true },
    });
    if (!found) return fail("That time entry was already deleted. Refresh the page.");
    const closedMsg = await closedPeriodMessage(found.date);
    if (closedMsg) return fail(closedMsg);

    const result = await withEmployeeLock(found.employeeId, (tx) => deleteEntryInTx(tx, data.id));
    if (!result) return fail("That time entry was already deleted. Refresh the page.");

    await audit({
      action: "time.delete",
      resource: `TimeEntry:${result.id}`,
      diff: {
        employeeId: result.employeeId,
        reason: data.reason,
        before: snapshot(result),
        source: result.source,
      },
    });
    await notifyCorrection(
      result.employeeId,
      result.date,
      "An admin removed a time entry",
      data.reason,
    );
    revalidateTimePages();
    return ok();
  } catch (err) {
    return failFromUnknown(err);
  }
}

// ──────────────────────────────────────────────────────────────────────
// Reopen
// ──────────────────────────────────────────────────────────────────────

const reopenSchema = z.object({ id: z.string().min(1), reason: reasonSchema });

/** Turn a closed entry back into an open shift (e.g. clocked out by mistake). */
export async function adminReopenTimeEntry(
  input: z.infer<typeof reopenSchema>,
): Promise<ActionResult<{ id: string }>> {
  const admin = await requireAdmin();
  try {
    const data = reopenSchema.parse(input);
    const found = await db.timeEntry.findUnique({
      where: { id: data.id },
      select: { employeeId: true, date: true },
    });
    if (!found) return fail("That time entry no longer exists. Refresh the page.");
    const closedMsg = await closedPeriodMessage(found.date);
    if (closedMsg) return fail(closedMsg);

    const result = await withEmployeeLock(found.employeeId, (tx) =>
      reopenEntryInTx(tx, data.id, data.reason, admin.id),
    );
    if ("error" in result) return fail(result.error!);

    await audit({
      action: "time.reopen",
      resource: `TimeEntry:${result.entry.id}`,
      diff: {
        employeeId: result.entry.employeeId,
        reason: data.reason,
        before: result.before,
        after: result.after,
      },
    });
    await notifyCorrection(
      result.entry.employeeId,
      result.entry.date,
      "An admin reopened your time entry",
      data.reason,
    );
    revalidateTimePages();
    return ok({ id: result.entry.id });
  } catch (err) {
    return failFromUnknown(err);
  }
}
