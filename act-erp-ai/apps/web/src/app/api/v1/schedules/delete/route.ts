import { revalidatePath } from "next/cache";
import { z } from "zod";
import { db } from "@/lib/db";
import { claimHermesApproval } from "@/server/hermes-approval";
import { hermesReporting } from "@/server/hermes-reporting";
import { readExportInput } from "@/server/reporting-workbook";
import { deleteScheduleInTransaction, shiftCancelledNotification } from "@/server/schedule-delete";

const schema = z.strictObject({
  scheduleId: z.string().regex(/^[A-Za-z0-9_-]{1,80}$/),
  approvalId: z.uuid(),
});

class ScheduleDeletionConflict extends Error {}

export function POST(request: Request) {
  return hermesReporting(request, "schedules:delete", async (context) => {
    const input = schema.safeParse(await readExportInput(request));
    if (!input.success) return { response: new Response(null, { status: 400 }) };
    const { scheduleId, approvalId } = input.data;
    const target = `Schedule:${scheduleId}`;

    try {
      await db.$transaction(async (tx) => {
        const approval = await claimHermesApproval(tx, {
          id: approvalId, operation: "schedules:delete", targetId: scheduleId, intent: "delete",
        });
        if (!approval?.expectedUpdatedAt) throw new ScheduleDeletionConflict();
        const shift = await deleteScheduleInTransaction(tx, scheduleId, approval.expectedUpdatedAt);
        if (!shift) throw new ScheduleDeletionConflict();
        await tx.notification.create({
          data: { ...shiftCancelledNotification(shift), recipients: { create: { employeeId: shift.employeeId } } },
        });
        await tx.auditLog.create({
          data: {
            actorEmail: "service:hermes",
            action: "hermes.schedules:delete",
            resource: target,
            diff: { ...context, status: 200, approvalId, approvedById: approval.approvedById, employeeId: shift.employeeId },
          },
        });
      }, { isolationLevel: "ReadCommitted", maxWait: 10_000, timeout: 20_000 });
    } catch (error) {
      if (!(error instanceof ScheduleDeletionConflict)) throw error;
      return {
        response: Response.json({ error: "The shift changed or a current approval is missing." }, { status: 409 }),
        target,
        metadata: { approvalId },
      };
    }

    try {
      revalidatePath("/admin/schedules");
      revalidatePath("/dashboard/schedule");
    } catch {
      console.error("[hermes] schedule revalidation failed", { requestId: context.requestId });
    }
    return { response: Response.json({ scheduleId, deleted: true }), target, auditPersisted: true };
  });
}
