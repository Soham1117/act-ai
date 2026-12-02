import { z } from "zod";
import { departmentSchema } from "@/server/employee-catalog";

const id = z.string().regex(/^[A-Za-z0-9_-]{1,80}$/);
const dateOnly = z.string().regex(/^\d{4}-\d{2}-\d{2}$/);

export const departmentCreateInput = z.strictObject({
  name: z.string().max(120), code: z.string().max(8).nullable().optional(), description: z.string().max(500).nullable().optional(),
}).pipe(departmentSchema);
export const departmentUpdateInput = z.strictObject({
  id, expectedUpdatedAt: z.iso.datetime(),
  name: z.string().max(120), code: z.string().max(8).nullable().optional(), description: z.string().max(500).nullable().optional(),
});
export const departmentDeleteInput = z.strictObject({ id });

const jobCodeFields = {
  code: z.string().max(20), title: z.string().max(100), description: z.string().max(500).nullable().optional(),
  isDefault: z.boolean().default(false), departmentId: id.nullable().optional(),
};
export const jobCodeCreateInput = z.strictObject({ ...jobCodeFields, isActive: z.boolean().default(true) });
export const jobCodeUpdateInput = z.strictObject({ id, expectedUpdatedAt: z.iso.datetime(), ...jobCodeFields });
export const jobCodeActivateInput = z.strictObject({ id, expectedUpdatedAt: z.iso.datetime() });
export const jobCodeDeactivateInput = z.strictObject({ id });
export const jobCodeDeleteInput = z.strictObject({ id });
export const jobCodeAssignInput = z.strictObject({ jobCodeId: id, employeeId: id, isPrimary: z.boolean().default(false) });
export const jobCodeUnassignInput = z.strictObject({ assignmentId: id });

const employeeStatusFields = {
  employeeId: id,
  status: z.enum(["ACTIVE", "ON_LEAVE", "INACTIVE", "TERMINATED"]),
  terminationDate: dateOnly.optional(),
  reason: z.string().trim().max(500).optional(),
};
const terminationOnly = (v: { status: string; terminationDate?: string; reason?: string }) =>
  v.status === "TERMINATED" || (v.terminationDate === undefined && v.reason === undefined);
const terminationMessage = { message: "terminationDate and reason apply only to TERMINATED" };
export const employeeStatusInput = z.strictObject(employeeStatusFields).refine(terminationOnly, terminationMessage);
export const employeeStatusBody = z.strictObject({ ...employeeStatusFields, approvalId: z.uuid() }).refine(terminationOnly, terminationMessage);
export const employeeRoleInput = z.strictObject({ employeeId: id, role: z.enum(["ADMIN", "EMPLOYEE"]) });
export const employeeHireApproveInput = z.strictObject({ employeeId: id });

const contractWorkerStatusFields = {
  workerId: id,
  status: z.enum(["ACTIVE", "INACTIVE", "ENDED"]),
  endDate: dateOnly.optional(),
};
const endDateRule = (v: { status: string; endDate?: string }) => v.endDate === undefined || v.status !== "INACTIVE";
const endDateMessage = { message: "endDate does not apply to INACTIVE" };
export const contractWorkerStatusInput = z.strictObject(contractWorkerStatusFields).refine(endDateRule, endDateMessage);
export const contractWorkerStatusBody = z.strictObject({ ...contractWorkerStatusFields, approvalId: z.uuid() }).refine(endDateRule, endDateMessage);
