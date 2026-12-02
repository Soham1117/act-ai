import { revalidatePath } from "next/cache";
import { z } from "zod";
import { db } from "@/lib/db";
import { claimHermesApproval } from "@/server/hermes-approval";
import { hermesReporting } from "@/server/hermes-reporting";
import { cancelLeaveInTransaction, leaveCancelledNotification } from "@/server/leave-cancellation";
import { readExportInput } from "@/server/reporting-workbook";

const schema = z.strictObject({
  leaveRequestId: z.string().regex(/^[A-Za-z0-9_-]{1,80}$/),
  approvalId: z.uuid(),
});

class LeaveCancellationConflict extends Error {}

export function POST(request: Request) {
  return hermesReporting(request, "leave-requests:cancel", async (context) => {
    const input = schema.safeParse(await readExportInput(request));
    if (!input.success) return { response: new Response(null, { status: 400 }) };
    const { leaveRequestId, approvalId } = input.data;
    const target = `LeaveRequest:${leaveRequestId}`;

    let employeeId: string;
    try {
      employeeId = await db.$transaction(async (tx) => {
        const approval = await claimHermesApproval(tx, {
          id: approvalId, operation: "leave-requests:cancel", targetId: leaveRequestId, intent: "cancel",
        });
        const note = approval?.reason?.trim();
        if (!approval?.expectedUpdatedAt || !note) throw new LeaveCancellationConflict();
        const approver = await tx.employee.findUnique({
          where: { userId: approval.approvedById },
          select: { id: true },
        });
        const result = await cancelLeaveInTransaction(tx, {
          id: leaveRequestId,
          note,
          user: { role: "ADMIN", accessLevel: "FULL", employeeId: approver?.id ?? null },
          expectedUpdatedAt: approval.expectedUpdatedAt,
        });
        if ("error" in result) throw new LeaveCancellationConflict();
        await tx.notification.create({
          data: {
            ...leaveCancelledNotification(result, note),
            recipients: { create: { employeeId: result.employeeId } },
          },
        });
        await tx.auditLog.create({
          data: {
            actorEmail: "service:hermes",
            action: "hermes.leave-requests:cancel",
            resource: target,
            diff: { ...context, status: 200, approvalId, approvedById: approval.approvedById },
          },
        });
        return result.employeeId;
      }, { isolationLevel: "Serializable" });
    } catch (error) {
      const serializationConflict = !!error && typeof error === "object" && "code" in error && error.code === "P2034";
      if (!(error instanceof LeaveCancellationConflict) && !serializationConflict) throw error;
      return {
        response: Response.json({ error: "A current approval for a pending or approved leave request is required." }, { status: 409 }),
        target,
        metadata: { approvalId },
      };
    }

    try {
      revalidatePath("/dashboard/leave");
      revalidatePath("/dashboard");
      revalidatePath("/admin/leave");
      revalidatePath(`/admin/employees/${employeeId}`);
    } catch {
      console.error("[hermes] leave cache invalidation failed", { requestId: context.requestId });
    }
    return { response: Response.json({ leaveRequestId, status: "CANCELLED" }), target, auditPersisted: true };
  });
}
