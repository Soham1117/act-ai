import type { Prisma } from "@prisma/client";
import { formatCurrency } from "@/lib/format";
import { canTransition, validatePaidAmount, type ReimbursementStatus } from "@/lib/reimbursement";

export type ReimbursementReviewStatus = "UNDER_REVIEW" | "APPROVED" | "REJECTED" | "PAID";

export class ReimbursementReviewError extends Error {
  constructor(
    message: string,
    readonly errorCode?: string,
    readonly errorParams?: Record<string, string | number>,
  ) {
    super(message);
  }
}

const DECISION_COPY: Record<string, string> = {
  UNDER_REVIEW: "is now under review",
  APPROVED: "was approved",
  REJECTED: "was rejected",
  PAID: "was marked paid",
};

/** Move a claim to its next review status. `expectedUpdatedAt` (API) rejects a claim changed since it was approved. */
export async function reviewReimbursementInTransaction(
  tx: Prisma.TransactionClient,
  input: {
    id: string;
    status: ReimbursementReviewStatus;
    note?: string;
    paidAmount?: number;
    reviewerId: string | null;
    expectedUpdatedAt?: Date;
  },
) {
  const current = await tx.reimbursement.findUnique({ where: { id: input.id } });
  if (!current)
    throw new ReimbursementReviewError("That claim no longer exists. Refresh the page and try again.");

  const from = current.status as ReimbursementStatus;
  if (!canTransition(from, input.status)) {
    throw new ReimbursementReviewError(
      from === "PAID" || from === "REJECTED"
        ? `This claim is already ${from.toLowerCase()} and can't be changed.`
        : `${/^[aeiou]/i.test(from) ? "An" : "A"} ${from.replace("_", " ").toLowerCase()} claim can't be moved to ${input.status.replace("_", " ").toLowerCase()}. Refresh the page.`,
    );
  }

  let paidAmount: number | undefined;
  if (input.status === "PAID") {
    const amount = Number(current.amount);
    paidAmount = input.paidAmount ?? amount;
    const paidCheck = validatePaidAmount(paidAmount, amount, input.note);
    if (!paidCheck.ok)
      throw new ReimbursementReviewError(paidCheck.error, "businessErrors.reimbursement.paidAmount", {
        message: paidCheck.error,
      });
  }

  const now = new Date();
  // Guard against a concurrent review: only update if still in `from`.
  const res = await tx.reimbursement.updateMany({
    where: { id: current.id, status: from, updatedAt: input.expectedUpdatedAt },
    data: {
      status: input.status,
      reviewerId: input.reviewerId ?? undefined,
      reviewedAt: now,
      reviewNotes: input.note || undefined,
      approvalDate: input.status === "APPROVED" ? now : undefined,
      paidDate: input.status === "PAID" ? now : undefined,
      paidAmount: input.status === "PAID" ? paidAmount : undefined,
    },
  });
  if (res.count === 0) {
    throw new ReimbursementReviewError("Someone else just reviewed this claim. Refresh the page.");
  }
  await tx.reimbursementStatusHistory.create({
    data: {
      reimbursementId: current.id,
      status: input.status,
      note: input.note ?? null,
      updatedById: input.reviewerId,
    },
  });
  return { current, from, paidAmount };
}

export function reimbursementReviewNotification(
  r: { title: string; currency: string; amount: unknown },
  status: ReimbursementReviewStatus,
  note: string | undefined,
  paidAmount: number | undefined,
) {
  let message = `Your claim "${r.title}" ${DECISION_COPY[status]}.`;
  if (status === "REJECTED") message += ` Reason: ${note}`;
  if (status === "PAID" && paidAmount !== undefined) {
    message = `Your claim "${r.title}" was paid (${formatCurrency(paidAmount, r.currency)}).`;
    if (note) message += ` Note: ${note}`;
  }
  return {
    translationKey:
      status === "PAID" ? "notificationTemplates.reimbursementPaid" : "notificationTemplates.reimbursementStatus",
    translationParams: {
      title: r.title,
      status,
      note: note ?? "",
      amount: Number(paidAmount ?? r.amount),
      currency: r.currency,
    },
    type: "REIMBURSEMENT" as const,
    title: `Reimbursement ${status.replace("_", " ").toLowerCase()}`,
    message,
    link: "/dashboard/reimbursements",
    priority: status === "REJECTED" ? ("HIGH" as const) : ("MEDIUM" as const),
  };
}
