import { z } from "zod";
import { lockEmployee } from "@/server/employee-status";
import { assertRevision, hermesApprovedWrite, HermesWriteError, notifyInTx } from "@/server/hermes-employees-write";
import { employeeHireApproveInput } from "@/server/hermes-employees-schemas";
import { hermesReporting } from "@/server/hermes-reporting";

export function POST(request: Request) {
  return hermesReporting(request, "employee-hire:approve", (context) =>
    hermesApprovedWrite(request, context, {
      scope: "employee-hire:approve", resourceType: "Employee", intent: "approve-hire",
      schema: employeeHireApproveInput.extend({ approvalId: z.uuid() }),
      targetId: (input) => input.employeeId,
      paths: (input) => ["/admin/employees", "/admin/onboarding", `/admin/employees/${input.employeeId}`],
      async run(tx, { employeeId }, approval) {
        await lockEmployee(tx, employeeId);
        const emp = await tx.employee.findUnique({ where: { id: employeeId }, select: { updatedAt: true } });
        if (!emp) throw new HermesWriteError("That employee was not found.", 404);
        assertRevision(approval.expectedUpdatedAt, emp.updatedAt, "employee");
        // Atomic claim so a stale request cannot resurrect a terminated hire.
        const res = await tx.employee.updateMany({
          where: { id: employeeId, employmentStatus: "PENDING_REVIEW" },
          data: { employmentStatus: "ACTIVE" },
        });
        if (res.count === 0) throw new HermesWriteError("This hire is no longer awaiting review.");
        await notifyInTx(tx, employeeId, {
          translationKey: "notificationTemplates.accountApproved",
          translationParams: {},
          type: "SYSTEM",
          title: "Your account was approved",
          message: "Welcome aboard. Your account is now fully active.",
        });
        return { body: { employeeId, status: "ACTIVE" }, target: `Employee:${employeeId}`, audit: { from: "PENDING_REVIEW", to: "ACTIVE" } };
      },
    }));
}
