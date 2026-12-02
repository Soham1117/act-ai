import { createHash } from "node:crypto";
import type { Prisma } from "@prisma/client";

function canonical(value: unknown): unknown {
  if (Array.isArray(value)) return value.map(canonical);
  if (value && typeof value === "object") {
    return Object.fromEntries(Object.keys(value).sort().map((key) => [key, canonical((value as Record<string, unknown>)[key])]));
  }
  return value;
}

/** Stable digest of an operation input, independent of key order. */
export function hermesInputDigest(input: unknown) {
  return createHash("sha256").update(JSON.stringify(canonical(input))).digest("hex");
}

/**
 * Claim a one-time approval inside the mutation transaction. Pass `input` (the parsed body without
 * approvalId) for operations approved through an approval request; the approval only matches that exact input.
 */
export async function claimHermesApproval(
  tx: Prisma.TransactionClient,
  input: { id: string; operation: string; targetId: string; intent: string; input?: unknown },
) {
  const approval = await tx.hermesOperationApproval.findUnique({ where: { id: input.id } });
  const digest = input.input === undefined ? null : hermesInputDigest(input.input);
  if (!approval || approval.operation !== input.operation || approval.targetId !== input.targetId ||
      approval.intent !== input.intent || (approval.inputDigest ?? null) !== digest) return null;

  const now = new Date();
  const claimed = await tx.hermesOperationApproval.updateMany({
    where: { id: input.id, consumedAt: null, expiresAt: { gt: now } },
    data: { consumedAt: now },
  });
  return claimed.count ? approval : null;
}
