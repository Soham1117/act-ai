import type { Prisma } from "@prisma/client";
import { fail, ok } from "@/lib/action-result";

export async function reopenPayrollPeriodInTransaction(tx: Prisma.TransactionClient, id: string, expectedUpdatedAt?: Date) {
  await tx.$queryRaw`SELECT id FROM "PayrollCalendar" WHERE id = ${id} FOR UPDATE`;
  const period = await tx.payrollCalendar.findUnique({
    where: { id }, select: { title: true, closedAt: true, updatedAt: true },
  });
  if (!period) return fail("That pay period no longer exists. Refresh the page.");
  if (!period.closedAt) return fail("This pay period is not closed.");
  if (expectedUpdatedAt && period.updatedAt.getTime() !== expectedUpdatedAt.getTime()) {
    return fail("This pay period changed after approval.");
  }
  await tx.payrollCalendar.update({ where: { id }, data: { closedAt: null, closedById: null } });
  return ok({ title: period.title, closedAt: period.closedAt });
}
