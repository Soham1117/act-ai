import { z } from "zod";
import { changeUserRoleInTx, lockEmployee } from "@/server/employee-status";
import { assertRevision, hermesApprovedWrite, HermesWriteError, notifyInTx } from "@/server/hermes-employees-write";
import { employeeRoleInput } from "@/server/hermes-employees-schemas";
import { hermesReporting } from "@/server/hermes-reporting";

export function POST(request: Request) {
  return hermesReporting(request, "employee-role:change", (context) =>
    hermesApprovedWrite(request, context, {
      scope: "employee-role:change", resourceType: "Employee", intent: "role",
      schema: employeeRoleInput.extend({ approvalId: z.uuid() }),
      targetId: (input) => input.employeeId,
      paths: (input) => ["/admin/employees", `/admin/employees/${input.employeeId}`],
      async run(tx, { employeeId, role }, approval) {
        await lockEmployee(tx, employeeId);
        const emp = await tx.employee.findUnique({ where: { id: employeeId }, select: { updatedAt: true } });
        if (!emp) throw new HermesWriteError("That employee was not found.", 404);
        assertRevision(approval.expectedUpdatedAt, emp.updatedAt, "employee");
        const result = await changeUserRoleInTx(tx, { employeeId, role, actorUserId: null });
        if ("error" in result) throw new HermesWriteError(result.error);
        if (!result.changed) throw new HermesWriteError("The employee already has that role.");
        await notifyInTx(tx, employeeId, result.notice);
        return { body: { employeeId, role }, target: `Employee:${employeeId}`, audit: { from: result.from, to: role } };
      },
    }));
}
