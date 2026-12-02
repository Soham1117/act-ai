import type { Prisma } from "@prisma/client";
import { formatDateOnly } from "@/lib/format";
import type { HermesApprovalDefinition } from "@/server/hermes-approval-types";
import { periodClosed } from "@/server/hermes-time-core";
import {
  bulkApproveInput, bulkRejectInput, massHoursInput, reApproveInput, reRejectInput,
  timeCreateInput, timeDeleteInput, timeEditInput, timeForceInput, timeReopenInput,
} from "@/server/hermes-time-inputs";

type Tx = Prisma.TransactionClient;
const entrySelect = { id: true, employeeId: true, date: true, status: true, approvalStatus: true, clockOut: true, updatedAt: true } as const;

async function eligibleEntry(tx: Tx, id: string, ok: (e: { status: string; approvalStatus: string; clockOut: Date | null }) => boolean = () => true) {
  const entry = await tx.timeEntry.findUnique({ where: { id }, select: entrySelect });
  if (!entry || !ok(entry) || (await periodClosed(tx, entry.date))) return null;
  return entry;
}

const describeEntry = async (tx: Tx, id: string, verb: string) => {
  const entry = await tx.timeEntry.findUnique({
    where: { id }, select: { date: true, employee: { select: { name: true } } },
  });
  return entry ? `${verb} time entry for ${entry.employee.name} on ${formatDateOnly(entry.date)}` : verb;
};

/** Single-entry correction: the target is the entry ID and the approval is bound to its updatedAt. */
function entryCorrection<I extends { timeEntryId: string }>(
  operation: HermesApprovalDefinition<I>["operation"], intent: string, label: string,
  input: HermesApprovalDefinition<I>["input"], verb: string,
  ok?: (e: { status: string; approvalStatus: string; clockOut: Date | null }) => boolean,
): HermesApprovalDefinition<I> {
  return {
    operation, resourceType: "TimeEntry", intent, label, input, reason: "none",
    async currentRevision(tx, targetId, body) {
      if (body.timeEntryId !== targetId) return null;
      const entry = await eligibleEntry(tx, targetId, ok);
      return entry ? { revision: entry.updatedAt } : null;
    },
    describe: (tx, targetId) => describeEntry(tx, targetId, verb),
  };
}

const pending = (e: { status: string; approvalStatus: string; clockOut: Date | null }) =>
  e.approvalStatus === "PENDING" && e.status === "COMPLETED" && e.clockOut !== null;

function bulkDecision(operation: "time-approvals:bulk-approve" | "time-approvals:bulk-reject", intent: string, label: string,
  input: typeof bulkApproveInput | typeof bulkRejectInput): HermesApprovalDefinition<typeof bulkApproveInput._output> {
  return {
    operation, resourceType: "TimeEntry", intent, label, input, reason: "none",
    async currentRevision(tx, targetId, body) {
      const ids = body.entries.map((e) => e.id);
      if (ids[0] !== targetId || new Set(ids).size !== ids.length) return null;
      const rows = await tx.timeEntry.findMany({ where: { id: { in: ids } }, select: entrySelect });
      if (rows.length !== ids.length) return null;
      const revs = new Map(body.entries.map((e) => [e.id, e.rev]));
      if (rows.some((r) => !pending(r) || r.updatedAt.getTime() !== revs.get(r.id))) return null;
      if (await periodClosed(tx, ...rows.map((r) => r.date))) return null;
      return { revision: null };
    },
    describe: async (_tx, _targetId, body) => `${label}: ${body.entries.length} time entries`,
  };
}

function reReview(operation: "time-approvals:re-approve" | "time-approvals:re-reject", intent: string, label: string,
  input: typeof reApproveInput | typeof reRejectInput, from: "APPROVED" | "REJECTED") {
  return entryCorrection<{ timeEntryId: string }>(operation, intent, label, input as never, label,
    (e) => e.approvalStatus === from && e.status === from && e.clockOut !== null);
}

// eslint-disable-next-line @typescript-eslint/no-explicit-any
export const timeApprovals: HermesApprovalDefinition<any>[] = [
  entryCorrection("time-corrections:edit", "edit", "Edit a time entry", timeEditInput, "Edit"),
  entryCorrection("time-corrections:delete", "delete", "Delete a time entry", timeDeleteInput, "Delete"),
  entryCorrection("time-corrections:reopen", "reopen", "Reopen a time entry", timeReopenInput, "Reopen",
    (e) => e.clockOut !== null && e.status !== "ACTIVE" && e.status !== "ON_BREAK"),
  entryCorrection("time-corrections:force-clock-out", "force-clock-out", "Force clock-out of an open shift", timeForceInput,
    "Force clock-out of", (e) => e.status === "ACTIVE" || e.status === "ON_BREAK"),
  {
    operation: "time-corrections:create", resourceType: "Employee", intent: "create", label: "Add a manual time entry",
    input: timeCreateInput, reason: "none",
    async currentRevision(tx, targetId, body) {
      if (body.employeeId !== targetId) return null;
      return (await tx.employee.findUnique({ where: { id: targetId }, select: { id: true } })) ? { revision: null } : null;
    },
    async describe(tx, targetId, body) {
      const employee = await tx.employee.findUnique({ where: { id: targetId }, select: { name: true } });
      return `Add manual time entry for ${employee?.name ?? targetId}, ${body.clockIn} to ${body.clockOut}`;
    },
  },
  bulkDecision("time-approvals:bulk-approve", "bulk-approve", "Approve time entries", bulkApproveInput),
  bulkDecision("time-approvals:bulk-reject", "bulk-reject", "Reject time entries", bulkRejectInput),
  reReview("time-approvals:re-approve", "re-approve", "Re-approve a rejected time entry", reApproveInput, "REJECTED"),
  reReview("time-approvals:re-reject", "re-reject", "Re-reject an approved time entry", reRejectInput, "APPROVED"),
  {
    operation: "mass-hours:commit", resourceType: "MassHours", intent: "commit", label: "Add the same shift for several employees",
    input: massHoursInput, reason: "none",
    async currentRevision(tx, targetId, body) {
      if (body.employeeIds[0] !== targetId || new Set(body.employeeIds).size !== body.employeeIds.length) return null;
      const count = await tx.employee.count({ where: { id: { in: body.employeeIds }, employmentStatus: "ACTIVE" } });
      return count === body.employeeIds.length ? { revision: null } : null;
    },
    describe: async (_tx, _targetId, body) =>
      `Add ${body.clockInTime}-${body.clockOutTime} on ${body.date} (${body.jobCode}) for ${body.employeeIds.length} employees`,
  },
];
