import type { Prisma } from "@prisma/client";
import { fail, ok } from "@/lib/action-result";
import { derivePeriodStatus, validatePeriodDates } from "@/lib/payroll-period";

export type PayrollPeriodData = {
  title: string;
  payPeriodStart: string;
  payPeriodEnd: string;
  payDate: string;
  notes?: string;
};

const day = (value: string) => new Date(`${value}T00:00:00.000Z`);
const iso = (value: Date) => value.toISOString().slice(0, 10);

/** The calendar lock serializes every writer so overlap checks cannot race. Call inside a transaction. */
const lockCalendar = (tx: Prisma.TransactionClient) =>
  tx.$executeRaw`SELECT pg_advisory_xact_lock(hashtext('payroll-calendar-period-writes'))`;

export async function createPayrollPeriodInTransaction(tx: Prisma.TransactionClient, data: PayrollPeriodData, createdById: string) {
  const check = validatePeriodDates(data.payPeriodStart, data.payPeriodEnd, data.payDate);
  if (!check.ok) return fail(check.error);
  const start = day(data.payPeriodStart);
  const end = day(data.payPeriodEnd);
  await lockCalendar(tx);
  const overlap = await tx.payrollCalendar.findFirst({
    where: { payPeriodStart: { lte: end }, payPeriodEnd: { gte: start } },
    select: { title: true, payPeriodStart: true, payPeriodEnd: true },
  });
  if (overlap) {
    return fail(`This period overlaps "${overlap.title}" (${iso(overlap.payPeriodStart)} to ${iso(overlap.payPeriodEnd)}). Choose dates after that period ends, or edit the existing period.`);
  }
  const created = await tx.payrollCalendar.create({
    data: {
      title: data.title,
      payPeriodStart: start,
      payPeriodEnd: end,
      payDate: day(data.payDate),
      status: derivePeriodStatus(start, end),
      notes: data.notes || null,
      createdById,
    },
  });
  return ok({ id: created.id });
}

export async function updatePayrollPeriodInTransaction(
  tx: Prisma.TransactionClient,
  id: string,
  data: PayrollPeriodData,
  expectedUpdatedAt?: Date,
) {
  const check = validatePeriodDates(data.payPeriodStart, data.payPeriodEnd, data.payDate);
  if (!check.ok) return fail(check.error);
  const start = day(data.payPeriodStart);
  const end = day(data.payPeriodEnd);
  await lockCalendar(tx);
  const existing = await tx.payrollCalendar.findUnique({ where: { id }, select: { id: true, closedAt: true, updatedAt: true } });
  if (!existing) return fail("That pay period no longer exists. Refresh the page and try again.");
  if (existing.closedAt) return fail("This pay period is closed. Reopen it before editing it.");
  if (expectedUpdatedAt && existing.updatedAt.getTime() !== expectedUpdatedAt.getTime()) {
    return fail("This pay period changed after approval.");
  }
  const overlap = await tx.payrollCalendar.findFirst({
    where: { id: { not: id }, payPeriodStart: { lte: end }, payPeriodEnd: { gte: start } },
    select: { title: true, payPeriodStart: true, payPeriodEnd: true },
  });
  if (overlap) {
    return fail(`This period overlaps "${overlap.title}" (${iso(overlap.payPeriodStart)} to ${iso(overlap.payPeriodEnd)}). Choose non-overlapping dates, or edit the other period first.`);
  }
  await tx.payrollCalendar.update({
    where: { id },
    data: {
      title: data.title,
      payPeriodStart: start,
      payPeriodEnd: end,
      payDate: day(data.payDate),
      status: derivePeriodStatus(start, end),
      notes: data.notes || null,
    },
  });
  return ok({ id });
}

export async function deletePayrollPeriodInTransaction(tx: Prisma.TransactionClient, id: string, expectedUpdatedAt?: Date) {
  const existing = await tx.payrollCalendar.findUnique({ where: { id } });
  if (!existing) return fail("That pay period was already deleted. Refresh the page.", "errors.payroll.thatPayPeriodWasAlreadyDeleted_910de");
  if (existing.closedAt) return fail("This pay period is closed. Reopen it before deleting it.");
  if (expectedUpdatedAt && existing.updatedAt.getTime() !== expectedUpdatedAt.getTime()) {
    return fail("This pay period changed after approval.");
  }
  await tx.payrollCalendar.delete({ where: { id } });
  return ok({ title: existing.title });
}
