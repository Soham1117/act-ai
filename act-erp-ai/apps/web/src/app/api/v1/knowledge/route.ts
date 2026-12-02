import { db } from "@/lib/db";
import { hermesReporting } from "@/server/hermes-reporting";
import { recordPage, recordPageQuery, recordPageSize } from "@/server/hermes-record-page";

/** Knowledge document metadata only. File content and storage keys are never returned. */
export function GET(request: Request) {
  return hermesReporting(request, "knowledge-documents:read", async () => {
    const query = recordPageQuery(request);
    const target = "KnowledgeDocument";
    if (!query) return { response: Response.json({ error: "Provide a valid pagination cursor." }, { status: 400 }), target };

    const rows = await db.knowledgeDocument.findMany({
      where: { id: query.after ? { gt: query.after } : undefined },
      orderBy: { id: "asc" },
      take: recordPageSize + 1,
      select: { id: true, title: true, fileKind: true, visibility: true, status: true, failureReason: true, createdAt: true, updatedAt: true },
    });
    const { records, nextCursor } = recordPage(rows);
    return { response: Response.json({ documents: records, nextCursor }), target, metadata: { resultCount: records.length } };
  });
}
