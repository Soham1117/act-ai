import type { Prisma } from "@prisma/client";
import { formatDateOnly, formatHours } from "@/lib/format";

type Decision = "APPROVED" | "REJECTED";

export async function writeTimeReview(
  tx: Prisma.TransactionClient,
  input: {
    id: string; decision: Decision; approverId: string; notes: string | null; expectedUpdatedAt?: Date;
    /** Re-decide an entry that was already decided; it must currently hold the opposite decision. */
    reReview?: boolean;
  },
) {
  const data = {
    approvalStatus: input.decision,
    status: input.decision,
    approvedById: input.approverId,
    approvalDate: new Date(),
    approvalNotes: input.notes,
  };
  if (!input.expectedUpdatedAt) return tx.timeEntry.update({ where: { id: input.id }, data });
  return tx.timeEntry.updateManyAndReturn({
    where: {
      id: input.id, updatedAt: input.expectedUpdatedAt,
      ...(input.reReview
        ? { approvalStatus: input.decision === "APPROVED" ? "REJECTED" as const : "APPROVED" as const,
            status: input.decision === "APPROVED" ? "REJECTED" as const : "APPROVED" as const }
        : { approvalStatus: "PENDING" as const, status: "COMPLETED" as const }),
      clockOut: { not: null },
    },
    data,
  }).then(([entry]) => entry ?? null);
}

export function timeReviewNotification(decision: Decision, date: Date, totalWorkMin: number, notes: string | null) {
  const approved = decision === "APPROVED";
  const base = `Your timesheet for ${formatDateOnly(date)} (${formatHours(totalWorkMin)}) was ${approved ? "approved" : "rejected"}.`;
  return {
    type: "TIME" as const,
    title: approved ? "Timesheet approved" : "Timesheet rejected",
    message: notes ? `${base} ${approved ? "Note" : "Reason"}: ${notes}` : base,
    link: "/dashboard/time-tracking",
    priority: approved ? "MEDIUM" as const : "HIGH" as const,
  };
}
