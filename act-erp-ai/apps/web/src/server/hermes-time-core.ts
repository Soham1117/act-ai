import type { Prisma } from "@prisma/client";
import type { z } from "zod";
import { accessLevelFor } from "@/lib/access";
import { db } from "@/lib/db";
import { formatDateOnly } from "@/lib/format";
import { claimHermesApproval } from "@/server/hermes-approval";
import { hermesReporting } from "@/server/hermes-reporting";
import type { HermesScope } from "@/server/hermes-scopes";
import { readExportInput } from "@/server/reporting-workbook";
import { revalidateTimePages } from "@/server/time-core";

export type Tx = Prisma.TransactionClient;
type Approval = NonNullable<Awaited<ReturnType<typeof claimHermesApproval>>>;

/** A business-rule refusal. Thrown inside the transaction so the approval stays unconsumed; returned as HTTP 409. */
export class TimeConflict extends Error {}

export type Approver = { userId: string; employeeId: string | null };
export type Done = { resource: string; response: Record<string, unknown>; diff: Record<string, unknown> };

/** Read a JSON body of at most 16 KiB, the same cap as POST /api/v1/approval-requests. */
export const readJsonBody = (request: Request) => readExportInput(request, 16_384);

/** The approving admin must still be a full-access admin. Locks the rows like the existing approve/reject route. */
export async function loadApprover(tx: Tx, approvedById: string): Promise<Approver> {
  await tx.$queryRaw`SELECT id FROM "User" WHERE id = ${approvedById}::uuid FOR SHARE`;
  await tx.$queryRaw`SELECT id FROM "Employee" WHERE "userId" = ${approvedById}::uuid FOR SHARE`;
  const user = await tx.user.findUnique({ where: { id: approvedById }, include: { employee: true } });
  if (!user || user.role !== "ADMIN" || accessLevelFor(user) !== "FULL") {
    throw new TimeConflict("The approving admin needs current admin access.");
  }
  return { userId: user.id, employeeId: user.employee?.id ?? null };
}

/** Refuse changes to business dates inside a closed pay period (same rule as the admin UI). */
export async function assertPeriodsOpen(tx: Tx, ...dates: Date[]) {
  for (const time of new Set(dates.map((d) => d.getTime()))) {
    const day = new Date(time);
    await tx.$queryRaw`SELECT id FROM "PayrollCalendar"
      WHERE "payPeriodStart" <= ${day} AND "payPeriodEnd" >= ${day} ORDER BY id FOR UPDATE`;
    const hit = await tx.payrollCalendar.findFirst({
      where: { closedAt: { not: null }, payPeriodStart: { lte: day }, payPeriodEnd: { gte: day } },
      select: { title: true, payPeriodStart: true, payPeriodEnd: true },
    });
    if (hit) {
      throw new TimeConflict(
        `That date is in "${hit.title}" (${formatDateOnly(hit.payPeriodStart)} to ${formatDateOnly(hit.payPeriodEnd)}), a closed pay period. Reopen it on the Payroll page to change hours.`,
      );
    }
  }
}

/** True when any date falls in a closed pay period (for eligibility checks when an approval is requested). */
export async function periodClosed(tx: Tx, ...dates: Date[]) {
  const hit = await tx.payrollCalendar.findFirst({
    where: {
      closedAt: { not: null },
      OR: dates.map((d) => ({ payPeriodStart: { lte: d }, payPeriodEnd: { gte: d } })),
    },
    select: { id: true },
  });
  return Boolean(hit);
}

/**
 * Take the employee lock, then load the entry and require it to match the revision the admin approved
 * and to sit outside a closed pay period.
 */
export async function loadApprovedEntry(tx: Tx, timeEntryId: string, approval: Approval) {
  const found = await tx.timeEntry.findUnique({ where: { id: timeEntryId }, select: { employeeId: true } });
  if (!found) throw new TimeConflict("The time entry no longer exists.");
  await tx.$executeRaw`SELECT pg_advisory_xact_lock(hashtext(${found.employeeId}))`;
  const entry = await tx.timeEntry.findUnique({
    where: { id: timeEntryId },
    select: { id: true, employeeId: true, date: true, jobCode: true, updatedAt: true },
  });
  if (!entry) throw new TimeConflict("The time entry no longer exists.");
  if (!approval.expectedUpdatedAt || approval.expectedUpdatedAt.getTime() !== entry.updatedAt.getTime()) {
    throw new TimeConflict("The time entry changed after it was approved. Request approval again.");
  }
  await assertPeriodsOpen(tx, entry.date);
  return entry;
}

/** Create the in-app notice the admin UI would send, inside the transaction. */
export function notifyInTx(
  tx: Tx,
  employeeId: string,
  notice: { type: "TIME"; title: string; message: string; link: string; priority?: "MEDIUM" | "HIGH" },
) {
  return tx.notification.create({ data: { ...notice, recipients: { create: { employeeId } } } });
}

type RunnerOptions<I> = {
  scope: HermesScope;
  intent: string;
  resourceType: string;
  /** Body schema including approvalId. */
  schema: z.ZodType<I & { approvalId: string }>;
  /** Deterministic target the approval was requested for. */
  targetId(input: I): string;
  execute(tx: Tx, ctx: { input: I; approval: Approval; approver: Approver }): Promise<Done>;
};

/**
 * Run an approval-gated time write: claim the one-time approval with the exact input, execute the shared
 * business logic and write the audit row in one transaction.
 */
export function hermesApprovedTimeWrite<I>(request: Request, o: RunnerOptions<I>) {
  return hermesReporting(request, o.scope, async (context) => {
    const parsed = o.schema.safeParse(await readJsonBody(request));
    if (!parsed.success) return { response: new Response(null, { status: 400 }) };
    const { approvalId, ...rest } = parsed.data;
    const input = rest as unknown as I;
    const targetId = o.targetId(input);
    const target = `${o.resourceType}:${targetId}`;

    let done: Done;
    try {
      done = await db.$transaction(async (tx) => {
        const approval = await claimHermesApproval(tx, {
          id: approvalId, operation: o.scope, targetId, intent: o.intent, input,
        });
        if (!approval) throw new TimeConflict("A current approval is required.");
        const approver = await loadApprover(tx, approval.approvedById);
        const result = await o.execute(tx, { input, approval, approver });
        await tx.auditLog.create({
          data: {
            actorEmail: "service:hermes",
            action: `hermes.${o.scope}`,
            resource: result.resource,
            diff: {
              ...context, status: 200, approvalId, approvedById: approval.approvedById,
              ...result.diff,
            } as Prisma.InputJsonObject,
          },
        });
        return result;
      }, { maxWait: 10_000, timeout: 20_000 });
    } catch (error) {
      if (!(error instanceof TimeConflict)) throw error;
      return {
        response: Response.json({ error: error.message }, { status: 409 }),
        target,
        metadata: { approvalId },
      };
    }

    try {
      revalidateTimePages();
    } catch {
      console.error("[hermes] time cache invalidation failed", { requestId: context.requestId });
    }
    return { response: Response.json(done.response), target, auditPersisted: true };
  });
}
