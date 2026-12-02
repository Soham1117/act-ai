import { revalidatePath } from "next/cache";
import { z } from "zod";
import { aiEnabled } from "@/lib/features";
import { db } from "@/lib/db";
import { enqueueOrMarkFailed } from "@/server/document-knowledge";
import { hermesReporting } from "@/server/hermes-reporting";
import { readExportInput } from "@/server/reporting-workbook";

const schema = z.strictObject({ documentId: z.string().regex(/^[A-Za-z0-9_-]{1,80}$/) });

/** Retry ingestion of a FAILED or stuck QUEUED document. Idempotent: a READY document is refused. */
export function POST(request: Request) {
  return hermesReporting(request, "knowledge-documents:retry", async () => {
    const input = schema.safeParse(await readExportInput(request));
    if (!input.success) return { response: new Response(null, { status: 400 }), target: "KnowledgeDocument" };
    const target = `KnowledgeDocument:${input.data.documentId}`;
    if (!aiEnabled) return { response: Response.json({ error: "The knowledge base is not enabled." }, { status: 409 }), target };

    const doc = await db.knowledgeDocument.findUnique({ where: { id: input.data.documentId }, select: { id: true, status: true } });
    if (!doc) return { response: new Response(null, { status: 404 }), target };
    if (doc.status === "READY") return { response: Response.json({ error: "That document is already processed." }, { status: 409 }), target };

    await db.knowledgeDocument.update({ where: { id: doc.id }, data: { status: "QUEUED", failureReason: null } });
    const enqueued = await enqueueOrMarkFailed(doc.id);
    try {
      revalidatePath("/admin/knowledge");
    } catch {
      console.error("[hermes] knowledge cache invalidation failed");
    }
    return {
      response: Response.json({ documentId: doc.id, enqueued }, { status: enqueued ? 200 : 503 }),
      target,
      metadata: { previousStatus: doc.status, enqueued: String(enqueued) },
    };
  });
}
