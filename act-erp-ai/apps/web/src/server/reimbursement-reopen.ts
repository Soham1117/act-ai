import type { Prisma } from "@prisma/client";
import { canReopen } from "@/lib/reimbursement";

export class ReimbursementReopenConflict extends Error {}

export async function reopenReimbursementInTransaction(
  tx: Prisma.TransactionClient,
  input: { id: string; reviewerId: string | null; note?: string; expectedUpdatedAt?: Date },
) {
  const current = await tx.reimbursement.findUnique({
    where: { id: input.id },
    select: { id: true, employeeId: true, title: true, status: true },
  });
  if (!current) throw new ReimbursementReopenConflict("That claim no longer exists. Refresh the page and try again.");
  if (!canReopen(current.status)) throw new ReimbursementReopenConflict("Only a rejected claim can be reopened.");
  const updated = await tx.reimbursement.updateMany({
    where: { id: current.id, status: "REJECTED", updatedAt: input.expectedUpdatedAt },
    data: { status: "PENDING", reviewerId: null, reviewedAt: null, reviewNotes: null, approvalDate: null },
  });
  if (!updated.count) throw new ReimbursementReopenConflict("This claim changed while you were reopening it. Refresh the page.");
  await tx.reimbursementStatusHistory.create({
    data: {
      reimbursementId: current.id,
      status: "PENDING",
      note: input.note ? `Reopened: ${input.note}` : "Reopened",
      updatedById: input.reviewerId,
    },
  });
  return current;
}

export function reopenedReimbursementNotification(title: string) {
  return {
    translationKey: "notificationTemplates.reimbursementReopened",
    translationParams: { title },
    type: "REIMBURSEMENT" as const,
    title: "Reimbursement reopened",
    message: `Your rejected claim "${title}" was reopened for review.`,
    link: "/dashboard/reimbursements",
  };
}
