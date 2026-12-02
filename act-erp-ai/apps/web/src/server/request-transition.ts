import type { Prisma } from "@prisma/client";
import { REQUEST_TRANSITIONS, type RequestStatusKey } from "@/lib/request-transitions";

export const REQUEST_TYPES = [
  "DOCUMENT_REQUEST",
  "DETAILS_CHANGE",
  "LEAVE_REQUEST",
  "PAYROLL_INQUIRY",
  "SCHEDULE_CHANGE",
  "ACCESS_REQUEST",
  "TRAINING_REQUEST",
  "EQUIPMENT_REQUEST",
  "LOCATION_CHANGE",
  "TEAM_REQUEST",
  "PROJECT_REQUEST",
  "BENEFITS_INQUIRY",
  "OTHER",
] as const;

export type RequestFailure = { error: string; errorCode?: string; errorParams?: Record<string, string | number> };

/** Create a PENDING request with its first history row. */
export async function createRequestInTransaction(
  tx: Prisma.TransactionClient,
  input: { employeeId: string; type: (typeof REQUEST_TYPES)[number]; title: string; description: string },
) {
  const r = await tx.request.create({
    data: { employeeId: input.employeeId, type: input.type, title: input.title, description: input.description },
  });
  await tx.requestStatusHistory.create({
    data: {
      requestId: r.id,
      status: "PENDING",
      note: "Submitted by employee",
      updatedById: input.employeeId,
    },
  });
  return r;
}

/** Move a request to a new status (or reopen a terminal one). `expectedUpdatedAt` (API) rejects a changed request. */
export async function transitionRequestInTransaction(
  tx: Prisma.TransactionClient,
  input: {
    requestId: string;
    to: RequestStatusKey;
    note: string | null;
    reviewerId: string | null;
    isReopen?: boolean;
    expectedUpdatedAt?: Date;
  },
): Promise<RequestFailure | { employeeId: string; title: string; from: string }> {
  const { requestId, to, note, isReopen = false } = input;
  const cur = await tx.request.findUnique({ where: { id: requestId } });
  if (!cur)
    return {
      error: "That request no longer exists. Refresh the page.",
      errorCode: "businessErrors.request.missing",
    };
  const allowed = isReopen
    ? cur.status === "COMPLETED" || cur.status === "REJECTED"
    : REQUEST_TRANSITIONS[cur.status].includes(to);
  if (!allowed) {
    return {
      error: isReopen
        ? "Only completed or rejected requests can be reopened."
        : `A ${cur.status.toLowerCase()} request cannot be moved to ${to.toLowerCase()}. Refresh the page.`,
      errorCode: isReopen ? "businessErrors.request.reopenState" : "businessErrors.request.transition",
      errorParams: { from: cur.status, to },
    };
  }
  const res = await tx.request.updateMany({
    where: { id: requestId, status: cur.status, updatedAt: input.expectedUpdatedAt },
    data: {
      status: to,
      adminNotes: note ?? undefined,
      reviewerId: input.reviewerId ?? undefined,
    },
  });
  if (res.count !== 1)
    return {
      error: "That request was just changed by someone else. Refresh the page.",
      errorCode: "businessErrors.request.changed",
    };
  await tx.requestStatusHistory.create({
    data: {
      requestId,
      status: to,
      note: note ?? (isReopen ? "Reopened" : null),
      updatedById: input.reviewerId,
    },
  });
  return { employeeId: cur.employeeId, title: cur.title, from: cur.status };
}

export function requestStatusNotification(title: string, to: RequestStatusKey, note: string | null) {
  const verb =
    to === "PROCESSING"
      ? "is being processed"
      : to === "COMPLETED"
        ? "was completed"
        : to === "REJECTED"
          ? "was rejected"
          : "was reopened";
  return {
    translationKey: "notificationTemplates.requestStatus",
    translationParams: { title, status: to, note: note ?? "" },
    type: "REQUEST" as const,
    title: `Request ${to.toLowerCase()}`,
    message: `Your request "${title}" ${verb}.${note ? ` Note: ${note}` : ""}`,
    link: "/dashboard/requests",
  };
}
