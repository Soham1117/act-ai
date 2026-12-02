import { createHash } from "node:crypto";
import { revalidatePath } from "next/cache";
import type { Prisma } from "@prisma/client";
import type { z } from "zod";
import { db } from "@/lib/db";
import { claimHermesApproval } from "@/server/hermes-approval";
import type { HermesScope } from "@/server/hermes-scopes";
import { readExportInput } from "@/server/reporting-workbook";

type Context = { requestId: string; credentialId: string };
type Tx = Prisma.TransactionClient;
const txOptions = { isolationLevel: "ReadCommitted", maxWait: 10_000, timeout: 20_000 } as const;

export const idPattern = /^[A-Za-z0-9_-]{1,80}$/;

/** Throw inside a transaction to roll it back and answer 409 (or another status). */
export class HermesWriteError extends Error {
  constructor(message: string, readonly status = 409) {
    super(message);
  }
}

function digest(value: string) {
  return createHash("sha256").update(value).digest("hex");
}

function revalidate(paths: string[], requestId: string) {
  try {
    for (const path of paths) revalidatePath(path);
  } catch {
    console.error("[hermes] employee revalidation failed", { requestId });
  }
}

/** Reject when the record changed since the approval (or the caller's expectedUpdatedAt) was issued. */
export function assertRevision(expected: Date | null | undefined, current: Date | null | undefined, what: string) {
  if (!expected || !current || expected.getTime() !== current.getTime()) {
    throw new HermesWriteError(`The ${what} changed or a current approval is missing.`);
  }
}

type WriteDone = { body: unknown; target: string; audit?: Record<string, unknown> };

/**
 * Routine write with a required Idempotency-Key. The audit row doubles as the receipt and is committed in the
 * same transaction. `run` throws HermesWriteError to reject.
 */
export async function hermesIdempotentWrite<I extends object>(
  request: Request,
  context: Context,
  opts: {
    scope: HermesScope;
    resourceType: string;
    schema: z.ZodType<I>;
    paths: string[];
    run: (tx: Tx, input: I) => Promise<WriteDone>;
    status?: number;
  },
) {
  const key = request.headers.get("Idempotency-Key") ?? "";
  const parsed = opts.schema.safeParse(await readExportInput(request));
  if (!/^[A-Za-z0-9_-]{16,80}$/.test(key) || !parsed.success) {
    return {
      response: Response.json({ error: "Provide a valid Idempotency-Key and request body." }, { status: 400 }),
      target: opts.resourceType,
    };
  }
  const receiptId = `hermes-${opts.scope}-${digest(key)}`;
  const payloadHash = digest(JSON.stringify(parsed.data));
  try {
    const outcome = await db.$transaction(async (tx) => {
      await tx.$executeRaw`SELECT pg_advisory_xact_lock(1373149517, hashtext(${receiptId}))`;
      const prior = await tx.auditLog.findUnique({ where: { id: receiptId }, select: { diff: true, resource: true } });
      if (prior) {
        const diff = prior.diff as { payloadHash?: string; body?: unknown } | null;
        if (diff?.payloadHash !== payloadHash) throw new HermesWriteError("That Idempotency-Key was already used with a different request.");
        return { body: diff.body, target: prior.resource ?? opts.resourceType, replay: true };
      }
      const done = await opts.run(tx, parsed.data);
      await tx.auditLog.create({
        data: {
          id: receiptId,
          actorEmail: "service:hermes",
          action: `hermes.${opts.scope}`,
          resource: done.target,
          diff: { ...context, status: opts.status ?? 200, payloadHash, body: done.body as object, ...done.audit } as Prisma.InputJsonObject,
        },
      });
      return { body: done.body, target: done.target, replay: false };
    }, txOptions);
    if (!outcome.replay) revalidate(opts.paths, context.requestId);
    return outcome.replay
      ? { response: Response.json(outcome.body), target: outcome.target, metadata: { replay: "true" } }
      : { response: Response.json(outcome.body, { status: opts.status ?? 200 }), target: outcome.target, auditPersisted: true as const };
  } catch (error) {
    if (!(error instanceof HermesWriteError)) throw error;
    return { response: Response.json({ error: error.message }, { status: error.status }), target: opts.resourceType };
  }
}

/**
 * Approval-gated write. `schema` is the exact approved input; the body adds `approvalId`. The approval is claimed with
 * the identical input inside the mutation transaction, then `run` applies the change. `run` calls assertRevision with
 * approval.expectedUpdatedAt and throws HermesWriteError to reject (rolling back and leaving the approval unconsumed).
 */
export async function hermesApprovedWrite<I extends object>(
  request: Request,
  context: Context,
  opts: {
    scope: HermesScope;
    resourceType: string;
    intent: string;
    schema: z.ZodType<I & { approvalId: string }>;
    targetId: (input: I) => string;
    paths: (input: I) => string[];
    run: (tx: Tx, input: I, approval: { expectedUpdatedAt: Date | null; approvedById: string }) => Promise<WriteDone>;
  },
) {
  const parsed = opts.schema.safeParse(await readExportInput(request));
  if (!parsed.success) return { response: new Response(null, { status: 400 }) };
  const { approvalId, ...input } = parsed.data;
  const typed = input as unknown as I;
  const targetId = opts.targetId(typed);
  try {
    const done = await db.$transaction(async (tx) => {
      const approval = await claimHermesApproval(tx, {
        id: approvalId, operation: opts.scope, targetId, intent: opts.intent, input: typed,
      });
      if (!approval) throw new HermesWriteError("A current approval for this exact request is missing.");
      const result = await opts.run(tx, typed, approval);
      await tx.auditLog.create({
        data: {
          actorEmail: "service:hermes",
          action: `hermes.${opts.scope}`,
          resource: result.target,
          diff: { ...context, status: 200, approvalId, approvedById: approval.approvedById, ...result.audit } as Prisma.InputJsonObject,
        },
      });
      return result;
    }, txOptions);
    revalidate(opts.paths(typed), context.requestId);
    return { response: Response.json(done.body), target: done.target, auditPersisted: true as const };
  } catch (error) {
    if (!(error instanceof HermesWriteError)) throw error;
    return {
      response: Response.json({ error: error.message }, { status: error.status }),
      target: `${opts.resourceType}:${targetId}`,
      metadata: { approvalId },
    };
  }
}

/** Create the in-app notification the UI would send, in the same transaction. */
export async function notifyInTx(
  tx: Tx,
  employeeId: string,
  p: { type: "SYSTEM"; title: string; message: string; priority?: "HIGH"; translationKey: string; translationParams: Record<string, string | number> },
) {
  await tx.notification.create({
    data: {
      type: p.type,
      title: p.title.slice(0, 200),
      message: p.message,
      priority: p.priority ?? "MEDIUM",
      translationKey: p.translationKey,
      translationParams: p.translationParams,
      recipients: { create: { employeeId } },
    },
  });
}
