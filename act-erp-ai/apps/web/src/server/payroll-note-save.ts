import type { Prisma } from "@prisma/client";
import { fail, ok } from "@/lib/action-result";

/**
 * An empty note removes it. `expectedUpdatedAt` is optional: a Date must match the current note,
 * null means no note may exist yet, and undefined skips the check.
 */
export async function savePayrollNoteInTransaction(
  tx: Prisma.TransactionClient,
  input: { periodId: string; employeeId: string; note: string; actorId: string | null; expectedUpdatedAt?: Date | null },
) {
  const { periodId, employeeId, note, actorId, expectedUpdatedAt } = input;
  const period = await tx.payrollCalendar.findUnique({
    where: { id: periodId },
    select: { payPeriodStart: true, payPeriodEnd: true },
  });
  if (!period) return fail("That pay period no longer exists.");
  const key = { employeeId, periodStart: period.payPeriodStart, periodEnd: period.payPeriodEnd };
  if (expectedUpdatedAt !== undefined) {
    const current = await tx.payrollPeriodNote.findUnique({
      where: { employeeId_periodStart_periodEnd: key },
      select: { updatedAt: true },
    });
    if ((current?.updatedAt.getTime() ?? null) !== (expectedUpdatedAt?.getTime() ?? null)) {
      return fail("This note changed. Reload it and try again.");
    }
  }
  if (!note) {
    await tx.payrollPeriodNote.deleteMany({ where: key });
    return ok({ updatedAt: null as Date | null });
  }
  const saved = await tx.payrollPeriodNote.upsert({
    where: { employeeId_periodStart_periodEnd: key },
    create: { ...key, note, updatedById: actorId },
    update: { note, updatedById: actorId },
    select: { updatedAt: true },
  });
  return ok({ updatedAt: saved.updatedAt as Date | null });
}
