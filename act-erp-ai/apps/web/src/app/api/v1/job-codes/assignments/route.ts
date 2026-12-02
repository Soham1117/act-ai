import { assignJobCodeInTx } from "@/server/employee-catalog";
import { hermesIdempotentWrite, HermesWriteError } from "@/server/hermes-employees-write";
import { jobCodeAssignInput } from "@/server/hermes-employees-schemas";
import { hermesReporting } from "@/server/hermes-reporting";

// An existing assignment keeps its assigned rate and notes; those fields are never read or written here.
export function POST(request: Request) {
  return hermesReporting(request, "job-code-assignments:write", (context) =>
    hermesIdempotentWrite(request, context, {
      scope: "job-code-assignments:write", resourceType: "Employee", schema: jobCodeAssignInput,
      paths: ["/admin/job-codes"],
      async run(tx, { jobCodeId, employeeId, isPrimary }) {
        const [jc, emp] = await Promise.all([
          tx.jobCode.findUnique({ where: { id: jobCodeId }, select: { code: true } }),
          tx.employee.findUnique({ where: { id: employeeId }, select: { id: true } }),
        ]);
        if (!jc) throw new HermesWriteError("That job code no longer exists.", 404);
        if (!emp) throw new HermesWriteError("That employee was not found.", 404);
        const assignment = await assignJobCodeInTx(tx, {
          jobCodeId, employeeId, isPrimary, create: { assignedRate: "NA", notes: null }, update: {},
        });
        return {
          body: { id: assignment.id, jobCodeId, employeeId, isPrimary },
          target: `Employee:${employeeId}`,
          audit: { jobCode: jc.code, isPrimary },
        };
      },
    }));
}
