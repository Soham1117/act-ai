import { db } from "@/lib/db";
import { dateOnlyToString } from "@/lib/time-rules";
import { hermesReporting } from "@/server/hermes-reporting";
import { recordPage, recordPageQuery, recordPageSize, validRecordId } from "@/server/hermes-record-page";
import { createHermesReimbursement } from "@/server/hermes-requests-create";

export function GET(request: Request) {
  return hermesReporting(request, "reimbursements:read", async () => {
    const query = recordPageQuery(request);
    if (!query || !validRecordId(query.employeeId)) {
      return {
        response: Response.json({ error: "Provide a valid employee ID and pagination cursor." }, { status: 400 }),
        target: "Reimbursement",
      };
    }

    const { employeeId, after } = query;
    const target = `Employee:${employeeId}`;
    const employee = await db.employee.findUnique({
      where: { id: employeeId },
      select: {
        reimbursements: {
          where: after ? { id: { gt: after } } : undefined,
          orderBy: { id: "asc" },
          take: recordPageSize + 1,
          select: { id: true, category: true, expenseDate: true, amount: true, currency: true, status: true, paidDate: true, paidAmount: true },
        },
      },
    });
    if (!employee) return { response: new Response(null, { status: 404 }), target };

    const { records, nextCursor } = recordPage(employee.reimbursements);
    const reimbursements = records.map((row) => ({ ...row, expenseDate: dateOnlyToString(row.expenseDate) }));
    return {
      response: Response.json({ employeeId, reimbursements, nextCursor }),
      target,
      metadata: { resultCount: records.length },
    };
  });
}

export function POST(request: Request) {
  return hermesReporting(request, "reimbursements:create", (context) => createHermesReimbursement(request, context));
}
