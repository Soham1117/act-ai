import { db } from "@/lib/db";
import { uploadHermesEmployeeDocument } from "@/server/hermes-documents-employee-upload";
import { hermesReporting } from "@/server/hermes-reporting";
import { recordPage, recordPageQuery, recordPageSize, validRecordId } from "@/server/hermes-record-page";

export function GET(request: Request) {
  return hermesReporting(request, "employee-documents:read", async () => {
    const query = recordPageQuery(request);
    if (!query || !validRecordId(query.employeeId)) {
      return {
        response: Response.json({ error: "Provide a valid employee ID and pagination cursor." }, { status: 400 }),
        target: "Document",
      };
    }

    const { employeeId, after } = query;
    const target = `Employee:${employeeId}`;
    const employee = await db.employee.findUnique({
      where: { id: employeeId },
      select: {
        documents: {
          where: after ? { id: { gt: after } } : undefined,
          orderBy: { id: "asc" },
          take: recordPageSize + 1,
          select: { id: true, documentType: true, uploadedAt: true },
        },
      },
    });
    if (!employee) return { response: new Response(null, { status: 404 }), target };

    const { records, nextCursor } = recordPage(employee.documents);
    const documents = records;
    return {
      response: Response.json({ employeeId, documents, nextCursor }),
      target,
      metadata: { resultCount: records.length },
    };
  });
}

export function POST(request: Request) {
  return hermesReporting(request, "employee-documents:upload", (context) => uploadHermesEmployeeDocument(request, context));
}
