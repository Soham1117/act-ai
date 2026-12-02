import { z } from "zod";
import { setJobCodeActiveInTx } from "@/server/employee-catalog";
import { assertRevision, hermesApprovedWrite, HermesWriteError } from "@/server/hermes-employees-write";
import { jobCodeDeactivateInput } from "@/server/hermes-employees-schemas";
import { hermesReporting } from "@/server/hermes-reporting";

export function POST(request: Request) {
  return hermesReporting(request, "job-codes:deactivate", (context) =>
    hermesApprovedWrite(request, context, {
      scope: "job-codes:deactivate", resourceType: "JobCode", intent: "deactivate",
      schema: jobCodeDeactivateInput.extend({ approvalId: z.uuid() }),
      targetId: (input) => input.id,
      paths: (input) => ["/admin/job-codes", `/admin/job-codes/${input.id}`],
      async run(tx, { id }, approval) {
        const jc = await tx.jobCode.findUnique({ where: { id } });
        if (!jc) throw new HermesWriteError("That job code no longer exists.", 404);
        assertRevision(approval.expectedUpdatedAt, jc.updatedAt, "job code");
        if (!jc.isActive) throw new HermesWriteError("That job code is already inactive.");
        const { updated, clearDefault } = await setJobCodeActiveInTx(tx, jc, false);
        return {
          body: { id, isActive: false, updatedAt: updated.updatedAt },
          target: `JobCode:${id}`,
          audit: { code: jc.code, isActive: false, ...(clearDefault ? { isDefault: { from: true, to: false } } : {}) },
        };
      },
    }));
}
