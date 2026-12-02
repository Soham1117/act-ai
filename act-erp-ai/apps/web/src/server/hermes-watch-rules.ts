import { db } from "@/lib/db";
import { RULE_LABELS } from "@/lib/watch/catalog";
import { ALL_JOBS } from "@/server/watch/jobs";

export function isWatchRule(ruleId: string) {
  return ALL_JOBS.some((rule) => rule.id === ruleId);
}

export async function listWatchRules() {
  const rules = await db.watchRuleConfig.findMany({
    where: { ruleId: { in: ALL_JOBS.map((rule) => rule.id) } },
    select: { ruleId: true, enabled: true, updatedAt: true },
  });
  const configs = new Map(rules.map((rule) => [rule.ruleId, rule]));
  return ALL_JOBS.map(({ id, defaultEnabled }) => {
    const config = configs.get(id);
    return {
      ruleId: id,
      label: RULE_LABELS[id]?.label ?? id,
      enabled: config?.enabled ?? defaultEnabled ?? true,
      updatedAt: config?.updatedAt ?? null,
    };
  });
}
