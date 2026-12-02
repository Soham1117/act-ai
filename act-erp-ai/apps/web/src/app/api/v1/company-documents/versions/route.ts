import { db } from "@/lib/db";
import { hermesReporting } from "@/server/hermes-reporting";
import { recordPage, recordPageQuery, recordPageSize } from "@/server/hermes-record-page";

/** Version metadata only, drafts included, so a draft can be proposed for approval. No file content. */
export function GET(request: Request) {
  return hermesReporting(request, "company-document-versions:read", async () => {
    const query = recordPageQuery(request);
    const status = new URL(request.url).searchParams.get("status");
    const target = "CompanyDocumentVersion";
    if (!query || (status !== null && status !== "DRAFT" && status !== "APPROVED")) {
      return { response: Response.json({ error: "Provide a valid status (DRAFT or APPROVED) and pagination cursor." }, { status: 400 }), target };
    }

    const rows = await db.companyDocumentVersion.findMany({
      where: { id: query.after ? { gt: query.after } : undefined, status: status ?? undefined },
      orderBy: { id: "asc" },
      take: recordPageSize + 1,
      select: {
        id: true, documentId: true, version: true, status: true, purpose: true, sha256: true, sizeBytes: true, createdAt: true,
        document: { select: { title: true, category: true, isArchived: true } },
      },
    });
    const { records, nextCursor } = recordPage(rows);
    return { response: Response.json({ versions: records, nextCursor }), target, metadata: { resultCount: records.length } };
  });
}
