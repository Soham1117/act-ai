import type { Prisma } from "@prisma/client";
import { db } from "@/lib/db";
import { enqueueIngestion } from "@/lib/queue";

/**
 * Enqueue ingestion; if the queue is unreachable, mark the document FAILED with
 * a reason (instead of leaving it QUEUED forever) so it is visible and retryable.
 */
export async function enqueueOrMarkFailed(documentId: string): Promise<boolean> {
  try {
    await enqueueIngestion(documentId);
    return true;
  } catch (e) {
    console.error("[knowledge] enqueue failed for", documentId, e);
    await db.knowledgeDocument
      .update({
        where: { id: documentId },
        data: {
          status: "FAILED",
          failureReason: "Could not start processing (queue unavailable). Use Retry.",
        },
      })
      .catch((e2) => console.error("[knowledge] could not mark FAILED", e2));
    return false;
  }
}

/** Replaces every per-user read grant on a knowledge document. */
export async function replaceKnowledgeGrants(tx: Prisma.TransactionClient, documentId: string, userIds: string[], grantedById: string) {
  await tx.documentGrant.deleteMany({ where: { documentId } });
  await tx.documentGrant.createMany({
    data: userIds.map((uid) => ({ documentId, userId: uid, grantedById })),
    skipDuplicates: true,
  });
}
