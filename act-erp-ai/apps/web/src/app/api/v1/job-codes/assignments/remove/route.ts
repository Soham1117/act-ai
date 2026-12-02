import { z } from "zod";
import { unassignJobCodeInTx } from "@/server/employee-catalog";
import { hermesApprovedWrite, HermesWriteError } from "@/server/hermes-employees-write";
import { jobCodeUnassignInput } from "@/server/hermes-employees-schemas";
import { hermesReporting } from "@/server/hermes-reporting";

export function POST(request: Request) {
  return hermesReporting(request, "job-code-assignments:remove", (context) =>
    hermesApprovedWrite(request, context, {
      scope: "job-code-assignments:remove", resourceType: "JobCodeAssignment", intent: "remove",
      schema: jobCodeUnassignInput.extend({ approvalId: z.uuid() }),
      targetId: (input) => input.assignmentId,
      paths: () => ["/admin/job-codes"],
      async run(tx, { assignmentId }) {
        const found = await tx.jobCodeAssignment.findUnique({
          where: { id: assignmentId }, select: { jobCodeId: true, employeeId: true, jobCode: { select: { code: true } } },
        });
        if (!found) throw new HermesWriteError("That assignment no longer exists.", 404);
        await unassignJobCodeInTx(tx, found.jobCodeId, found.employeeId);
        return {
          body: { assignmentId, removed: true },
          target: `Employee:${found.employeeId}`,
          audit: { jobCode: found.jobCode.code, assignmentId },
        };
      },
    }));
}
