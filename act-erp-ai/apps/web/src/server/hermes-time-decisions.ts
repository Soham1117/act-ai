import type { z } from "zod";
import type { HermesScope } from "@/server/hermes-scopes";
import {
  TimeConflict, assertPeriodsOpen, hermesApprovedTimeWrite, loadApprovedEntry, notifyInTx, type Approver, type Tx,
} from "@/server/hermes-time-core";
import {
  bulkApproveInput, bulkRejectInput, reApproveInput, reRejectInput, withApproval,
} from "@/server/hermes-time-inputs";
import { timeReviewNotification, writeTimeReview } from "@/server/time-review";

type Decision = "APPROVED" | "REJECTED";
type Bulk = z.infer<typeof bulkApproveInput>;

function needApproverEmployee(approver: Approver) {
  if (!approver.employeeId) throw new TimeConflict("The approving admin needs a linked employee profile.");
  return approver.employeeId;
}

/**
 * Bulk decision. The approval is bound to the exact entry IDs and revisions in the input
 * (`rev` = updatedAt in epoch ms); the approval's target is the first entry ID.
 * All entries must still match, or nothing changes.
 */
function bulkDecision(request: Request, decision: Decision) {
  const approve = decision === "APPROVED";
  const schema = approve ? bulkApproveInput : bulkRejectInput;
  return hermesApprovedTimeWrite<Bulk>(request, {
    scope: approve ? "time-approvals:bulk-approve" : "time-approvals:bulk-reject",
    intent: approve ? "bulk-approve" : "bulk-reject",
    resourceType: "TimeEntry",
    schema: withApproval(schema as typeof bulkApproveInput) as never,
    targetId: (i) => i.entries[0]!.id,
    async execute(tx: Tx, { input, approver }) {
      const approverId = needApproverEmployee(approver);
      const ids = input.entries.map((e) => e.id);
      if (new Set(ids).size !== ids.length) throw new TimeConflict("Each entry can appear only once.");
      const notes = input.notes?.trim() || null;

      const first = await tx.timeEntry.findMany({ where: { id: { in: ids } }, select: { employeeId: true } });
      for (const employeeId of [...new Set(first.map((r) => r.employeeId))].sort()) {
        await tx.$executeRaw`SELECT pg_advisory_xact_lock(hashtext(${employeeId}))`;
      }
      const rows = await tx.timeEntry.findMany({
        where: { id: { in: ids } }, select: { id: true, employeeId: true, date: true, updatedAt: true },
      });
      if (rows.length !== ids.length) throw new TimeConflict("A listed time entry no longer exists.");
      await assertPeriodsOpen(tx, ...rows.map((r) => r.date));

      const byId = new Map(rows.map((r) => [r.id, r]));
      const perEmployee = new Map<string, number>();
      for (const { id, rev } of input.entries) {
        const row = byId.get(id)!;
        if (row.updatedAt.getTime() !== rev) throw new TimeConflict("A listed time entry changed. Request approval again.");
        const updated = await writeTimeReview(tx, {
          id, decision, approverId, notes, expectedUpdatedAt: row.updatedAt,
        });
        if (!updated) throw new TimeConflict("A listed time entry is no longer pending review.");
        perEmployee.set(row.employeeId, (perEmployee.get(row.employeeId) ?? 0) + 1);
      }
      for (const [employeeId, n] of perEmployee) {
        await notifyInTx(tx, employeeId, {
          type: "TIME",
          title: approve ? "Timesheets approved" : "Timesheets rejected",
          message:
            `${n} of your time ${n === 1 ? "entry was" : "entries were"} ${approve ? "approved" : "rejected"}.` +
            (notes ? ` ${approve ? "Note" : "Reason"}: ${notes}` : ""),
          link: "/dashboard/time-tracking",
          priority: approve ? "MEDIUM" : "HIGH",
        });
      }
      return {
        resource: "TimeEntry:bulk",
        response: { decision, updated: ids.length },
        diff: { decision, ids, updated: ids.length, notes },
      };
    },
  });
}

export const bulkApproveTimeEntries = (request: Request) => bulkDecision(request, "APPROVED");
export const bulkRejectTimeEntries = (request: Request) => bulkDecision(request, "REJECTED");

type Single = z.infer<typeof reApproveInput>;

/** Re-decide an entry that already holds the opposite decision (the admin UI's "re-review"). */
function reReview(request: Request, decision: Decision) {
  const approve = decision === "APPROVED";
  const scope: HermesScope = approve ? "time-approvals:re-approve" : "time-approvals:re-reject";
  return hermesApprovedTimeWrite<Single>(request, {
    scope, intent: approve ? "re-approve" : "re-reject", resourceType: "TimeEntry",
    schema: withApproval((approve ? reApproveInput : reRejectInput) as typeof reApproveInput) as never,
    targetId: (i) => i.timeEntryId,
    async execute(tx: Tx, { input, approval, approver }) {
      const approverId = needApproverEmployee(approver);
      const entry = await loadApprovedEntry(tx, input.timeEntryId, approval);
      const notes = input.notes?.trim() || null;
      const updated = await writeTimeReview(tx, {
        id: entry.id, decision, approverId, notes,
        expectedUpdatedAt: approval.expectedUpdatedAt!, reReview: true,
      });
      if (!updated) throw new TimeConflict("The entry changed or does not hold the opposite decision.");
      await notifyInTx(tx, updated.employeeId, timeReviewNotification(decision, updated.date, updated.totalWorkMin, notes));
      return {
        resource: `TimeEntry:${entry.id}`,
        response: { timeEntryId: entry.id, approvalStatus: decision },
        diff: { employeeId: entry.employeeId, decision, reReview: true, notes },
      };
    },
  });
}

export const reApproveTimeEntry = (request: Request) => reReview(request, "APPROVED");
export const reRejectTimeEntry = (request: Request) => reReview(request, "REJECTED");
