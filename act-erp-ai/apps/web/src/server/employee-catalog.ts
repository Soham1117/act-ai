/**
 * Department and job-code business rules shared by the admin UI actions and the Hermes API.
 * Not a "use server" module: callers must authenticate first.
 */
import type { Prisma } from "@prisma/client";
import { z } from "zod";

export type CatalogDb = Prisma.TransactionClient;

// Blank code/description must become null: `code` is unique, so two "" values would collide.
const blankToNull = (v: string | null | undefined) => {
  const t = v?.trim();
  return t ? t : null;
};

export const departmentSchema = z.object({
  name: z.string().trim().min(2),
  code: z
    .string()
    .max(8)
    .optional()
    .nullable()
    .transform((v) => blankToNull(v)?.toUpperCase() ?? null),
  description: z
    .string()
    .optional()
    .nullable()
    .transform((v) => blankToNull(v)),
});

export const jobCodeSchema = z.object({
  code: z.string().trim().min(2).max(20).transform((v) => v.toUpperCase()),
  title: z.string().trim().min(2).max(100),
  description: z
    .string()
    .max(500)
    .optional()
    .nullable()
    .transform((v) => v?.trim() || null),
  rate: z.string().default("NA"),
  isActive: z.boolean().default(true),
  isDefault: z.boolean().default(false),
  departmentId: z.string().optional().nullable(),
});

export const JOB_CODE_GONE = "That job code no longer exists. Refresh the page and try again.";
export const DEFAULT_MUST_BE_ACTIVE =
  "The default job code must be active. Turn on Active, or pick a different default.";

/** A reason the department cannot be deleted, or null when it can. */
export async function departmentDeleteBlocker(client: CatalogDb, id: string): Promise<string | null> {
  const headcount = await client.employee.count({ where: { departmentId: id } });
  if (headcount > 0) {
    return `Cannot delete this department: ${headcount} employee(s) are still assigned. Reassign them first, then try again.`;
  }
  const pendingInvites = await client.onboardingInvite.count({
    where: { departmentId: id, status: "PENDING", expiresAt: { gt: new Date() } },
  });
  if (pendingInvites > 0) {
    return `Cannot delete this department: ${pendingInvites} open onboarding invite(s) use it. Revoke them first.`;
  }
  return null;
}

/** A reason the job code cannot be deleted, or null when it can. */
export async function jobCodeDeleteBlocker(client: CatalogDb, id: string, code: string): Promise<string | null> {
  const [assignments, primaries, workers, templates] = await Promise.all([
    client.jobCodeAssignment.count({ where: { jobCodeId: id } }),
    client.employee.count({ where: { primaryJobCodeId: id } }),
    // Contract workers and schedule templates store the code text, not the id.
    client.contractWorker.count({ where: { jobCode: code } }),
    client.scheduleTemplate.count({ where: { jobCode: code } }),
  ]);
  if (assignments > 0 || primaries > 0) {
    return `Cannot delete: ${Math.max(assignments, primaries)} employee(s) are still assigned to this job code. Toggle it inactive instead, or unassign them first.`;
  }
  if (workers > 0 || templates > 0) {
    const what = [
      workers > 0 ? `${workers} contract worker(s)` : null,
      templates > 0 ? `${templates} schedule template(s)` : null,
    ]
      .filter(Boolean)
      .join(" and ");
    return `Cannot delete: ${what} still use this job code. Toggle it inactive instead, or change them first.`;
  }
  return null;
}

/** Create a job code, making it the only default when requested. */
export async function createJobCodeInTx(tx: CatalogDb, data: z.output<typeof jobCodeSchema>) {
  if (data.isDefault) {
    await tx.jobCode.updateMany({ where: { isDefault: true }, data: { isDefault: false } });
  }
  return tx.jobCode.create({ data: { ...data, departmentId: data.departmentId || null } });
}

/** Update a job code, making it the only default when requested. */
export async function updateJobCodeInTx(tx: CatalogDb, id: string, data: z.output<typeof jobCodeSchema>) {
  if (data.isDefault) {
    await tx.jobCode.updateMany({ where: { isDefault: true, NOT: { id } }, data: { isDefault: false } });
  }
  return tx.jobCode.update({ where: { id }, data: { ...data, departmentId: data.departmentId || null } });
}

/** Set a job code's active flag; a deactivated code cannot stay the default. */
export async function setJobCodeActiveInTx(tx: CatalogDb, current: { id: string; isActive: boolean; isDefault: boolean }, isActive: boolean) {
  const clearDefault = current.isActive && current.isDefault && !isActive;
  const updated = await tx.jobCode.update({
    where: { id: current.id },
    data: { isActive, ...(clearDefault ? { isDefault: false } : {}) },
  });
  return { updated, clearDefault };
}

/**
 * Assign a job code to an employee in one transaction so the assignment flag and
 * Employee.primaryJobCodeId can never disagree, and only one assignment is primary.
 */
export async function assignJobCodeInTx(
  tx: CatalogDb,
  a: {
    jobCodeId: string;
    employeeId: string;
    isPrimary: boolean;
    create: { assignedRate: string; notes: string | null };
    update: { assignedRate?: string; notes?: string | null };
  },
) {
  const { jobCodeId, employeeId, isPrimary } = a;
  const assignment = await tx.jobCodeAssignment.upsert({
    where: { jobCodeId_employeeId: { jobCodeId, employeeId } },
    create: { jobCodeId, employeeId, isPrimary, ...a.create },
    update: { isPrimary, ...a.update },
  });
  if (isPrimary) {
    await tx.jobCodeAssignment.updateMany({ where: { employeeId, NOT: { jobCodeId } }, data: { isPrimary: false } });
    await tx.employee.update({ where: { id: employeeId }, data: { primaryJobCodeId: jobCodeId } });
  } else {
    await tx.employee.updateMany({ where: { id: employeeId, primaryJobCodeId: jobCodeId }, data: { primaryJobCodeId: null } });
  }
  return assignment;
}

export async function unassignJobCodeInTx(tx: CatalogDb, jobCodeId: string, employeeId: string) {
  await tx.jobCodeAssignment.delete({ where: { jobCodeId_employeeId: { jobCodeId, employeeId } } });
  await tx.employee.updateMany({ where: { id: employeeId, primaryJobCodeId: jobCodeId }, data: { primaryJobCodeId: null } });
}
