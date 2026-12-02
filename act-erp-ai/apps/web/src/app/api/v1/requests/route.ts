import { db } from "@/lib/db";
import { hermesReporting } from "@/server/hermes-reporting";
import { recordPage, recordPageQuery, recordPageSize, validRecordId } from "@/server/hermes-record-page";
import { createHermesRequest } from "@/server/hermes-requests-create";

export function GET(request: Request) {
  return hermesReporting(request, "requests:read", async () => {
    const query = recordPageQuery(request);
    if (!query || !validRecordId(query.employeeId)) {
      return {
        response: Response.json({ error: "Provide a valid employee ID and pagination cursor." }, { status: 400 }),
        target: "Request",
      };
    }

    const { employeeId, after } = query;
    const target = `Employee:${employeeId}`;
    const employee = await db.employee.findUnique({
      where: { id: employeeId },
      select: {
        requests: {
          where: after ? { id: { gt: after } } : undefined,
          orderBy: { id: "asc" },
          take: recordPageSize + 1,
          select: { id: true, type: true, title: true, status: true, createdAt: true, updatedAt: true },
        },
      },
    });
    if (!employee) return { response: new Response(null, { status: 404 }), target };

    const { records, nextCursor } = recordPage(employee.requests);
    return {
      response: Response.json({ employeeId, requests: records, nextCursor }),
      target,
      metadata: { resultCount: records.length },
    };
  });
}

export function POST(request: Request) {
  return hermesReporting(request, "requests:create", (context) => createHermesRequest(request, context));
}
