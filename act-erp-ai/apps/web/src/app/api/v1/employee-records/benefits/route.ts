import { db } from "@/lib/db";
import { dateOnlyToString } from "@/lib/time-rules";
import { hermesReporting } from "@/server/hermes-reporting";

const pageSize = 50;

export function GET(request: Request) {
  return hermesReporting(request, "benefit-enrollments:read", async () => {
    const params = new URL(request.url).searchParams;
    const employeeId = params.get("employeeId");
    const after = params.get("after");
    if (!employeeId || !/^[A-Za-z0-9_-]{1,80}$/.test(employeeId)
      || (after !== null && !/^[A-Za-z0-9_-]{1,80}$/.test(after))) {
      return { response: Response.json({ error: "Provide a valid employee ID and pagination cursor." }, { status: 400 }), target: "BenefitEnrollment" };
    }

    const target = `Employee:${employeeId}`;
    const result = await db.employee.findUnique({
      where: { id: employeeId },
      select: {
        benefitEnrollments: {
          where: after === null ? undefined : { id: { gt: after } },
          orderBy: { id: "asc" },
          take: pageSize + 1,
          select: {
            id: true,
            planId: true,
            tier: true,
            status: true,
            effectiveDate: true,
            endDate: true,
            confirmedAsOf: true,
          },
        },
      },
    });
    if (!result) return { response: new Response(null, { status: 404 }), target };

    const enrollments = result.benefitEnrollments.slice(0, pageSize).map((enrollment) => ({
      ...enrollment,
      effectiveDate: dateOnlyToString(enrollment.effectiveDate),
      endDate: enrollment.endDate ? dateOnlyToString(enrollment.endDate) : null,
      confirmedAsOf: dateOnlyToString(enrollment.confirmedAsOf),
    }));
    return {
      response: Response.json({
        employeeId,
        enrollments,
        nextCursor: result.benefitEnrollments.length > pageSize ? enrollments[pageSize - 1].id : null,
      }),
      target,
      metadata: { resultCount: enrollments.length },
    };
  });
}
