import type { Prisma } from "@prisma/client";
import type { SessionUser } from "@/lib/auth";
import { READ_ONLY_MESSAGE } from "@/lib/access";
import { businessDateOnly, formatDateOnly } from "@/lib/format";

type CancellationResult =
  | { error: string; errorCode: string; errorParams?: Record<string, string | number> }
  | { employeeId: string; wasApproved: boolean; leaveType: string; startDate: Date; endDate: Date; byAdmin: boolean };

export async function cancelLeaveInTransaction(
  tx: Prisma.TransactionClient,
  input: {
    id: string;
    note: string | null;
    user: Pick<SessionUser, "role" | "accessLevel" | "employeeId">;
    expectedUpdatedAt?: Date;
  },
): Promise<CancellationResult> {
  const { id, note, user, expectedUpdatedAt } = input;
  const isAdmin = user.role === "ADMIN";
  const lr = await tx.leaveRequest.findUnique({ where: { id } });
  if (!lr)
    return {
      error: "That leave request no longer exists. Refresh the page and try again.",
      errorCode: "businessErrors.leave.requestMissing",
    };
  const isOwner = lr.employeeId === user.employeeId;
  const byAdmin = isAdmin && (!isOwner || expectedUpdatedAt !== undefined);
  if (!isOwner && !isAdmin) {
    return {
      error: "You can only cancel your own leave requests.",
      errorCode: "businessErrors.leave.notOwner",
    };
  }
  if (lr.status !== "PENDING" && lr.status !== "APPROVED") {
    return {
      error: `That request is already ${lr.status.toLowerCase()}. Refresh the page.`,
      errorCode: "businessErrors.leave.requestState",
      errorParams: { status: lr.status },
    };
  }
  const wasApproved = lr.status === "APPROVED";

  if (!isAdmin) {
    if (user.accessLevel !== "FULL")
      return { error: READ_ONLY_MESSAGE, errorCode: "common.readOnly" };
    if (wasApproved && lr.startDate <= businessDateOnly()) {
      return {
        error:
          "Approved leave that has already started cannot be cancelled. Contact an admin if you need an adjustment.",
        errorCode: "businessErrors.leave.started",
      };
    }
  } else if ((wasApproved || byAdmin) && !note) {
    return {
      error: "Enter a reason for cancelling this leave. The employee will see it.",
      errorCode: "businessErrors.leave.cancelReason",
    };
  }

  const res = await tx.leaveRequest.updateMany({
    where: { id, status: lr.status, updatedAt: expectedUpdatedAt },
    data: {
      status: "CANCELLED",
      ...(byAdmin
        ? {
            reviewerId: user.employeeId ?? null,
            reviewedAt: new Date(),
            reviewNotes: note,
          }
        : {}),
    },
  });
  if (res.count !== 1)
    return {
      error: "That request was just changed by someone else. Refresh the page.",
      errorCode: "businessErrors.leave.changed",
    };
  return {
    employeeId: lr.employeeId,
    wasApproved,
    leaveType: lr.leaveType,
    startDate: lr.startDate,
    endDate: lr.endDate,
    byAdmin,
  };
}

export function leaveCancelledNotification(result: Extract<CancellationResult, { employeeId: string }>, note: string | null) {
  const range = `${formatDateOnly(result.startDate)} to ${formatDateOnly(result.endDate)}`;
  return {
    translationKey: "notificationTemplates.leaveCancelled",
    translationParams: {
      leaveType: result.leaveType,
      startDate: result.startDate.toISOString(),
      endDate: result.endDate.toISOString(),
      note: note ?? "",
    },
    type: "LEAVE" as const,
    title: "Leave cancelled by an admin",
    message: `Your ${result.leaveType.toLowerCase()} leave (${range}) was cancelled.${note ? ` Reason: ${note}` : ""}`,
    link: "/dashboard/leave",
  };
}
