import { z } from "zod";
import { hermesReporting } from "@/server/hermes-reporting";
import { readExportInput } from "@/server/reporting-workbook";
import { toggleApprovedWatchRule } from "@/server/hermes-watch-approval";
import { isWatchRule, listWatchRules } from "@/server/hermes-watch-rules";

const toggleSchema = z.strictObject({
  approvalId: z.uuid(),
  ruleId: z.string().min(1).max(80),
  enabled: z.boolean(),
});

export function GET(request: Request) {
  return hermesReporting(request, "watch-rules:read", async () => {
    const rules = await listWatchRules();
    return {
      response: Response.json({ rules }),
      target: "WatchRuleConfig",
      metadata: { resultCount: rules.length },
    };
  });
}

export function PATCH(request: Request) {
  return hermesReporting(request, "watch-rules:toggle", async (context) => {
    const input = toggleSchema.safeParse(await readExportInput(request));
    if (!input.success || !isWatchRule(input.data.ruleId)) {
      return { response: Response.json({ error: "Provide an approval ID, known rule ID, and enabled state." }, { status: 400 }) };
    }
    const { approvalId, ruleId, enabled } = input.data;
    const target = `WatchRuleConfig:${ruleId}`;
    const saved = await toggleApprovedWatchRule({ ...input.data, ...context });
    if (!saved) {
      return {
        response: Response.json({ error: "The approval is invalid, expired, already used, or the rule has changed." }, { status: 409 }),
        target,
        metadata: { approvalId },
      };
    }
    return { response: Response.json({ ruleId, enabled }), target, auditPersisted: true };
  });
}
