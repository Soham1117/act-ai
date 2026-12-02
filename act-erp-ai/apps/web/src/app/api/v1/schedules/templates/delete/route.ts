import { revalidatePath } from "next/cache";
import { z } from "zod";
import { db } from "@/lib/db";
import { claimHermesApproval } from "@/server/hermes-approval";
import { hermesReporting } from "@/server/hermes-reporting";
import { readExportInput } from "@/server/reporting-workbook";

const schema = z.strictObject({
  templateId: z.string().regex(/^[A-Za-z0-9_-]{1,80}$/),
  approvalId: z.uuid(),
});

class TemplateDeletionConflict extends Error {}

export function POST(request: Request) {
  return hermesReporting(request, "schedule-templates:delete", async (context) => {
    const parsed = schema.safeParse(await readExportInput(request));
    if (!parsed.success) return { response: new Response(null, { status: 400 }) };
    const { approvalId, templateId } = parsed.data;
    const target = `ScheduleTemplate:${templateId}`;

    try {
      await db.$transaction(async (tx) => {
        const approval = await claimHermesApproval(tx, {
          id: approvalId, operation: "schedule-templates:delete", targetId: templateId, intent: "delete", input: { templateId },
        });
        const template = await tx.scheduleTemplate.findUnique({ where: { id: templateId }, select: { updatedAt: true, name: true } });
        if (!approval?.expectedUpdatedAt || !template || template.updatedAt.getTime() !== approval.expectedUpdatedAt.getTime()) {
          throw new TemplateDeletionConflict();
        }
        const result = await tx.scheduleTemplate.deleteMany({ where: { id: templateId, updatedAt: template.updatedAt } });
        if (result.count !== 1) throw new TemplateDeletionConflict();
        await tx.auditLog.create({
          data: {
            actorEmail: "service:hermes",
            action: "hermes.schedule-templates:delete",
            resource: target,
            diff: { ...context, status: 200, approvalId, approvedById: approval.approvedById, name: template.name },
          },
        });
      }, { isolationLevel: "ReadCommitted", maxWait: 10_000, timeout: 20_000 });
    } catch (error) {
      if (!(error instanceof TemplateDeletionConflict)) throw error;
      return {
        response: Response.json({ error: "The template changed or a current approval is missing." }, { status: 409 }),
        target,
        metadata: { approvalId },
      };
    }

    try {
      revalidatePath("/admin/schedules");
    } catch {
      console.error("[hermes] template revalidation failed", { requestId: context.requestId });
    }
    return { response: Response.json({ templateId, deleted: true }), target, auditPersisted: true };
  });
}
