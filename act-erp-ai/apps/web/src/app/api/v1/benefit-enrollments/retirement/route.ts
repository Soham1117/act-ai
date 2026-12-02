import { db } from "@/lib/db";
import { dateOnlyToString } from "@/lib/time-rules";
import { runApprovedBenefitWrite } from "@/server/hermes-benefits-approved";
import { createElection } from "@/server/hermes-benefits-enrollments";
import { hermesReporting } from "@/server/hermes-reporting";

const pageSize = 50;
const idPattern = /^[A-Za-z0-9_-]{1,80}$/;

export function GET(request: Request) {
  return hermesReporting(request, "retirement-elections:read", async () => {
    const params = new URL(request.url).searchParams;
    const employeeId = params.get("employeeId");
    const after = params.get("after");
    if (!employeeId || !idPattern.test(employeeId) || (after !== null && !idPattern.test(after))) {
      return { response: Response.json({ error: "Provide a valid employee ID and pagination cursor." }, { status: 400 }), target: "RetirementElection" };
    }
    const target = `Employee:${employeeId}`;
    const result = await db.employee.findUnique({
      where: { id: employeeId },
      select: {
        retirementElections: {
          where: after === null ? undefined : { id: { gt: after } },
          orderBy: { id: "asc" },
          take: pageSize + 1,
          select: {
            id: true, planId: true, status: true, preTaxPercent: true, rothPercent: true, flatAmountPerPay: true,
            effectiveDate: true, endDate: true, confirmedAsOf: true,
          },
        },
      },
    });
    if (!result) return { response: new Response(null, { status: 404 }), target };
    const elections = result.retirementElections.slice(0, pageSize).map((row) => ({
      ...row,
      preTaxPercent: row.preTaxPercent === null ? null : Number(row.preTaxPercent),
      rothPercent: row.rothPercent === null ? null : Number(row.rothPercent),
      flatAmountPerPay: row.flatAmountPerPay === null ? null : Number(row.flatAmountPerPay),
      effectiveDate: dateOnlyToString(row.effectiveDate),
      endDate: row.endDate ? dateOnlyToString(row.endDate) : null,
      confirmedAsOf: dateOnlyToString(row.confirmedAsOf),
    }));
    return {
      response: Response.json({
        employeeId, elections,
        nextCursor: result.retirementElections.length > pageSize ? elections[pageSize - 1].id : null,
      }),
      target,
      metadata: { resultCount: elections.length },
    };
  });
}

export function POST(request: Request) {
  return hermesReporting(request, "retirement-elections:create", (context) => runApprovedBenefitWrite(request, context, createElection));
}
