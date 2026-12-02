import type { Prisma } from "@prisma/client";
import { hermesInputDigest } from "@/server/hermes-approval";

export const idempotencyKeyRe = /^[A-Za-z0-9_-]{16,80}$/;

/** The audit row id that doubles as the idempotency receipt for a request. */
export function scheduleReceipt(prefix: string, key: string, input: unknown) {
  return { id: `hermes-${prefix}-${hermesInputDigest(key)}`, payloadHash: hermesInputDigest(input) };
}

/**
 * Serialize on the receipt id and look for a prior run. Returns null for a first run,
 * `{ conflict: true }` when the key was used with different input, or the stored result to replay.
 */
export async function findScheduleReceipt(
  tx: Prisma.TransactionClient,
  receipt: { id: string; payloadHash: string },
) {
  await tx.$executeRaw`SELECT pg_advisory_xact_lock(1373149517, hashtext(${receipt.id}))`;
  const prior = await tx.auditLog.findUnique({ where: { id: receipt.id }, select: { diff: true } });
  if (!prior) return null;
  const diff = prior.diff as { payloadHash?: string; result?: unknown };
  if (diff.payloadHash !== receipt.payloadHash) return { conflict: true } as const;
  return { conflict: false, result: diff.result } as const;
}
