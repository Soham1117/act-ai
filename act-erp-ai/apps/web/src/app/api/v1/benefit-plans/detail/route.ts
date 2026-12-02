import { readPlanDetail } from "@/server/hermes-benefits-plans";
import { hermesReporting } from "@/server/hermes-reporting";

export function GET(request: Request) {
  return hermesReporting(request, "benefit-plan-pricing:read", async () => {
    const id = new URL(request.url).searchParams.get("id");
    if (!id || !/^[A-Za-z0-9_-]{1,80}$/.test(id)) {
      return { response: Response.json({ error: "Provide a valid plan ID." }, { status: 400 }), target: "BenefitPlan" };
    }
    const plan = await readPlanDetail(id);
    const target = `BenefitPlan:${id}`;
    return plan ? { response: Response.json({ plan }), target } : { response: new Response(null, { status: 404 }), target };
  });
}
