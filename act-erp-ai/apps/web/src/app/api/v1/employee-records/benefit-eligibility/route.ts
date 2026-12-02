import { assessBenefitEligibility, effectiveEligibilityPolicy, ELIGIBILITY_TYPES } from "@/lib/benefit-eligibility";
import { db } from "@/lib/db";
import { businessDateOnly } from "@/lib/format";
import { dateOnlyToString } from "@/lib/time-rules";
import { hermesReporting } from "@/server/hermes-reporting";

export function GET(request: Request) {
  return hermesReporting(request, "benefit-eligibility:read", async () => {
    const employeeId = new URL(request.url).searchParams.get("employeeId");
    if (!employeeId || !/^[A-Za-z0-9_-]{1,80}$/.test(employeeId)) {
      return { response: Response.json({ error: "Provide a valid employee ID." }, { status: 400 }), target: "BenefitEligibility" };
    }

    const target = `Employee:${employeeId}`;
    const employee = await db.employee.findUnique({
      where: { id: employeeId },
      select: {
        dateOfHire: true,
        employmentStatus: true,
        eligibilityAssessments: {
          where: { benefitType: { in: [...ELIGIBILITY_TYPES] } },
          select: { benefitType: true, classification: true, serviceDate: true, confirmedAt: true },
        },
      },
    });
    if (!employee) return { response: new Response(null, { status: 404 }), target };

    const today = businessDateOnly();
    const eligibility = await Promise.all(ELIGIBILITY_TYPES.map(async (benefitType) => {
      const policies = await db.benefitEligibilityPolicy.findMany({
        where: {
          benefitType,
          effectiveFrom: { lte: today },
          OR: [{ effectiveTo: null }, { effectiveTo: { gt: today } }],
        },
        // Two matches are enough to detect conflicting active policies.
        take: 2,
        select: { id: true, benefitType: true, rule: true, effectiveFrom: true, effectiveTo: true, confirmed: true },
      });
      return {
        benefitType,
        ...assessBenefitEligibility({
          benefitType,
          hireDate: employee.dateOfHire,
          employmentStatus: employee.employmentStatus,
          policy: effectiveEligibilityPolicy(policies, benefitType, today),
          assessment: employee.eligibilityAssessments.find((row) => row.benefitType === benefitType) ?? null,
          today,
        }),
      };
    }));

    const asOf = dateOnlyToString(today);
    return {
      response: Response.json({ employeeId, asOf, eligibility }),
      target,
      metadata: { asOf, resultCount: eligibility.length },
    };
  });
}
