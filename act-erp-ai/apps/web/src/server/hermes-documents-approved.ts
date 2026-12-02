import type { Prisma } from "@prisma/client";
import { z } from "zod";
import { db } from "@/lib/db";
import { claimHermesApproval } from "@/server/hermes-approval";
import { hermesApprovalDefinition } from "@/server/hermes-approval-registry";
import { readExportInput } from "@/server/reporting-workbook";

export class DocumentConflict extends Error {}

type Approval = NonNullable<Awaited<ReturnType<typeof claimHermesApproval>>>;
type Context = { requestId: string; credentialId: string };

/**
 * Runs an approval-gated documents write. The body is `{...input, approvalId}`; the approval must match the
 * registered operation, the target and the exact input. Plain `Error`s thrown by shared business logic and
 * `DocumentConflict` become HTTP 409 and roll back the transaction, so the approval stays unconsumed.
 */
export async function approvedDocumentWrite<I extends Record<string, unknown>>(request: Request, context: Context, opts: {
  operation: Parameters<typeof hermesApprovalDefinition>[0];
  targetId: (input: I) => string;
  run: (tx: Prisma.TransactionClient, approval: Approval, input: I) => Promise<{ body: unknown; diff?: Record<string, unknown> }>;
  after?: () => void;
}) {
  const definition = hermesApprovalDefinition(opts.operation);
  if (!definition) throw new Error(`Unregistered approval operation ${opts.operation}`);
  const parsed = z.object({ approvalId: z.uuid() }).passthrough().safeParse(await readExportInput(request, 16 * 1024));
  if (!parsed.success) return { response: new Response(null, { status: 400 }) };
  const { approvalId, ...rest } = parsed.data;
  const input = definition.input.safeParse(rest);
  if (!input.success) return { response: new Response(null, { status: 400 }) };
  const targetId = opts.targetId(input.data as I);
  const target = `${definition.resourceType}:${targetId}`;

  try {
    const body = await db.$transaction(async (tx) => {
      const approval = await claimHermesApproval(tx, { id: approvalId, operation: opts.operation, targetId, intent: definition.intent, input: input.data });
      if (!approval) throw new DocumentConflict("A current approval for this exact request is required.");
      const result = await opts.run(tx, approval, input.data as I);
      await tx.auditLog.create({
        data: {
          actorEmail: "service:hermes", action: `hermes.${opts.operation}`, resource: target,
          diff: { ...context, status: 200, approvalId, approvedById: approval.approvedById, ...result.diff } as Prisma.InputJsonObject,
        },
      });
      return result.body;
    }, { isolationLevel: "ReadCommitted", maxWait: 10_000, timeout: 20_000 });
    try {
      opts.after?.();
    } catch {
      console.error("[hermes] documents cache invalidation failed", { requestId: context.requestId });
    }
    return { response: Response.json(body), target, auditPersisted: true as const };
  } catch (error) {
    if (!(error instanceof DocumentConflict) && !(error instanceof Error && error.constructor === Error)) throw error;
    return { response: Response.json({ error: error.message }, { status: 409 }), target, metadata: { approvalId } };
  }
}
