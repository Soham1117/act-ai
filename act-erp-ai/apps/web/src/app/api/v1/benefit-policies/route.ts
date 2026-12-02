import { z } from "zod";
import { ELIGIBILITY_TYPES } from "@/lib/benefit-eligibility";
import { db } from "@/lib/db";
import { dateOnlyToString } from "@/lib/time-rules";
import { runApprovedBenefitWrite } from "@/server/hermes-benefits-approved";
import { savePolicy } from "@/server/hermes-benefits-policies";
import { hermesReporting } from "@/server/hermes-reporting";

const pageSize = 50;
const query = z.object({
  after: z.string().regex(/^[A-Za-z0-9_-]{1,80}$/).nullable(),
  benefitType: z.enum(ELIGIBILITY_TYPES).nullable(),
});

export function GET(request: Request) {
  return hermesReporting(request, "benefit-policies:read", async () => {
    const params = new URL(request.url).searchParams;
    const input = query.safeParse({ after: params.get("after"), benefitType: params.get("benefitType") });
    if (!input.success) {
      return { response: Response.json({ error: "Invalid benefit type or pagination cursor." }, { status: 400 }), target: "BenefitEligibilityPolicy" };
    }
    const { after, benefitType } = input.data;
    const rows = await db.benefitEligibilityPolicy.findMany({
      where: { ...(benefitType ? { benefitType } : {}), ...(after ? { id: { gt: after } } : {}) },
      orderBy: { id: "asc" },
      take: pageSize + 1,
      select: { id: true, benefitType: true, rule: true, effectiveFrom: true, effectiveTo: true, confirmed: true, updatedAt: true },
    });
    const policies = rows.slice(0, pageSize).map((row) => ({
      ...row,
      effectiveFrom: dateOnlyToString(row.effectiveFrom),
      effectiveTo: row.effectiveTo ? dateOnlyToString(row.effectiveTo) : null,
    }));
    return {
      response: Response.json({ policies, nextCursor: rows.length > pageSize ? policies[pageSize - 1].id : null }),
      target: "BenefitEligibilityPolicy",
      metadata: { resultCount: policies.length },
    };
  });
}

/** targetId is `<BENEFIT_TYPE>-<effectiveFrom>`, e.g. MEDICAL-2027-01-01. */
export function POST(request: Request) {
  return hermesReporting(request, "benefit-policies:save", (context) => runApprovedBenefitWrite(request, context, savePolicy));
}
