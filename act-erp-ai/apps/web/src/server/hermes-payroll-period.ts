import { z } from "zod";
import { revalidatePath } from "next/cache";
import { db } from "@/lib/db";
import { hermesReporting } from "@/server/hermes-reporting";
import { claimHermesApproval } from "@/server/hermes-approval";
import { closePayrollPeriodInTransaction } from "@/server/payroll-period-close";
import { reopenPayrollPeriodInTransaction } from "@/server/payroll-period-reopen";
import { readExportInput } from "@/server/reporting-workbook";

const schema = z.strictObject({
  periodId: z.string().regex(/^[A-Za-z0-9_-]{1,80}$/),
  approvalId: z.uuid(),
});

class PayrollPeriodConflict extends Error {}

export function changeApprovedPayrollPeriod(request: Request, intent: "close" | "reopen") {
  const scope = intent === "close" ? "payroll-periods:close" : "payroll-periods:reopen";
  return hermesReporting(request, scope, async (context) => {
    const input = schema.safeParse(await readExportInput(request));
    if (!input.success) return { response: new Response(null, { status: 400 }) };
    const { periodId, approvalId } = input.data;
    const target = `PayrollCalendar:${periodId}`;

    try {
      await db.$transaction(async (tx) => {
        const approval = await claimHermesApproval(tx, {
          id: approvalId, operation: scope, targetId: periodId, intent,
        });
        if (!approval?.expectedUpdatedAt) throw new PayrollPeriodConflict("A current approval is required.");
        if (intent === "reopen" && (approval.reason?.trim().length ?? 0) < 3) {
          throw new PayrollPeriodConflict("The approving admin must provide a reopening reason.");
        }
        const outcome = intent === "close"
          ? await closePayrollPeriodInTransaction(tx, periodId, approval.approvedById, approval.expectedUpdatedAt)
          : await reopenPayrollPeriodInTransaction(tx, periodId, approval.expectedUpdatedAt);
        if (!outcome.ok) throw new PayrollPeriodConflict(outcome.error);
        await tx.auditLog.create({
          data: {
            actorEmail: "service:hermes",
            action: `hermes.${scope}`,
            resource: target,
            diff: { ...context, status: 200, approvalId, approvedById: approval.approvedById },
          },
        });
      });
    } catch (error) {
      if (!(error instanceof PayrollPeriodConflict)) throw error;
      return {
        response: Response.json({ error: error.message }, { status: 409 }),
        target,
        metadata: { approvalId },
      };
    }
    try {
      revalidatePath("/admin/payroll");
      revalidatePath(`/admin/payroll/${periodId}`);
    } catch {
      console.error("[hermes] payroll cache invalidation failed", { requestId: context.requestId });
    }
    return { response: Response.json({ periodId, closed: intent === "close" }), target, auditPersisted: true };
  });
}
