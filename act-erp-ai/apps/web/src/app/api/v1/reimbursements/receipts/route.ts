import { db } from "@/lib/db";
import { hermesReporting } from "@/server/hermes-reporting";
import { recordPage, recordPageQuery, recordPageSize, validRecordId } from "@/server/hermes-record-page";
import { uploadHermesReceipt } from "@/server/hermes-requests-create";

export function GET(request: Request) {
  return hermesReporting(request, "reimbursement-receipts:read", async () => {
    const query = recordPageQuery(request);
    const reimbursementId = new URL(request.url).searchParams.get("reimbursementId");
    if (!query || !validRecordId(query.employeeId) || !validRecordId(reimbursementId)) {
      return {
        response: Response.json({ error: "Provide valid employee and reimbursement IDs and a valid pagination cursor." }, { status: 400 }),
        target: "ReimbursementReceipt",
      };
    }

    const { employeeId, after } = query;
    const target = `Reimbursement:${reimbursementId}`;
    const claim = await db.reimbursement.findFirst({
      where: { id: reimbursementId, employeeId },
      select: {
        receipts: {
          where: after ? { id: { gt: after } } : undefined,
          orderBy: { id: "asc" },
          take: recordPageSize + 1,
          select: { id: true, fileSize: true, mimeType: true, uploadedAt: true },
        },
      },
    });
    if (!claim) return { response: new Response(null, { status: 404 }), target };

    const { records, nextCursor } = recordPage(claim.receipts);
    return {
      response: Response.json({ employeeId, reimbursementId, receipts: records, nextCursor }),
      target,
      metadata: { resultCount: records.length },
    };
  });
}

export function POST(request: Request) {
  return uploadHermesReceipt(request);
}
