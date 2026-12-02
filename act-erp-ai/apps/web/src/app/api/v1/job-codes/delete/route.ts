import { z } from "zod";
import { jobCodeDeleteBlocker } from "@/server/employee-catalog";
import { assertRevision, hermesApprovedWrite, HermesWriteError } from "@/server/hermes-employees-write";
import { jobCodeDeleteInput } from "@/server/hermes-employees-schemas";
import { hermesReporting } from "@/server/hermes-reporting";

export function POST(request: Request) {
  return hermesReporting(request, "job-codes:delete", (context) =>
    hermesApprovedWrite(request, context, {
      scope: "job-codes:delete", resourceType: "JobCode", intent: "delete",
      schema: jobCodeDeleteInput.extend({ approvalId: z.uuid() }),
      targetId: (input) => input.id,
      paths: (input) => ["/admin/job-codes", `/admin/job-codes/${input.id}`],
      async run(tx, { id }, approval) {
        const jc = await tx.jobCode.findUnique({ where: { id }, select: { code: true, updatedAt: true } });
        if (!jc) throw new HermesWriteError("That job code no longer exists.", 404);
        assertRevision(approval.expectedUpdatedAt, jc.updatedAt, "job code");
        const blocker = await jobCodeDeleteBlocker(tx, id, jc.code);
        if (blocker) throw new HermesWriteError(blocker);
        await tx.jobCode.delete({ where: { id } });
        return { body: { id, deleted: true }, target: `JobCode:${id}`, audit: { code: jc.code } };
      },
    }));
}
