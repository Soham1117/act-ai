import { revalidatePath } from "next/cache";
import { z } from "zod";
import { db } from "@/lib/db";
import { claimHermesApproval } from "@/server/hermes-approval";
import { hermesReporting } from "@/server/hermes-reporting";
import { readExportInput } from "@/server/reporting-workbook";
import { ReimbursementReopenConflict, reopenedReimbursementNotification, reopenReimbursementInTransaction } from "@/server/reimbursement-reopen";

const schema = z.strictObject({
  reimbursementId: z.string().regex(/^[A-Za-z0-9_-]{1,80}$/),
  approvalId: z.uuid(),
});

export function POST(request: Request) {
  return hermesReporting(request, "reimbursements:reopen", async (context) => {
    const input = schema.safeParse(await readExportInput(request));
    if (!input.success) return { response: new Response(null, { status: 400 }) };
    const { reimbursementId, approvalId } = input.data;
    const target = `Reimbursement:${reimbursementId}`;

    try {
      await db.$transaction(async (tx) => {
        const approval = await claimHermesApproval(tx, {
          id: approvalId, operation: "reimbursements:reopen", targetId: reimbursementId, intent: "reopen",
        });
        if (!approval?.expectedUpdatedAt) throw new ReimbursementReopenConflict("A current approval is required.");
        const reviewer = await tx.employee.findUnique({
          where: { userId: approval.approvedById },
          select: { id: true },
        });
        const reopened = await reopenReimbursementInTransaction(tx, {
          id: reimbursementId,
          reviewerId: reviewer?.id ?? null,
          expectedUpdatedAt: approval.expectedUpdatedAt,
        });
        await tx.notification.create({
          data: {
            ...reopenedReimbursementNotification(reopened.title),
            recipients: { create: { employeeId: reopened.employeeId } },
          },
        });
        await tx.auditLog.create({
          data: {
            actorEmail: "service:hermes",
            action: "hermes.reimbursements:reopen",
            resource: target,
            diff: { ...context, status: 200, approvalId, approvedById: approval.approvedById },
          },
        });
      });
    } catch (error) {
      if (!(error instanceof ReimbursementReopenConflict)) throw error;
      return {
        response: Response.json({ error: error.message }, { status: 409 }),
        target,
        metadata: { approvalId },
      };
    }

    try {
      revalidatePath("/dashboard/reimbursements");
      revalidatePath("/admin/reimbursements");
    } catch {
      console.error("[hermes] reimbursement cache invalidation failed", { requestId: context.requestId });
    }
    return { response: Response.json({ reimbursementId, status: "PENDING" }), target, auditPersisted: true };
  });
}
