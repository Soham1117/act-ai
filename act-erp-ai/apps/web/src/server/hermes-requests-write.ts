import type { HermesOperationApproval, Prisma } from "@prisma/client";
import { revalidatePath } from "next/cache";
import { z } from "zod";
import { db } from "@/lib/db";
import { claimHermesApproval, hermesInputDigest } from "@/server/hermes-approval";
import { hermesReporting } from "@/server/hermes-reporting";
import { readExportInput } from "@/server/reporting-workbook";
import type { HermesScope } from "@/server/hermes-scopes";

export const hermesIdPattern = /^[A-Za-z0-9_-]{1,80}$/;
export const hermesId = z.string().regex(hermesIdPattern);
const idempotencyKey = /^[A-Za-z0-9_-]{16,80}$/;

type Context = { requestId: string; credentialId: string };

/** A business-rule failure inside a write transaction. Rolls the transaction back and answers 409. */
export class HermesWriteConflict extends Error {}

/** Read a request body of at most `maxBytes`, or null when it is missing, too large, or not valid UTF-8. */
export async function readBoundedBody(request: Request, maxBytes: number) {
  const reader = request.body?.getReader();
  if (!reader) return null;
  const chunks: Uint8Array[] = [];
  let size = 0;
  for (;;) {
    const { value, done } = await reader.read();
    if (done) break;
    size += value.length;
    if (size > maxBytes) {
      await reader.cancel();
      return null;
    }
    chunks.push(value);
  }
  return Buffer.concat(chunks);
}

/** JSON body of at most 24 KiB (a 5,000-character request description fits even in multi-byte text). */
export function readJsonBody(request: Request) {
  return readExportInput(request, 24_576);
}

function serializationConflict(error: unknown) {
  return !!error && typeof error === "object" && "code" in error && error.code === "P2034";
}

function revalidate(paths: string[], requestId: string) {
  try {
    for (const path of paths) revalidatePath(path);
  } catch {
    console.error("[hermes] cache invalidation failed", { requestId });
  }
}

export function badRequest(message: string, target: string) {
  return { response: Response.json({ error: message }, { status: 400 }), target };
}

// ── Idempotent routine writes ────────────────────────────────────────────

export function idempotencyReceiptId(scope: string, key: string) {
  return `hermes-${scope}-${hermesInputDigest(key)}`;
}

type Applied =
  | { error: string; status?: number }
  | { resource: string; body: Record<string, unknown>; audit?: Record<string, unknown> };

/**
 * Create a record once per Idempotency-Key. The audit row doubles as the idempotency receipt and is committed in
 * the same transaction as the record, so a retry replays the stored response and never writes twice.
 */
export async function idempotentWrite<I extends object>(
  request: Request,
  context: Context,
  cfg: {
    scope: HermesScope;
    input: z.ZodType<I>;
    target: string;
    isolation?: Prisma.TransactionIsolationLevel;
    apply: (tx: Prisma.TransactionClient, data: I) => Promise<Applied>;
    revalidatePaths: string[];
    /** Run before the transaction when the replay check is cheap (for example before a file upload). */
    parsed?: I;
  },
) {
  const key = request.headers.get("Idempotency-Key") ?? "";
  const parsed = cfg.parsed ? { success: true as const, data: cfg.parsed } : cfg.input.safeParse(await readJsonBody(request));
  if (!idempotencyKey.test(key) || !parsed.success) {
    return { ...badRequest("Provide a valid Idempotency-Key and a valid body.", cfg.target), created: false };
  }
  const data = parsed.data;
  const receiptId = idempotencyReceiptId(cfg.scope, key);
  const payloadHash = hermesInputDigest(data);

  try {
    const outcome = await db.$transaction(async (tx) => {
      await tx.$executeRaw`SELECT pg_advisory_xact_lock(1373149519, hashtext(${receiptId}))`;
      const prior = await tx.auditLog.findUnique({ where: { id: receiptId }, select: { diff: true } });
      if (prior) {
        const stored = z.object({ payloadHash: z.string(), body: z.record(z.string(), z.unknown()), resource: z.string() }).parse(prior.diff);
        if (stored.payloadHash !== payloadHash) {
          return { error: "That Idempotency-Key was already used with a different request.", status: 409 } as const;
        }
        return { body: stored.body, resource: stored.resource, replay: true } as const;
      }
      const applied = await cfg.apply(tx, data);
      if ("error" in applied) return { error: applied.error, status: applied.status ?? 409 } as const;
      await tx.auditLog.create({
        data: {
          id: receiptId,
          actorEmail: "service:hermes",
          action: `hermes.${cfg.scope}`,
          resource: applied.resource,
          diff: {
            requestId: context.requestId,
            credentialId: context.credentialId,
            status: 201,
            payloadHash,
            body: applied.body as Prisma.InputJsonObject,
            resource: applied.resource,
            ...applied.audit,
          } as Prisma.InputJsonObject,
        },
      });
      return { body: applied.body, resource: applied.resource, replay: false } as const;
    }, { isolationLevel: cfg.isolation ?? "ReadCommitted", maxWait: 10_000, timeout: 20_000 });

    if ("error" in outcome) {
      return { response: Response.json({ error: outcome.error }, { status: outcome.status }), target: cfg.target, created: false };
    }
    if (outcome.replay) {
      return { response: Response.json(outcome.body), target: outcome.resource, metadata: { replay: "true" }, created: false };
    }
    revalidate(cfg.revalidatePaths, context.requestId);
    return { response: Response.json(outcome.body, { status: 201 }), target: outcome.resource, auditPersisted: true as const, created: true };
  } catch (error) {
    if (!serializationConflict(error)) throw error;
    return {
      response: Response.json({ error: "Someone changed related records at the same moment. Retry with the same Idempotency-Key." }, { status: 409 }),
      target: cfg.target,
      created: false,
    };
  }
}

// ── Routine update with a revision check ─────────────────────────────────

/** Apply a change to a record the caller last read at `expectedUpdatedAt`. A stale revision answers 409. */
export async function revisionWrite<S extends z.ZodRawShape>(
  request: Request,
  cfg: {
    scope: HermesScope;
    shape: S;
    resourceType: string;
    idKey: keyof S & string;
    apply: (
      tx: Prisma.TransactionClient,
      input: z.infer<z.ZodObject<S>>,
      expectedUpdatedAt: Date,
    ) => Promise<{ error: string } | { body: Record<string, unknown>; audit?: Record<string, unknown> }>;
    revalidatePaths: string[];
  },
) {
  return hermesReporting(request, cfg.scope, async (context) => {
    const parsed = z.strictObject({ ...cfg.shape, expectedUpdatedAt: z.iso.datetime() }).safeParse(await readJsonBody(request));
    if (!parsed.success) return badRequest("Provide a valid record ID and its current revision.", cfg.resourceType);
    const { expectedUpdatedAt, ...input } = parsed.data as { expectedUpdatedAt: string } & z.infer<z.ZodObject<S>>;
    const target = `${cfg.resourceType}:${(input as Record<string, unknown>)[cfg.idKey]}`;
    try {
      const result = await db.$transaction(async (tx) => {
        const applied = await cfg.apply(tx, input as z.infer<z.ZodObject<S>>, new Date(expectedUpdatedAt));
        if ("error" in applied) throw new HermesWriteConflict(applied.error);
        await tx.auditLog.create({
          data: {
            actorEmail: "service:hermes",
            action: `hermes.${cfg.scope}`,
            resource: target,
            diff: { ...context, status: 200, previousRevision: expectedUpdatedAt, ...applied.audit } as Prisma.InputJsonObject,
          },
        });
        return applied.body;
      }, { isolationLevel: "Serializable" });
      revalidate(cfg.revalidatePaths, context.requestId);
      return { response: Response.json(result), target, auditPersisted: true as const };
    } catch (error) {
      if (!(error instanceof HermesWriteConflict) && !serializationConflict(error)) throw error;
      const message = error instanceof HermesWriteConflict ? error.message : "Someone changed the record at the same moment. Re-read it and retry.";
      return { response: Response.json({ error: message }, { status: 409 }), target };
    }
  });
}

// ── Approval-gated writes ────────────────────────────────────────────────

export type ApprovedWrite<S extends z.ZodRawShape = z.ZodRawShape> = {
  scope: HermesScope;
  intent: string;
  resourceType: string;
  label: string;
  reason: "none" | "audit" | "employee-facing";
  /** Strict body shape without approvalId. */
  shape: S;
  /** The body field that holds the target ID. */
  idKey: keyof S & string;
  /** Whether the target has a revision the approval must match. */
  revisioned: boolean;
  currentRevision: (tx: Prisma.TransactionClient, id: string, input: z.infer<z.ZodObject<S>>) => Promise<{ revision: Date | null } | null>;
  describe: (tx: Prisma.TransactionClient, id: string, input: z.infer<z.ZodObject<S>>) => Promise<string>;
  apply: (
    tx: Prisma.TransactionClient,
    args: {
      input: z.infer<z.ZodObject<S>>;
      approval: HermesOperationApproval;
      /** Employee ID of the approving admin, when they have one. */
      reviewerId: string | null;
      expectedUpdatedAt: Date | undefined;
    },
  ) => Promise<{ body: Record<string, unknown>; audit?: Record<string, unknown>; revalidatePaths: string[] }>;
};

export function approvedWrite<S extends z.ZodRawShape>(request: Request, op: ApprovedWrite<S>) {
  return hermesReporting(request, op.scope, async (context) => {
    const parsed = z.strictObject({ ...op.shape, approvalId: z.uuid() }).safeParse(await readJsonBody(request));
    if (!parsed.success) return { response: new Response(null, { status: 400 }) };
    const { approvalId, ...input } = parsed.data as { approvalId: string } & z.infer<z.ZodObject<S>>;
    const targetId = String((input as Record<string, unknown>)[op.idKey]);
    const target = `${op.resourceType}:${targetId}`;

    try {
      const outcome = await db.$transaction(async (tx) => {
        const approval = await claimHermesApproval(tx, { id: approvalId, operation: op.scope, targetId, intent: op.intent, input });
        if (!approval || (op.revisioned && !approval.expectedUpdatedAt)) throw new HermesWriteConflict("A current approval for this exact request is required.");
        if (op.reason === "employee-facing" && !approval.reason?.trim()) throw new HermesWriteConflict("The approval has no reason.");
        const reviewer = await tx.employee.findUnique({ where: { userId: approval.approvedById }, select: { id: true } });
        const applied = await op.apply(tx, {
          input: input as z.infer<z.ZodObject<S>>,
          approval,
          reviewerId: reviewer?.id ?? null,
          expectedUpdatedAt: approval.expectedUpdatedAt ?? undefined,
        });
        await tx.auditLog.create({
          data: {
            actorEmail: "service:hermes",
            action: `hermes.${op.scope}`,
            resource: target,
            diff: { ...context, status: 200, approvalId, approvedById: approval.approvedById, ...applied.audit } as Prisma.InputJsonObject,
          },
        });
        return applied;
      }, { isolationLevel: "Serializable" });
      revalidate(outcome.revalidatePaths, context.requestId);
      return { response: Response.json(outcome.body), target, auditPersisted: true as const };
    } catch (error) {
      if (!(error instanceof HermesWriteConflict) && !serializationConflict(error)) throw error;
      return {
        response: Response.json({ error: error instanceof HermesWriteConflict ? error.message : "The record changed at the same moment. Retry." }, { status: 409 }),
        target,
        metadata: { approvalId },
      };
    }
  });
}
