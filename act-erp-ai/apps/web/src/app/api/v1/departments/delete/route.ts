import { z } from "zod";
import { departmentDeleteBlocker } from "@/server/employee-catalog";
import { assertRevision, hermesApprovedWrite, HermesWriteError } from "@/server/hermes-employees-write";
import { departmentDeleteInput } from "@/server/hermes-employees-schemas";
import { hermesReporting } from "@/server/hermes-reporting";

export function POST(request: Request) {
  return hermesReporting(request, "departments:delete", (context) =>
    hermesApprovedWrite(request, context, {
      scope: "departments:delete", resourceType: "Department", intent: "delete",
      schema: departmentDeleteInput.extend({ approvalId: z.uuid() }),
      targetId: (input) => input.id,
      paths: (input) => ["/admin/departments", `/admin/departments/${input.id}`],
      async run(tx, { id }, approval) {
        const dept = await tx.department.findUnique({ where: { id }, select: { name: true, updatedAt: true } });
        if (!dept) throw new HermesWriteError("That department no longer exists.", 404);
        assertRevision(approval.expectedUpdatedAt, dept.updatedAt, "department");
        const blocker = await departmentDeleteBlocker(tx, id);
        if (blocker) throw new HermesWriteError(blocker);
        await tx.department.delete({ where: { id } });
        return { body: { id, deleted: true }, target: `Department:${id}`, audit: { name: dept.name } };
      },
    }));
}
