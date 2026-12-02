"use server";

import { revalidatePath } from "next/cache";
import { z } from "zod";
import { db } from "@/lib/db";
import { requireAdmin } from "@/lib/auth";
import { audit } from "@/lib/audit";
import { ok, fail, failFromUnknown, type ActionResult } from "@/lib/action-result";
import {
  DEFAULT_MUST_BE_ACTIVE, JOB_CODE_GONE, assignJobCodeInTx, createJobCodeInTx, jobCodeDeleteBlocker,
  jobCodeSchema, setJobCodeActiveInTx, unassignJobCodeInTx, updateJobCodeInTx,
} from "@/server/employee-catalog";

const schema = jobCodeSchema;
const GONE = JOB_CODE_GONE;

export async function createJobCode(
  input: z.input<typeof schema>,
): Promise<ActionResult<{ id: string }>> {
  await requireAdmin();
  try {
    const data = schema.parse(input);
    if (data.isDefault && !data.isActive) return fail(DEFAULT_MUST_BE_ACTIVE);
    const jc = await db.$transaction((tx) => createJobCodeInTx(tx, data));
    await audit({
      action: "job_code.create",
      resource: `JobCode:${jc.id}`,
      diff: { code: data.code, title: data.title, isDefault: data.isDefault },
    });
    revalidatePath("/admin/job-codes");
    return ok({ id: jc.id });
  } catch (err) {
    return failFromUnknown(err);
  }
}

export async function updateJobCode(
  id: string,
  input: z.input<typeof schema>,
): Promise<ActionResult<{ id: string }>> {
  await requireAdmin();
  try {
    const data = schema.parse(input);
    if (data.isDefault && !data.isActive) return fail(DEFAULT_MUST_BE_ACTIVE);
    const before = await db.jobCode.findUnique({ where: { id } });
    if (!before) return fail(GONE);
    const jc = await db.$transaction((tx) => updateJobCodeInTx(tx, id, data));
    const changed = <T,>(a: T, b: T) => (a === b ? undefined : { from: a, to: b });
    await audit({
      action: "job_code.update",
      resource: `JobCode:${id}`,
      diff: {
        code: changed(before.code, data.code),
        title: changed(before.title, data.title),
        rate: changed(before.rate, data.rate),
        isActive: changed(before.isActive, data.isActive),
        isDefault: changed(before.isDefault, data.isDefault),
      },
    });
    revalidatePath("/admin/job-codes");
    revalidatePath(`/admin/job-codes/${id}`);
    return ok({ id: jc.id });
  } catch (err) {
    return failFromUnknown(err);
  }
}

export async function toggleJobCodeActive(
  id: string,
): Promise<ActionResult<{ id: string; isActive: boolean }>> {
  await requireAdmin();
  try {
    const current = await db.jobCode.findUnique({ where: { id } });
    if (!current) return fail(GONE);
    // A deactivated code cannot stay the default (punches would use a dead code).
    const { updated, clearDefault } = await setJobCodeActiveInTx(db, current, !current.isActive);
    await audit({
      action: "job_code.toggle_active",
      resource: `JobCode:${id}`,
      diff: {
        code: updated.code,
        isActive: updated.isActive,
        ...(clearDefault ? { isDefault: { from: true, to: false } } : {}),
      },
    });
    revalidatePath("/admin/job-codes");
    return ok({ id: updated.id, isActive: updated.isActive });
  } catch (err) {
    return failFromUnknown(err);
  }
}

export async function deleteJobCode(id: string): Promise<ActionResult> {
  await requireAdmin();
  try {
    const jc = await db.jobCode.findUnique({ where: { id }, select: { code: true } });
    if (!jc) return fail(GONE);
    const blocker = await jobCodeDeleteBlocker(db, id, jc.code);
    if (blocker) return fail(blocker);
    await db.jobCode.delete({ where: { id } });
    await audit({ action: "job_code.delete", resource: `JobCode:${id}`, diff: { code: jc.code } });
    revalidatePath("/admin/job-codes");
    return ok();
  } catch (err) {
    return failFromUnknown(err);
  }
}

export async function assignJobCode(
  jobCodeId: string,
  employeeId: string,
  isPrimary = false,
  assignedRate?: string,
  notes?: string,
): Promise<ActionResult<{ id: string }>> {
  await requireAdmin();
  try {
    const [jc, emp] = await Promise.all([
      db.jobCode.findUnique({ where: { id: jobCodeId }, select: { code: true } }),
      db.employee.findUnique({ where: { id: employeeId }, select: { name: true } }),
    ]);
    if (!jc) return fail(GONE);
    if (!emp) return fail("That employee was not found. Refresh the page and try again.");

    const assignment = await db.$transaction((tx) =>
      assignJobCodeInTx(tx, {
        jobCodeId,
        employeeId,
        isPrimary,
        create: { assignedRate: assignedRate ?? "NA", notes: notes ?? null },
        update: { assignedRate: assignedRate ?? "NA", notes: notes ?? null },
      }),
    );
    await audit({
      action: "job_code.assign",
      resource: `Employee:${employeeId}`,
      diff: { jobCode: jc.code, isPrimary, assignedRate: assignedRate ?? "NA" },
    });
    revalidatePath(`/admin/employees/${employeeId}`);
    revalidatePath("/admin/job-codes");
    revalidatePath(`/admin/job-codes/${jobCodeId}`);
    return ok({ id: assignment.id });
  } catch (err) {
    return failFromUnknown(err);
  }
}

export async function unassignJobCode(
  jobCodeId: string,
  employeeId: string,
): Promise<ActionResult> {
  await requireAdmin();
  try {
    await db.$transaction((tx) => unassignJobCodeInTx(tx, jobCodeId, employeeId));
    await audit({
      action: "job_code.unassign",
      resource: `Employee:${employeeId}`,
      diff: { jobCodeId },
    });
    revalidatePath(`/admin/employees/${employeeId}`);
    revalidatePath("/admin/job-codes");
    revalidatePath(`/admin/job-codes/${jobCodeId}`);
    return ok();
  } catch (err) {
    return failFromUnknown(err);
  }
}
