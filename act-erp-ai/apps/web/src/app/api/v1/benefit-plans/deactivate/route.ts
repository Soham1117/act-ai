import { Prisma } from "@prisma/client";
import { z } from "zod";
import { db } from "@/lib/db";
import { deactivateBenefitPlanRecord, revalidateBenefits } from "@/server/benefit-plan-admin";
import { claimHermesApproval } from "@/server/hermes-approval";
import { hermesReporting } from "@/server/hermes-reporting";
import { readExportInput } from "@/server/reporting-workbook";

const operation = "benefit-plans:deactivate";
const schema = z.strictObject({
  planId: z.string().regex(/^[A-Za-z0-9_-]{1,80}$/),
  approvalId: z.uuid(),
});

class BenefitPlanDeactivationConflict extends Error {}

export function POST(request: Request) {
  return hermesReporting(request, operation, async (context) => {
    const input = schema.safeParse(await readExportInput(request));
    if (!input.success) return { response: new Response(null, { status: 400 }) };

    const { planId, approvalId } = input.data;
    const target = `BenefitPlan:${planId}`;
    try {
      await db.$transaction(async (tx) => {
        const approval = await claimHermesApproval(tx, {
          id: approvalId, operation, targetId: planId, intent: "deactivate",
        });
        if (!approval?.expectedUpdatedAt) {
          throw new BenefitPlanDeactivationConflict("A current approval is required.");
        }
        try {
          await deactivateBenefitPlanRecord(tx, {
            id: planId, isActive: true, updatedAt: approval.expectedUpdatedAt,
          });
        } catch (error) {
          if (error instanceof Prisma.PrismaClientKnownRequestError && error.code === "P2025") {
            throw new BenefitPlanDeactivationConflict("The plan changed after approval. Review the current plan before trying again.");
          }
          throw error;
        }
        await tx.auditLog.create({
          data: {
            actorEmail: "service:hermes",
            action: `hermes.${operation}`,
            resource: target,
            diff: { ...context, approvalId, approvedById: approval.approvedById, status: 200 },
          },
        });
      });
    } catch (error) {
      if (!(error instanceof BenefitPlanDeactivationConflict)) throw error;
      return {
        response: Response.json({ error: error.message }, { status: 409 }),
        target,
        metadata: { approvalId },
      };
    }

    try {
      revalidateBenefits();
    } catch {
      console.error("[hermes] benefits cache invalidation failed", { requestId: context.requestId });
    }
    return { response: Response.json({ planId, isActive: false }), target, auditPersisted: true };
  });
}
