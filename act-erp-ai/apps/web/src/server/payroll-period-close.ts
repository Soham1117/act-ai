import type { Prisma } from "@prisma/client";
import { fail, ok } from "@/lib/action-result";
import { periodState } from "@/lib/payroll-period";
import { loadPeriodCounts } from "@/server/payroll-close";

export async function closePayrollPeriodInTransaction(
  tx: Prisma.TransactionClient,
  id: string,
  approverId: string,
  expectedUpdatedAt?: Date,
) {
  // Match the row locks held by Watch corrections before checking blockers.
  await tx.$queryRaw`SELECT id FROM "PayrollCalendar" WHERE id = ${id} FOR UPDATE`;
  const period = await tx.payrollCalendar.findUnique({ where: { id } });
  if (!period) return fail("That pay period no longer exists. Refresh the page.");
  if (expectedUpdatedAt && period.updatedAt.getTime() !== expectedUpdatedAt.getTime()) return fail("This pay period changed after approval.");
  if (period.closedAt) return fail("This pay period is already closed.");
  const counts = (await loadPeriodCounts([period], tx)).get(id)!;
  const state = periodState({
    start: period.payPeriodStart,
    end: period.payPeriodEnd,
    closedAt: null,
    pending: counts.pending,
    open: counts.open,
  });
  if (state === "UPCOMING" || state === "CURRENT") {
    return fail("This pay period is not over yet. Close it after its last day.");
  }
  if (state === "REVIEW") {
    const parts = [
      counts.pending ? `${counts.pending} ${counts.pending === 1 ? "entry is" : "entries are"} waiting for approval` : "",
      counts.open ? `${counts.open} ${counts.open === 1 ? "person is" : "people are"} still clocked in` : "",
    ].filter(Boolean);
    return fail(`Not ready to close: ${parts.join(" and ")}. Approve or fix them first.`);
  }
  const result = await tx.payrollCalendar.updateMany({
    where: { id, closedAt: null },
    data: { closedAt: new Date(), closedById: approverId },
  });
  if (result.count === 0) return fail("This pay period was just closed by someone else.");
  return ok({ title: period.title });
}
