import { applyEmployeeActiveInTx, applyEmploymentStatusInTx, lockEmployee } from "@/server/employee-status";
import { assertRevision, hermesApprovedWrite, HermesWriteError, notifyInTx } from "@/server/hermes-employees-write";
import { employeeStatusBody } from "@/server/hermes-employees-schemas";
import { hermesReporting } from "@/server/hermes-reporting";

export function POST(request: Request) {
  return hermesReporting(request, "employee-status:change", (context) =>
    hermesApprovedWrite(request, context, {
      scope: "employee-status:change", resourceType: "Employee", intent: "status",
      schema: employeeStatusBody,
      targetId: (input) => input.employeeId,
      paths: (input) => ["/admin/employees", `/admin/employees/${input.employeeId}`],
      async run(tx, input, approval) {
        const { employeeId, status } = input;
        await lockEmployee(tx, employeeId);
        const emp = await tx.employee.findUnique({ where: { id: employeeId }, select: { updatedAt: true } });
        if (!emp) throw new HermesWriteError("That employee was not found.", 404);
        assertRevision(approval.expectedUpdatedAt, emp.updatedAt, "employee");

        const target = `Employee:${employeeId}`;
        if (status === "INACTIVE") {
          const result = await applyEmployeeActiveInTx(tx, {
            employeeId, active: false, actorUserId: null, editorId: approval.approvedById,
          });
          if ("error" in result) throw new HermesWriteError(result.error);
          if (!result.changed) throw new HermesWriteError("The employee already has that status.");
          return {
            body: { employeeId, status, closedOpenEntries: result.closedIds.length },
            target,
            audit: { from: result.employee.employmentStatus, to: status, closedTimeEntryIds: result.closedIds },
          };
        }
        const result = await applyEmploymentStatusInTx(tx, {
          employeeId, status, terminationDate: input.terminationDate, reason: input.reason, actorUserId: null,
        });
        if ("error" in result) throw new HermesWriteError(result.error);
        if (result.unchanged) throw new HermesWriteError("The employee already has that status.");
        if (result.notice) await notifyInTx(tx, employeeId, result.notice);
        return {
          body: { employeeId, status },
          target,
          audit: {
            from: result.from,
            to: status,
            terminationDate: result.terminationDate?.toISOString().slice(0, 10) ?? null,
            reason: result.reason,
          },
        };
      },
    }));
}
