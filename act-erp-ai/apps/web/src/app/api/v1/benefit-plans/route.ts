import { db } from "@/lib/db";
import { dateOnlyToString } from "@/lib/time-rules";
import { createHermesPlan, updateHermesPlan } from "@/server/hermes-benefits-plans";
import { hermesReporting } from "@/server/hermes-reporting";

const pageSize = 50;

export function GET(request: Request) {
  return hermesReporting(request, "benefit-plans:read", async () => {
    const after = new URL(request.url).searchParams.get("after");
    if (after !== null && !/^[A-Za-z0-9_-]{1,80}$/.test(after)) {
      return { response: Response.json({ error: "Invalid pagination cursor." }, { status: 400 }), target: "BenefitPlan" };
    }

    const plans = await db.benefitPlan.findMany({
      where: after === null ? undefined : { id: { gt: after } },
      orderBy: { id: "asc" },
      take: pageSize + 1,
      select: {
        id: true,
        planCode: true,
        planDesignation: true,
        name: true,
        type: true,
        carrierName: true,
        planYearStart: true,
        planYearEnd: true,
        costPeriod: true,
        isActive: true,
      },
    });

    const benefitPlans = plans.slice(0, pageSize).map((plan) => ({
      ...plan,
      planYearStart: dateOnlyToString(plan.planYearStart),
      planYearEnd: dateOnlyToString(plan.planYearEnd),
    }));
    return {
      response: Response.json({ benefitPlans, nextCursor: plans.length > pageSize ? benefitPlans[pageSize - 1].id : null }),
      target: "BenefitPlan",
      metadata: { resultCount: benefitPlans.length },
    };
  });
}

export function POST(request: Request) {
  return hermesReporting(request, "benefit-plans:create", (context) => createHermesPlan(request, context));
}

export function PATCH(request: Request) {
  return hermesReporting(request, "benefit-plans:update", (context) => updateHermesPlan(request, context));
}
