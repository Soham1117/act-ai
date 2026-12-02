import { db } from "@/lib/db";
import { dateOnlyToString } from "@/lib/time-rules";
import { hermesReporting } from "@/server/hermes-reporting";
import { recordPage, recordPageQuery, recordPageSize, validRecordId } from "@/server/hermes-record-page";

export function GET(request: Request) {
  return hermesReporting(request, "paystubs:read", async () => {
    const query = recordPageQuery(request);
    const params = new URL(request.url).searchParams;
    if (!query || !validRecordId(query.employeeId) ||
        params.getAll("employeeId").length !== 1 || params.getAll("after").length > 1) {
      return {
        response: Response.json({ error: "Provide one valid employee ID and a valid pagination cursor." }, { status: 400 }),
        target: "Payroll",
      };
    }

    const { employeeId, after } = query;
    const target = `Employee:${employeeId}`;
    const employee = await db.employee.findUnique({
      where: { id: employeeId },
      select: {
        payrollDocs: {
          where: {
            id: after ? { gt: after } : undefined,
            category: { in: ["Pay Stub", "Paystub", "Pay-Stub"], mode: "insensitive" },
          },
          orderBy: { id: "asc" },
          take: recordPageSize + 1,
          select: { id: true, payPeriodStart: true, payPeriodEnd: true, payDate: true },
        },
      },
    });
    if (!employee) return { response: new Response(null, { status: 404 }), target };

    const { records, nextCursor } = recordPage(employee.payrollDocs);
    const paystubs = records.map((stub) => ({
      id: stub.id,
      payPeriodStart: dateOnlyToString(stub.payPeriodStart),
      payPeriodEnd: dateOnlyToString(stub.payPeriodEnd),
      payDate: stub.payDate ? dateOnlyToString(stub.payDate) : null,
    }));
    return {
      response: Response.json({ employeeId, paystubs, nextCursor }),
      target,
      metadata: { resultCount: paystubs.length },
    };
  });
}
