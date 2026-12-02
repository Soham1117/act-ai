import { Prisma } from "@prisma/client";
import { db } from "@/lib/db";
import { claimHermesApproval } from "@/server/hermes-approval";

class StaleWatchRule extends Error {}

export async function toggleApprovedWatchRule({
  approvalId, ruleId, enabled, requestId, credentialId,
}: {
  approvalId: string;
  ruleId: string;
  enabled: boolean;
  requestId: string;
  credentialId: string;
}) {
  try {
    return await db.$transaction(async (tx) => {
      const approval = await claimHermesApproval(tx, {
        id: approvalId, operation: "watch-rules:toggle", targetId: ruleId, intent: enabled ? "enable" : "disable",
      });
      if (!approval) return false;

      if (approval.expectedUpdatedAt) {
        const updated = await tx.watchRuleConfig.updateMany({
          where: { ruleId, updatedAt: approval.expectedUpdatedAt },
          data: { enabled, updatedById: null },
        });
        if (!updated.count) throw new StaleWatchRule();
      } else {
        await tx.watchRuleConfig.create({ data: { ruleId, enabled } });
      }

      await tx.auditLog.create({
        data: {
          actorEmail: "service:hermes",
          action: "hermes.watch-rules:toggle",
          resource: `WatchRuleConfig:${ruleId}`,
          diff: { requestId, credentialId, status: 200, approvalId, approvedById: approval.approvedById, enabled },
        },
      });
      return true;
    });
  } catch (error) {
    if (error instanceof StaleWatchRule ||
        (error instanceof Prisma.PrismaClientKnownRequestError && error.code === "P2002")) return false;
    throw error;
  }
}
