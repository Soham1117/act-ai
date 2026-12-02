import { revalidatePath } from "next/cache";
import type { Prisma } from "@prisma/client";
import { z } from "zod";
import { db } from "@/lib/db";
import { validatePeriodDates } from "@/lib/payroll-period";
import { claimHermesApproval } from "@/server/hermes-approval";
import type { HermesApprovalDefinition } from "@/server/hermes-approval-types";
import { readExportInput } from "@/server/reporting-workbook";
import { hermesReporting } from "@/server/hermes-reporting";
import {
  createPayrollPeriodInTransaction, deletePayrollPeriodInTransaction, updatePayrollPeriodInTransaction,
} from "@/server/payroll-calendar";

const id = z.string().regex(/^[A-Za-z0-9_-]{1,80}$/);
const date = z.string().regex(/^\d{4}-\d{2}-\d{2}$/);
const fields = {
  title: z.string().trim().min(2).max(200),
  payPeriodStart: date,
  payPeriodEnd: date,
  payDate: date,
  notes: z.string().trim().max(500).optional(),
};
export const createPeriodInput = z.strictObject(fields);
export const updatePeriodInput = z.strictObject({ periodId: id, ...fields });
export const deletePeriodInput = z.strictObject({ periodId: id });

/** Approvals for a new period target this fixed id; the approved input pins the exact dates. */
export const newPeriodTarget = "new-period";

const resourceType = "PayrollCalendar";
const iso = (value: Date) => value.toISOString().slice(0, 10);

async function editablePeriod(tx: Prisma.TransactionClient, periodId: string) {
  const period = await tx.payrollCalendar.findUnique({
    where: { id: periodId },
    select: { closedAt: true, updatedAt: true, title: true, payPeriodStart: true, payPeriodEnd: true },
  });
  return period && !period.closedAt ? period : null;
}

const range = (period: { payPeriodStart: Date; payPeriodEnd: Date } | null) =>
  period ? `${iso(period.payPeriodStart)} to ${iso(period.payPeriodEnd)}` : "unknown dates";

export const payrollCalendarApprovals: HermesApprovalDefinition<unknown>[] = [
  {
    operation: "payroll-periods:create", resourceType, intent: "create",
    label: "Create a payroll calendar period",
    input: createPeriodInput, reason: "audit",
    async currentRevision(tx, targetId, input) {
      const data = input as z.infer<typeof createPeriodInput>;
      if (targetId !== newPeriodTarget || !validatePeriodDates(data.payPeriodStart, data.payPeriodEnd, data.payDate).ok) return null;
      const overlap = await tx.payrollCalendar.findFirst({
        where: {
          payPeriodStart: { lte: new Date(`${data.payPeriodEnd}T00:00:00.000Z`) },
          payPeriodEnd: { gte: new Date(`${data.payPeriodStart}T00:00:00.000Z`) },
        },
        select: { id: true },
      });
      return overlap ? null : { revision: null };
    },
    async describe(_tx, _targetId, input) {
      const data = input as z.infer<typeof createPeriodInput>;
      return `Create "${data.title}": ${data.payPeriodStart} to ${data.payPeriodEnd}, paid ${data.payDate}`;
    },
  },
  {
    operation: "payroll-periods:update", resourceType, intent: "update",
    label: "Edit a payroll calendar period",
    input: updatePeriodInput, reason: "audit",
    async currentRevision(tx, targetId, input) {
      const data = input as z.infer<typeof updatePeriodInput>;
      if (data.periodId !== targetId || !validatePeriodDates(data.payPeriodStart, data.payPeriodEnd, data.payDate).ok) return null;
      const period = await editablePeriod(tx, targetId);
      return period ? { revision: period.updatedAt } : null;
    },
    async describe(tx, targetId, input) {
      const data = input as z.infer<typeof updatePeriodInput>;
      const period = await editablePeriod(tx, targetId);
      return `Change "${period?.title ?? targetId}" (${range(period)}) to "${data.title}": ${data.payPeriodStart} to ${data.payPeriodEnd}, paid ${data.payDate}`;
    },
  },
  {
    operation: "payroll-periods:delete", resourceType, intent: "delete",
    label: "Delete a payroll calendar period",
    input: deletePeriodInput, reason: "audit",
    async currentRevision(tx, targetId, input) {
      const data = input as z.infer<typeof deletePeriodInput>;
      const period = data.periodId === targetId ? await editablePeriod(tx, targetId) : null;
      return period ? { revision: period.updatedAt } : null;
    },
    async describe(tx, targetId) {
      const period = await editablePeriod(tx, targetId);
      return `Delete "${period?.title ?? targetId}" (${range(period)})`;
    },
  },
];

class CalendarConflict extends Error {}

type Kind = "create" | "update" | "delete";
const scopes = { create: "payroll-periods:create", update: "payroll-periods:update", delete: "payroll-periods:delete" } as const;
const schemas = {
  create: createPeriodInput.extend({ approvalId: z.uuid() }),
  update: updatePeriodInput.extend({ approvalId: z.uuid() }),
  delete: deletePeriodInput.extend({ approvalId: z.uuid() }),
} as const;

export function changePayrollCalendar(request: Request, kind: Kind) {
  const scope = scopes[kind];
  return hermesReporting(request, scope, async (context) => {
    const body = schemas[kind].safeParse(await readExportInput(request, 4096));
    if (!body.success) {
      return { response: Response.json({ error: "Provide valid period details and an approvalId." }, { status: 400 }), target: resourceType };
    }
    const { approvalId, ...input } = body.data as { approvalId: string } & Partial<z.infer<typeof updatePeriodInput>>;
    const periodId = kind === "create" ? null : input.periodId!;
    const targetId = periodId ?? newPeriodTarget;
    const target = `${resourceType}:${targetId}`;

    try {
      const resultId = await db.$transaction(async (tx) => {
        const approval = await claimHermesApproval(tx, { id: approvalId, operation: scope, targetId, intent: kind, input });
        if (!approval) throw new CalendarConflict("A current approval for this exact change is required.");
        const expected = approval.expectedUpdatedAt ?? undefined;
        if (kind !== "create" && !expected) throw new CalendarConflict("A current approval is required.");
        const data = {
          title: input.title!, payPeriodStart: input.payPeriodStart!, payPeriodEnd: input.payPeriodEnd!,
          payDate: input.payDate!, notes: input.notes,
        };
        const outcome = kind === "create"
          ? await createPayrollPeriodInTransaction(tx, data, approval.approvedById)
          : kind === "update"
            ? await updatePayrollPeriodInTransaction(tx, periodId!, data, expected)
            : await deletePayrollPeriodInTransaction(tx, periodId!, expected);
        if (!outcome.ok) throw new CalendarConflict(outcome.error);
        const changedId = "id" in outcome ? String(outcome.id) : periodId!;
        await tx.auditLog.create({
          data: {
            actorEmail: "service:hermes",
            action: `hermes.${scope}`,
            resource: `${resourceType}:${changedId}`,
            diff: {
              ...context, status: 200, approvalId, approvedById: approval.approvedById,
              ...(kind === "delete" ? {} : { title: input.title, start: input.payPeriodStart, end: input.payPeriodEnd, payDate: input.payDate }),
            },
          },
        });
        return changedId;
      }, { isolationLevel: "ReadCommitted", maxWait: 10_000, timeout: 20_000 });

      try {
        revalidatePath("/admin/payroll");
        revalidatePath(`/admin/payroll/${resultId}`);
        revalidatePath("/dashboard/payroll");
      } catch {
        console.error("[hermes] payroll cache invalidation failed", { requestId: context.requestId });
      }
      return {
        response: Response.json(kind === "delete" ? { periodId: resultId, deleted: true } : { periodId: resultId }, { status: kind === "create" ? 201 : 200 }),
        target: `${resourceType}:${resultId}`,
        auditPersisted: true as const,
      };
    } catch (error) {
      if (!(error instanceof CalendarConflict)) throw error;
      return { response: Response.json({ error: error.message }, { status: 409 }), target, metadata: { approvalId } };
    }
  });
}
