import type { z } from "zod";
import { businessDateOnly } from "@/lib/format";
import { ADMIN_MAX_SHIFT_MS, validateEntryTimes } from "@/lib/time-rules";
import {
  TimeConflict, assertPeriodsOpen, hermesApprovedTimeWrite, loadApprovedEntry, notifyInTx,
} from "@/server/hermes-time-core";
import {
  timeCreateInput, timeDeleteInput, timeEditInput, timeForceInput, timeReopenInput, withApproval,
} from "@/server/hermes-time-inputs";
import {
  assertJobCode, correctionNotice, createManualEntryInTx, deleteEntryInTx, editEntryInTx,
  forceClockOutInTx, parseBreaks, parseLocal, reopenEntryInTx, snapshot, type ParsedBreak,
} from "@/server/time-admin-core";

/** Unwrap a core `{ error }` result, or a parse failure, into a 409. */
function orConflict<T extends object>(value: T | { error: string }): T {
  if ("error" in value) throw new TimeConflict(value.error);
  return value;
}

function local(value: string, label: string) {
  return orConflict(parseLocal(value, label)).date;
}

function localBreaks(input: { id?: string; start: string; end: string }[] | undefined): ParsedBreak[] | undefined {
  return input ? orConflict(parseBreaks(input)).breaks : undefined;
}

export function editTimeEntry(request: Request) {
  return hermesApprovedTimeWrite<z.infer<typeof timeEditInput>>(request, {
    scope: "time-corrections:edit", intent: "edit", resourceType: "TimeEntry",
    schema: withApproval(timeEditInput), targetId: (i) => i.timeEntryId,
    async execute(tx, { input, approval, approver }) {
      const entry = await loadApprovedEntry(tx, input.timeEntryId, approval);
      const clockIn = local(input.clockIn, "Clock-in");
      const clockOut = input.clockOut ? local(input.clockOut, "Clock-out") : null;
      const parsedBreaks = localBreaks(input.breaks);
      await assertPeriodsOpen(tx, businessDateOnly(clockIn));
      const jobCodeError = await assertJobCode(tx, input.jobCode, entry.jobCode);
      if (jobCodeError) throw new TimeConflict(jobCodeError);
      const result = orConflict(await editEntryInTx(tx, entry.id, {
        clockIn, clockOut, jobCode: input.jobCode, notes: input.notes, parsedBreaks,
        reason: input.reason, adminId: approver.userId,
      }));
      await notifyInTx(tx, entry.employeeId, correctionNotice(result.updated.date, "An admin corrected your time entry", input.reason));
      return {
        resource: `TimeEntry:${entry.id}`,
        response: { timeEntryId: entry.id, reapprovalRequired: result.reapprovalRequired },
        diff: {
          employeeId: entry.employeeId, reason: input.reason, before: result.before, after: result.after,
          reapprovalRequired: result.reapprovalRequired,
        },
      };
    },
  });
}

export function createTimeEntry(request: Request) {
  return hermesApprovedTimeWrite<z.infer<typeof timeCreateInput>>(request, {
    scope: "time-corrections:create", intent: "create", resourceType: "Employee",
    schema: withApproval(timeCreateInput), targetId: (i) => i.employeeId,
    async execute(tx, { input, approver }) {
      const employee = await tx.employee.findUnique({ where: { id: input.employeeId }, select: { id: true } });
      if (!employee) throw new TimeConflict("That employee no longer exists.");
      await tx.$executeRaw`SELECT pg_advisory_xact_lock(hashtext(${employee.id}))`;
      const clockIn = local(input.clockIn, "Clock-in");
      const clockOut = local(input.clockOut, "Clock-out");
      const breaks = localBreaks(input.breaks) ?? [];
      await assertPeriodsOpen(tx, businessDateOnly(clockIn));
      const jobCodeError = await assertJobCode(tx, input.jobCode);
      if (jobCodeError) throw new TimeConflict(jobCodeError);
      const timeError = validateEntryTimes({ clockIn, clockOut, breaks, maxShiftMs: ADMIN_MAX_SHIFT_MS });
      if (timeError) throw new TimeConflict(timeError);
      // Entries stay pending; approving them is a separate approval-gated decision.
      const { created } = orConflict(await createManualEntryInTx(tx, employee.id, {
        clockIn, clockOut, breaks, jobCode: input.jobCode, notes: input.notes, reason: input.reason,
        adminId: approver.userId, approverEmployeeId: null,
      }));
      await notifyInTx(tx, employee.id, correctionNotice(created.date, "An admin added a time entry for you", input.reason));
      return {
        resource: `TimeEntry:${created.id}`,
        response: { timeEntryId: created.id },
        diff: { employeeId: employee.id, reason: input.reason, after: snapshot(created) },
      };
    },
  });
}

export function deleteTimeEntry(request: Request) {
  return hermesApprovedTimeWrite<z.infer<typeof timeDeleteInput>>(request, {
    scope: "time-corrections:delete", intent: "delete", resourceType: "TimeEntry",
    schema: withApproval(timeDeleteInput), targetId: (i) => i.timeEntryId,
    async execute(tx, { input, approval }) {
      const entry = await loadApprovedEntry(tx, input.timeEntryId, approval);
      const removed = await deleteEntryInTx(tx, entry.id);
      if (!removed) throw new TimeConflict("That time entry was already deleted.");
      await notifyInTx(tx, removed.employeeId, correctionNotice(removed.date, "An admin removed a time entry", input.reason));
      return {
        resource: `TimeEntry:${removed.id}`,
        response: { timeEntryId: removed.id, deleted: true },
        diff: { employeeId: removed.employeeId, reason: input.reason, before: snapshot(removed), source: removed.source },
      };
    },
  });
}

export function reopenTimeEntry(request: Request) {
  return hermesApprovedTimeWrite<z.infer<typeof timeReopenInput>>(request, {
    scope: "time-corrections:reopen", intent: "reopen", resourceType: "TimeEntry",
    schema: withApproval(timeReopenInput), targetId: (i) => i.timeEntryId,
    async execute(tx, { input, approval, approver }) {
      const entry = await loadApprovedEntry(tx, input.timeEntryId, approval);
      const result = orConflict(await reopenEntryInTx(tx, entry.id, input.reason, approver.userId));
      await notifyInTx(tx, entry.employeeId, correctionNotice(result.entry.date, "An admin reopened your time entry", input.reason));
      return {
        resource: `TimeEntry:${entry.id}`,
        response: { timeEntryId: entry.id },
        diff: { employeeId: entry.employeeId, reason: input.reason, before: result.before, after: result.after },
      };
    },
  });
}

export function forceClockOutTimeEntry(request: Request) {
  return hermesApprovedTimeWrite<z.infer<typeof timeForceInput>>(request, {
    scope: "time-corrections:force-clock-out", intent: "force-clock-out", resourceType: "TimeEntry",
    schema: withApproval(timeForceInput), targetId: (i) => i.timeEntryId,
    async execute(tx, { input, approval, approver }) {
      const entry = await loadApprovedEntry(tx, input.timeEntryId, approval);
      const clockOut = local(input.clockOut, "Clock-out");
      const result = orConflict(await forceClockOutInTx(tx, entry.id, clockOut, input.reason, approver.userId));
      await notifyInTx(tx, entry.employeeId, correctionNotice(result.entry.date, "An admin clocked you out", input.reason));
      return {
        resource: `TimeEntry:${entry.id}`,
        response: { timeEntryId: entry.id },
        diff: { employeeId: entry.employeeId, reason: input.reason, before: result.before, after: result.after },
      };
    },
  });
}
