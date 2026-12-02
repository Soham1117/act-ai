import { db } from "@/lib/db";
import { dateOnlyToString } from "@/lib/time-rules";
import { hermesReporting } from "@/server/hermes-reporting";
import { recordPage, recordPageQuery, recordPageSize, validRecordId } from "@/server/hermes-record-page";
import { createHermesLeave } from "@/server/hermes-requests-create";

export function GET(request: Request) {
  return hermesReporting(request, "leave-requests:read", async () => {
    const query = recordPageQuery(request);
    if (!query || !validRecordId(query.employeeId)) {
      return {
        response: Response.json({ error: "Provide a valid employee ID and pagination cursor." }, { status: 400 }),
        target: "LeaveRequest",
      };
    }

    const { employeeId, after } = query;
    const target = `Employee:${employeeId}`;
    const employee = await db.employee.findUnique({
      where: { id: employeeId },
      select: {
        leaveRequests: {
          where: after ? { id: { gt: after } } : undefined,
          orderBy: { id: "asc" },
          take: recordPageSize + 1,
          select: { id: true, startDate: true, endDate: true, totalDays: true, startHalfDay: true, endHalfDay: true, status: true },
        },
      },
    });
    if (!employee) return { response: new Response(null, { status: 404 }), target };

    const { records, nextCursor } = recordPage(employee.leaveRequests);
    const leaveRequests = records.map((row) => ({ ...row, startDate: dateOnlyToString(row.startDate), endDate: dateOnlyToString(row.endDate) }));
    return {
      response: Response.json({ employeeId, leaveRequests, nextCursor }),
      target,
      metadata: { resultCount: records.length },
    };
  });
}

export function POST(request: Request) {
  return hermesReporting(request, "leave-requests:create", (context) => createHermesLeave(request, context));
}
