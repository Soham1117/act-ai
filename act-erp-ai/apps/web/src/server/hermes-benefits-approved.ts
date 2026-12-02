import { Prisma } from "@prisma/client";
import { z } from "zod";
import { db } from "@/lib/db";
import { BenefitRuleError, benefitNotification } from "@/server/benefit-rules";
import { revalidateBenefits } from "@/server/benefit-plan-admin";
import { claimHermesApproval } from "@/server/hermes-approval";
import type { HermesApprovalDefinition } from "@/server/hermes-approval-types";
import { readExportInput } from "@/server/reporting-workbook";

export const hermesId = z.string().regex(/^[A-Za-z0-9_-]{1,80}$/);
export const hermesDay = z.string().regex(/^\d{4}-\d{2}-\d{2}$/).refine((day) => new Date(`${day}T00:00:00.000Z`).toISOString().slice(0, 10) === day, "Enter a valid calendar date.");

type Approval = { expectedUpdatedAt: Date | null; approvedById: string | null };
type Applied = {
  /** Audit resource, e.g. `BenefitEnrollment:<id>`. */
  resource: string;
  body: Record<string, unknown>;
  /** Non-sensitive facts for the audit diff. */
  diff: Record<string, unknown>;
  /** In-app notice the UI would send, written in the same transaction. */
  notify?: { employeeIds: string[]; title: string; message: string; key: string; params: Record<string, string | number> };
};

export type ApprovedBenefitOperation<I> = {
  definition: HermesApprovalDefinition<I>;
  apply(tx: Prisma.TransactionClient, targetId: string, input: I, approval: Approval): Promise<Applied>;
};

/** Throws when the record changed after the admin approved it. */
export function assertApprovedRevision(current: Date, approval: Approval) {
  if (!approval.expectedUpdatedAt || approval.expectedUpdatedAt.getTime() !== current.getTime()) {
    throw new BenefitRuleError("The record changed after approval. Request a new approval.");
  }
}

/**
 * Execute an approval-gated benefit write: parse `{ targetId, ...input, approvalId }`, claim the approval for
 * that exact input, apply the shared rules, notify the employee and audit — all in one transaction.
 */
export async function runApprovedBenefitWrite<I>(
  request: Request,
  context: { requestId: string; credentialId: string },
  operation: ApprovedBenefitOperation<I>,
) {
  const { definition } = operation;
  const raw = await readExportInput(request, 4096).catch(() => null);
  const envelope = z.object({ targetId: hermesId, approvalId: z.uuid() }).safeParse(raw);
  if (!envelope.success) return { response: new Response(null, { status: 400 }), target: definition.resourceType };
  const rest = Object.fromEntries(Object.entries(raw as Record<string, unknown>).filter(([key]) => key !== "targetId" && key !== "approvalId"));
  const input = definition.input.safeParse(rest);
  if (!input.success) return { response: Response.json({ error: "Invalid operation input." }, { status: 400 }), target: definition.resourceType };

  const target = `${definition.resourceType}:${envelope.data.targetId}`;
  try {
    const applied = await db.$transaction(async (tx) => {
      const approval = await claimHermesApproval(tx, {
        id: envelope.data.approvalId, operation: definition.operation, targetId: envelope.data.targetId,
        intent: definition.intent, input: input.data,
      });
      if (!approval) throw new BenefitRuleError("A current approval for this exact request is required.");
      const result = await operation.apply(tx, envelope.data.targetId, input.data, approval);
      if (result.notify) {
        const { employeeIds, title, message, key, params } = result.notify;
        await tx.notification.create({
          data: { ...benefitNotification(title, message, { key, params }), recipients: { create: employeeIds.map((employeeId) => ({ employeeId })) } },
        });
      }
      await tx.auditLog.create({
        data: {
          actorEmail: "service:hermes",
          action: `hermes.${definition.operation}`,
          resource: result.resource,
          diff: { ...context, status: 200, approvalId: envelope.data.approvalId, approvedById: approval.approvedById, ...result.diff } as Prisma.InputJsonObject,
        },
      });
      return result;
    }, { isolationLevel: "ReadCommitted", maxWait: 10_000, timeout: 20_000 });

    try {
      revalidateBenefits();
    } catch {
      console.error("[hermes] benefits cache invalidation failed", { requestId: context.requestId });
    }
    return { response: Response.json(applied.body), target, auditPersisted: true as const };
  } catch (error) {
    const duplicate = error instanceof Prisma.PrismaClientKnownRequestError && error.code === "P2002";
    if (!(error instanceof BenefitRuleError) && !duplicate) throw error;
    return {
      response: Response.json({ error: duplicate ? "That record already exists." : (error as Error).message }, { status: 409 }),
      target,
      metadata: { approvalId: envelope.data.approvalId },
    };
  }
}

/** Revision lookup shared by the approval definitions. */
export const revisionOf = (record: { updatedAt: Date } | null) => (record ? { revision: record.updatedAt } : null);
