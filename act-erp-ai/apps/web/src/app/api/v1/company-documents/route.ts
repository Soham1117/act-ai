import { db } from "@/lib/db";
import { hermesCompanyDocumentVersions } from "@/server/hermes-company-documents";
import { hermesReporting } from "@/server/hermes-reporting";
import { recordPage, recordPageQuery, recordPageSize } from "@/server/hermes-record-page";

export function GET(request: Request) {
  return hermesReporting(request, "company-documents:read", async () => {
    const query = recordPageQuery(request);
    const target = "CompanyDocumentVersion";
    if (!query) {
      return {
        response: Response.json({ error: "Provide a valid pagination cursor." }, { status: 400 }),
        target,
      };
    }

    const rows = await db.companyDocumentVersion.findMany({
      where: {
        id: query.after ? { gt: query.after } : undefined,
        ...hermesCompanyDocumentVersions,
      },
      orderBy: { id: "asc" },
      take: recordPageSize + 1,
      select: {
        id: true, documentId: true, version: true, purpose: true,
        document: { select: { title: true, category: true } },
      },
    });
    const { records, nextCursor } = recordPage(rows);
    return {
      response: Response.json({ versions: records, nextCursor }),
      target,
      metadata: { resultCount: records.length },
    };
  });
}
