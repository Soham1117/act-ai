import type { Prisma } from "@prisma/client";
import { z } from "zod";
import { LEAVE_TYPES } from "@/lib/leave-balance";
import { MAX_REIMBURSEMENT_AMOUNT } from "@/lib/reimbursement";
import { HermesWriteConflict, hermesId, type ApprovedWrite } from "@/server/hermes-requests-write";
import { createLeaveAdjustment, leaveAdjustedNotification, validateLeaveAdjustmentDays } from "@/server/leave-adjust";
import { leaveDecisionNotification, reviewLeaveInTransaction, type LeaveDecision } from "@/server/leave-review";
import {
  reimbursementReviewNotification,
  reviewReimbursementInTransaction,
  ReimbursementReviewError,
  type ReimbursementReviewStatus,
} from "@/server/reimbursement-review";
import { requestStatusNotification, transitionRequestInTransaction } from "@/server/request-transition";

// Approval-gated operations of the requests domain. The registry and the routes both read this list,
// so the input an admin approves is exactly the input the route accepts.

const leavePaths = ["/dashboard/leave", "/dashboard", "/admin/leave"];
const reimbursementPaths = ["/dashboard/reimbursements", "/admin/reimbursements"];
const requestPaths = ["/dashboard/requests", "/dashboard", "/admin/requests"];

async function notify(tx: Prisma.TransactionClient, employeeId: string, payload: Record<string, unknown>) {
  await tx.notification.create({
    data: { ...(payload as Prisma.NotificationUncheckedCreateInput), recipients: { create: { employeeId } } },
  });
}

function reasonOf(approval: { reason: string | null }) {
  return approval.reason?.trim() ?? "";
}

// ── Leave ────────────────────────────────────────────────────────────────

const leaveShape = { leaveRequestId: hermesId };

async function pendingLeaveRevision(tx: Prisma.TransactionClient, id: string) {
  const row = await tx.leaveRequest.findFirst({ where: { id, status: "PENDING" }, select: { updatedAt: true } });
  return row ? { revision: row.updatedAt } : null;
}

async function describeLeave(tx: Prisma.TransactionClient, id: string, verb: string) {
  const row = await tx.leaveRequest.findUnique({
    where: { id },
    select: { leaveType: true, startDate: true, endDate: true, totalDays: true, employee: { select: { name: true } } },
  });
  if (!row) return `${verb} a leave request`;
  const range = `${row.startDate.toISOString().slice(0, 10)} to ${row.endDate.toISOString().slice(0, 10)}`;
  return `${verb} ${row.employee.name}'s ${row.leaveType.toLowerCase()} leave, ${range} (${Number(row.totalDays)} day(s))`;
}

function leaveDecision(decision: LeaveDecision): ApprovedWrite<typeof leaveShape> {
  const approve = decision === "APPROVED";
  return {
    scope: approve ? "leave-requests:approve" : "leave-requests:reject",
    intent: approve ? "approve" : "reject",
    resourceType: "LeaveRequest",
    label: approve ? "Approve a leave request" : "Reject a leave request",
    reason: approve ? "none" : "employee-facing",
    shape: leaveShape,
    idKey: "leaveRequestId",
    revisioned: true,
    currentRevision: (tx, id) => pendingLeaveRevision(tx, id),
    describe: (tx, id) => describeLeave(tx, id, approve ? "Approve" : "Reject"),
    async apply(tx, { input, approval, reviewerId, expectedUpdatedAt }) {
      const notes = approve ? null : reasonOf(approval);
      const result = await reviewLeaveInTransaction(tx, {
        requestId: input.leaveRequestId,
        decision,
        notes,
        overrideBalance: false,
        reviewerId,
        expectedUpdatedAt,
      });
      if ("error" in result) throw new HermesWriteConflict(result.error);
      await notify(tx, result.row.employeeId, leaveDecisionNotification(result.row, decision, notes));
      return {
        body: { leaveRequestId: result.row.id, status: result.row.status },
        audit: { employeeId: result.row.employeeId, decision },
        revalidatePaths: [...leavePaths, `/admin/employees/${result.row.employeeId}`],
      };
    },
  };
}

const adjustShape = {
  employeeId: hermesId,
  leaveType: z.enum(LEAVE_TYPES),
  year: z.number().int().min(2000).max(2100),
  days: z.number().finite().min(-365).max(365),
};

const leaveAdjust: ApprovedWrite<typeof adjustShape> = {
  scope: "leave-balances:adjust",
  intent: "adjust",
  resourceType: "Employee",
  label: "Adjust a leave balance",
  reason: "employee-facing",
  shape: adjustShape,
  idKey: "employeeId",
  revisioned: false,
  async currentRevision(tx, id) {
    return (await tx.employee.findUnique({ where: { id }, select: { id: true } })) ? { revision: null } : null;
  },
  async describe(tx, id, input) {
    const employee = await tx.employee.findUnique({ where: { id }, select: { name: true } });
    return `Adjust ${employee?.name ?? "an employee"}'s ${input.leaveType.toLowerCase()} balance for ${input.year} by ${input.days > 0 ? "+" : ""}${input.days} day(s)`;
  },
  async apply(tx, { input, approval }) {
    const reason = reasonOf(approval).slice(0, 500);
    const checked = validateLeaveAdjustmentDays(input.days);
    if ("error" in checked) throw new HermesWriteConflict(checked.error);
    const adjustment = { ...input, days: checked.days, reason };
    const row = await createLeaveAdjustment(tx, adjustment, approval.approvedById);
    if ("error" in row) throw new HermesWriteConflict(row.error);
    await notify(tx, input.employeeId, leaveAdjustedNotification(adjustment));
    return {
      body: { adjustmentId: row.id, employeeId: input.employeeId, days: checked.days },
      audit: { employeeId: input.employeeId, leaveType: input.leaveType, year: input.year, days: checked.days },
      revalidatePaths: [...leavePaths, `/admin/employees/${input.employeeId}`],
    };
  },
};

// ── Reimbursements ───────────────────────────────────────────────────────

const claimShape = { reimbursementId: hermesId };
const claimPaymentShape = {
  reimbursementId: hermesId,
  paidAmount: z.number().positive().max(MAX_REIMBURSEMENT_AMOUNT).optional(),
};

async function claimRevision(tx: Prisma.TransactionClient, id: string, from: ReimbursementReviewStatus[] | string[]) {
  const row = await tx.reimbursement.findFirst({ where: { id, status: { in: from as never[] } }, select: { updatedAt: true } });
  return row ? { revision: row.updatedAt } : null;
}

async function describeClaim(tx: Prisma.TransactionClient, id: string, verb: string) {
  const row = await tx.reimbursement.findUnique({
    where: { id },
    select: { title: true, amount: true, currency: true, employee: { select: { name: true } } },
  });
  return row ? `${verb} ${row.employee.name}'s claim "${row.title}" (${row.currency} ${Number(row.amount).toFixed(2)})` : `${verb} a reimbursement claim`;
}

function claimReview(status: "APPROVED" | "REJECTED"): ApprovedWrite<typeof claimShape> {
  const approve = status === "APPROVED";
  return {
    scope: approve ? "reimbursements:approve" : "reimbursements:reject",
    intent: approve ? "approve" : "reject",
    resourceType: "Reimbursement",
    label: approve ? "Approve a reimbursement claim" : "Reject a reimbursement claim",
    reason: approve ? "none" : "employee-facing",
    shape: claimShape,
    idKey: "reimbursementId",
    revisioned: true,
    currentRevision: (tx, id) => claimRevision(tx, id, approve ? ["PENDING", "UNDER_REVIEW"] : ["PENDING", "UNDER_REVIEW", "APPROVED"]),
    describe: (tx, id) => describeClaim(tx, id, approve ? "Approve" : "Reject"),
    async apply(tx, { input, approval, reviewerId, expectedUpdatedAt }) {
      const note = approve ? undefined : reasonOf(approval);
      const result = await reviewClaim(tx, { id: input.reimbursementId, status, note, reviewerId, expectedUpdatedAt });
      return {
        body: { reimbursementId: result.id, status },
        audit: { employeeId: result.employeeId, from: result.from, status },
        revalidatePaths: reimbursementPaths,
      };
    },
  };
}

export async function reviewClaim(
  tx: Prisma.TransactionClient,
  input: { id: string; status: ReimbursementReviewStatus; note?: string; paidAmount?: number; reviewerId: string | null; expectedUpdatedAt?: Date },
) {
  try {
    const result = await reviewReimbursementInTransaction(tx, input);
    const claim = result.current;
    await notify(tx, claim.employeeId, reimbursementReviewNotification(claim, input.status, input.note, result.paidAmount));
    return { id: claim.id, employeeId: claim.employeeId, from: result.from, paidAmount: result.paidAmount };
  } catch (error) {
    if (error instanceof ReimbursementReviewError) throw new HermesWriteConflict(error.message);
    throw error;
  }
}

const claimPay: ApprovedWrite<typeof claimPaymentShape> = {
  scope: "reimbursements:pay",
  intent: "pay",
  resourceType: "Reimbursement",
  label: "Mark a reimbursement claim paid",
  reason: "employee-facing",
  shape: claimPaymentShape,
  idKey: "reimbursementId",
  revisioned: true,
  currentRevision: (tx, id) => claimRevision(tx, id, ["APPROVED"]),
  async describe(tx, id, input) {
    const base = await describeClaim(tx, id, "Mark paid");
    return input.paidAmount === undefined ? base : `${base}, paid amount ${input.paidAmount.toFixed(2)}`;
  },
  async apply(tx, { input, approval, reviewerId, expectedUpdatedAt }) {
    const result = await reviewClaim(tx, {
      id: input.reimbursementId, status: "PAID", note: reasonOf(approval), paidAmount: input.paidAmount, reviewerId, expectedUpdatedAt,
    });
    return {
      body: { reimbursementId: result.id, status: "PAID", paidAmount: result.paidAmount },
      audit: { employeeId: result.employeeId, from: result.from, status: "PAID", paidAmount: result.paidAmount },
      revalidatePaths: reimbursementPaths,
    };
  },
};

// ── Generic employee requests ────────────────────────────────────────────

const requestShape = { requestId: hermesId };

function requestTransition(to: "COMPLETED" | "REJECTED" | "PENDING"): ApprovedWrite<typeof requestShape> {
  const reopen = to === "PENDING";
  const word = reopen ? "reopen" : to === "COMPLETED" ? "complete" : "reject";
  const from = reopen ? ["COMPLETED", "REJECTED"] : ["PENDING", "PROCESSING"];
  return {
    scope: `requests:${word}` as ApprovedWrite["scope"],
    intent: word,
    resourceType: "Request",
    label: `${word[0].toUpperCase()}${word.slice(1)} an employee request`,
    reason: to === "COMPLETED" ? "none" : "employee-facing",
    shape: requestShape,
    idKey: "requestId",
    revisioned: true,
    async currentRevision(tx, id) {
      const row = await tx.request.findFirst({ where: { id, status: { in: from as never[] } }, select: { updatedAt: true } });
      return row ? { revision: row.updatedAt } : null;
    },
    async describe(tx, id) {
      const row = await tx.request.findUnique({ where: { id }, select: { title: true, employee: { select: { name: true } } } });
      return row ? `${word[0].toUpperCase()}${word.slice(1)} ${row.employee.name}'s request "${row.title}"` : `${word} an employee request`;
    },
    async apply(tx, { input, approval, reviewerId, expectedUpdatedAt }) {
      const note = to === "COMPLETED" ? null : reasonOf(approval);
      const result = await transitionRequestInTransaction(tx, {
        requestId: input.requestId, to, note, reviewerId, isReopen: reopen, expectedUpdatedAt,
      });
      if ("error" in result) throw new HermesWriteConflict(result.error);
      await notify(tx, result.employeeId, requestStatusNotification(result.title, to, note));
      return {
        body: { requestId: input.requestId, status: to },
        audit: { employeeId: result.employeeId, from: result.from, to },
        revalidatePaths: requestPaths,
      };
    },
  };
}

export const leaveApprove = leaveDecision("APPROVED");
export const leaveReject = leaveDecision("REJECTED");
export const leaveBalanceAdjust = leaveAdjust;
export const reimbursementApprove = claimReview("APPROVED");
export const reimbursementReject = claimReview("REJECTED");
export const reimbursementPay = claimPay;
export const requestComplete = requestTransition("COMPLETED");
export const requestReject = requestTransition("REJECTED");
export const requestReopen = requestTransition("PENDING");

// eslint-disable-next-line @typescript-eslint/no-explicit-any
export const requestsApprovedOps: ApprovedWrite<any>[] = [
  leaveApprove, leaveReject, leaveBalanceAdjust,
  reimbursementApprove, reimbursementReject, reimbursementPay,
  requestComplete, requestReject, requestReopen,
];
