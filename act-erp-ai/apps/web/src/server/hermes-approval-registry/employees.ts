import type { HermesApprovalDefinition } from "@/server/hermes-approval-types";
import { departmentDeleteBlocker, jobCodeDeleteBlocker } from "@/server/employee-catalog";
import { contractStatusAction } from "@/server/contract-worker-status";
import {
  contractWorkerStatusInput, departmentDeleteInput, employeeHireApproveInput, employeeRoleInput, employeeStatusInput,
  jobCodeDeactivateInput, jobCodeDeleteInput, jobCodeUnassignInput,
} from "@/server/hermes-employees-schemas";

function def<I>(d: HermesApprovalDefinition<I>) {
  return d;
}

const departmentDelete = def({
  operation: "departments:delete", resourceType: "Department", intent: "delete", label: "Delete a department", reason: "audit",
  input: departmentDeleteInput,
  async currentRevision(tx, id, input) {
    if (input.id !== id) return null;
    const dept = await tx.department.findUnique({ where: { id }, select: { updatedAt: true } });
    return dept && !await departmentDeleteBlocker(tx, id) ? { revision: dept.updatedAt } : null;
  },
  async describe(tx, id) {
    const dept = await tx.department.findUnique({ where: { id }, select: { name: true } });
    return `Delete department ${dept?.name ?? id}`;
  },
});

const jobCodeDeactivate = def({
  operation: "job-codes:deactivate", resourceType: "JobCode", intent: "deactivate", label: "Deactivate a job code", reason: "audit",
  input: jobCodeDeactivateInput,
  async currentRevision(tx, id, input) {
    if (input.id !== id) return null;
    const jc = await tx.jobCode.findUnique({ where: { id }, select: { updatedAt: true, isActive: true } });
    return jc?.isActive ? { revision: jc.updatedAt } : null;
  },
  async describe(tx, id) {
    const jc = await tx.jobCode.findUnique({ where: { id }, select: { code: true } });
    return `Deactivate job code ${jc?.code ?? id}`;
  },
});

const jobCodeDelete = def({
  operation: "job-codes:delete", resourceType: "JobCode", intent: "delete", label: "Delete a job code", reason: "audit",
  input: jobCodeDeleteInput,
  async currentRevision(tx, id, input) {
    if (input.id !== id) return null;
    const jc = await tx.jobCode.findUnique({ where: { id }, select: { updatedAt: true, code: true } });
    return jc && !await jobCodeDeleteBlocker(tx, id, jc.code) ? { revision: jc.updatedAt } : null;
  },
  async describe(tx, id) {
    const jc = await tx.jobCode.findUnique({ where: { id }, select: { code: true } });
    return `Delete job code ${jc?.code ?? id}`;
  },
});

const jobCodeUnassign = def({
  operation: "job-code-assignments:remove", resourceType: "JobCodeAssignment", intent: "remove", label: "Remove an employee's job code assignment", reason: "audit",
  input: jobCodeUnassignInput,
  async currentRevision(tx, id, input) {
    if (input.assignmentId !== id) return null;
    return await tx.jobCodeAssignment.findUnique({ where: { id }, select: { id: true } }) ? { revision: null } : null;
  },
  async describe(tx, id) {
    const a = await tx.jobCodeAssignment.findUnique({ where: { id }, select: { jobCode: { select: { code: true } }, employee: { select: { name: true } } } });
    return a ? `Remove job code ${a.jobCode.code} from ${a.employee.name}` : `Remove job code assignment ${id}`;
  },
});

const employeeStatus = def({
  operation: "employee-status:change", resourceType: "Employee", intent: "status", label: "Change an employee's employment status", reason: "audit",
  input: employeeStatusInput,
  async currentRevision(tx, id, input) {
    if (input.employeeId !== id) return null;
    const emp = await tx.employee.findUnique({ where: { id }, select: { updatedAt: true, employmentStatus: true } });
    if (!emp || emp.employmentStatus === input.status) return null;
    return { revision: emp.updatedAt };
  },
  async describe(tx, id, input) {
    const emp = await tx.employee.findUnique({ where: { id }, select: { name: true, employmentStatus: true } });
    return `Change ${emp?.name ?? id} from ${emp?.employmentStatus ?? "?"} to ${input.status}`;
  },
});

const employeeRole = def({
  operation: "employee-role:change", resourceType: "Employee", intent: "role", label: "Change an employee's admin role", reason: "audit",
  input: employeeRoleInput,
  async currentRevision(tx, id, input) {
    if (input.employeeId !== id) return null;
    const emp = await tx.employee.findUnique({ where: { id }, select: { updatedAt: true, user: { select: { role: true } } } });
    return emp && emp.user.role !== input.role ? { revision: emp.updatedAt } : null;
  },
  async describe(tx, id, input) {
    const emp = await tx.employee.findUnique({ where: { id }, select: { name: true } });
    return `Set ${emp?.name ?? id} role to ${input.role}`;
  },
});

const employeeHireApprove = def({
  operation: "employee-hire:approve", resourceType: "Employee", intent: "approve-hire", label: "Approve a pending hire", reason: "audit",
  input: employeeHireApproveInput,
  async currentRevision(tx, id, input) {
    if (input.employeeId !== id) return null;
    const emp = await tx.employee.findUnique({ where: { id }, select: { updatedAt: true, employmentStatus: true } });
    return emp?.employmentStatus === "PENDING_REVIEW" ? { revision: emp.updatedAt } : null;
  },
  async describe(tx, id) {
    const emp = await tx.employee.findUnique({ where: { id }, select: { name: true } });
    return `Approve pending hire ${emp?.name ?? id}`;
  },
});

const contractWorkerStatus = def({
  operation: "contract-worker-status:change", resourceType: "ContractWorker", intent: "status", label: "Change a contract worker's status", reason: "audit",
  input: contractWorkerStatusInput,
  async currentRevision(tx, id, input) {
    if (input.workerId !== id) return null;
    const worker = await tx.contractWorker.findUnique({ where: { id }, select: { updatedAt: true, status: true } });
    if (!worker || (!contractStatusAction(worker.status, input.status) && input.status !== "ENDED")) return null;
    return { revision: worker.updatedAt };
  },
  async describe(tx, id, input) {
    const worker = await tx.contractWorker.findUnique({ where: { id }, select: { workerId: true, status: true } });
    return `Change contract worker ${worker?.workerId ?? id} from ${worker?.status ?? "?"} to ${input.status}`;
  },
});

// Approval-gated Hermes operations owned by the employees domain.
// eslint-disable-next-line @typescript-eslint/no-explicit-any
export const employeesApprovals: HermesApprovalDefinition<any>[] = [
  departmentDelete, jobCodeDeactivate, jobCodeDelete, jobCodeUnassign, employeeStatus, employeeRole, employeeHireApprove, contractWorkerStatus,
];
