import type { Prisma } from "@prisma/client";
import { formatDateOnly } from "@/lib/format";
import { findOverlap, fmtDays, overdrawnYears } from "@/lib/leave-balance";
import { loadBalanceInput } from "@/lib/leave-balance-db";
import { yearsSpanned, type LeaveFailure } from "@/server/leave-submit";

export type LeaveDecision = "APPROVED" | "REJECTED";

export type ReviewedLeave = {
  row: {
    id: string;
    employeeId: string;
    status: string;
    totalDays: number;
    leaveType: string;
    startDate: Date;
    endDate: Date;
  };
  overridden: boolean;
};

/** Approve or reject a PENDING request. `expectedUpdatedAt` (API) rejects a request edited since it was approved. */
export async function reviewLeaveInTransaction(
  tx: Prisma.TransactionClient,
  input: {
    requestId: string;
    decision: LeaveDecision;
    notes: string | null;
    overrideBalance?: boolean;
    reviewerId: string | null;
    expectedUpdatedAt?: Date;
  },
): Promise<LeaveFailure | ReviewedLeave> {
  const { decision, notes } = input;
  const lr = await tx.leaveRequest.findUnique({ where: { id: input.requestId } });
  if (!lr)
    return {
      error: "That leave request no longer exists. Refresh the page.",
      errorCode: "businessErrors.leave.requestMissing",
    };
  if (lr.status !== "PENDING") {
    return {
      error: `That request is already ${lr.status.toLowerCase()}. Refresh the page.`,
      errorCode: "businessErrors.leave.requestState",
      errorParams: { status: lr.status },
    };
  }

  let overridden = false;
  if (decision === "APPROVED") {
    const others = await tx.leaveRequest.findMany({
      where: {
        employeeId: lr.employeeId,
        id: { not: lr.id },
        status: "APPROVED",
        startDate: { lte: lr.endDate },
        endDate: { gte: lr.startDate },
      },
    });
    const clash = findOverlap(lr, others, lr.id);
    if (clash) {
      return {
        error: `This overlaps already-approved ${clash.leaveType.toLowerCase()} leave (${formatDateOnly(clash.startDate)} to ${formatDateOnly(clash.endDate)}). Reject or adjust one of them.`,
        errorCode: "businessErrors.leave.overlapApproved",
        errorParams: {
          type: clash.leaveType,
          startDate: clash.startDate.toISOString().slice(0, 10),
          endDate: clash.endDate.toISOString().slice(0, 10),
        },
      };
    }
    const balInput = await loadBalanceInput(lr.employeeId, yearsSpanned(lr.startDate, lr.endDate), tx);
    if (balInput) {
      const over = overdrawnYears(balInput, lr.leaveType, lr);
      if (over.length > 0) {
        if (!input.overrideBalance) {
          return {
            error: `Approving would put the employee's ${lr.leaveType.toLowerCase()} balance below zero for ${over.join(", ")}. Adjust their balance first, or approve with the override option and a reason.`,
            errorCode: "businessErrors.leave.overdrawn",
            errorParams: { type: lr.leaveType, years: over.join(", ") },
          };
        }
        overridden = true;
      }
    }
  }

  const res = await tx.leaveRequest.updateMany({
    where: { id: lr.id, status: "PENDING", updatedAt: input.expectedUpdatedAt },
    data: {
      status: decision,
      reviewerId: input.reviewerId,
      reviewedAt: new Date(),
      reviewNotes: notes,
    },
  });
  if (res.count !== 1)
    return {
      error: "That request was just changed by someone else. Refresh the page.",
      errorCode: "businessErrors.leave.changed",
    };
  return {
    row: {
      id: lr.id,
      employeeId: lr.employeeId,
      status: decision,
      totalDays: Number(lr.totalDays),
      leaveType: lr.leaveType,
      startDate: lr.startDate,
      endDate: lr.endDate,
    },
    overridden,
  };
}

export function leaveDecisionNotification(row: ReviewedLeave["row"], decision: LeaveDecision, notes: string | null) {
  return {
    translationKey: "notificationTemplates.leaveDecision",
    translationParams: {
      leaveType: row.leaveType,
      startDate: row.startDate.toISOString(),
      endDate: row.endDate.toISOString(),
      days: Number(row.totalDays),
      status: decision,
      note: notes ?? "",
    },
    type: "LEAVE" as const,
    title: `Leave request ${decision === "APPROVED" ? "approved" : "rejected"}`,
    message: `Your ${row.leaveType.toLowerCase()} leave (${formatDateOnly(row.startDate)} to ${formatDateOnly(row.endDate)}, ${fmtDays(row.totalDays)}) was ${decision.toLowerCase()}.${notes ? ` Note: ${notes}` : ""}`,
    link: "/dashboard/leave",
  };
}
