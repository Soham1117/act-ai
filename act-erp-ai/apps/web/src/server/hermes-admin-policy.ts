import { Prisma } from "@prisma/client";
import { z } from "zod";
import { db } from "@/lib/db";
import { POLICY_FIELDS, parsePolicyForm, type PolicyNumberKey } from "@/lib/watch/catalog";
import { DEFAULT_POLICY, mergePolicy, type WatchPolicy } from "@/lib/watch/types";
import { claimHermesApproval } from "@/server/hermes-approval";
import type { HermesApprovalDefinition } from "@/server/hermes-approval-types";
import { readExportInput } from "@/server/reporting-workbook";

type Context = { requestId: string; credentialId: string };
const keys = POLICY_FIELDS.map((field) => field.key) as [PolicyNumberKey, ...PolicyNumberKey[]];

function validPatch(input: { numbers?: Partial<Record<PolicyNumberKey, number>>; recipients?: string }) {
  return parsePolicyForm({
    numbers: { ...DEFAULT_POLICY, ...input.numbers },
    recipients: input.recipients ?? DEFAULT_POLICY.digestRecipientEmails.join(","),
  }).ok;
}

/** Only the fields to change. Ranges and recipient emails use the same rules as the Watch rules screen. */
export const policyInputSchema = z.strictObject({
  numbers: z.partialRecord(z.enum(keys), z.number()).optional(),
  recipients: z.string().trim().min(3).max(300).optional(),
}).refine((input) => (input.numbers && Object.keys(input.numbers).length > 0) || input.recipients !== undefined)
  .refine(validPatch);
type PolicyInput = z.infer<typeof policyInputSchema>;

class Conflict extends Error {}

export const policyApproval: HermesApprovalDefinition<PolicyInput> = {
  operation: "watch-policy:update",
  resourceType: "WatchRuleConfig",
  intent: "update",
  label: "Change Watch thresholds or digest recipients",
  input: policyInputSchema,
  reason: "audit",
  async currentRevision(tx, targetId) {
    if (targetId !== "policy") return null;
    const row = await tx.watchRuleConfig.findUnique({ where: { ruleId: "policy" }, select: { updatedAt: true } });
    return { revision: row?.updatedAt ?? null };
  },
  async describe(_tx, _targetId, input) {
    const numbers = Object.entries(input.numbers ?? {}).map(([key, value]) => `${key}=${value}`);
    return `Watch policy: ${[...numbers, ...(input.recipients ? ["digest recipients"] : [])].join(", ")}`.slice(0, 500);
  },
};

export async function readHermesPolicy() {
  const row = await db.watchRuleConfig.findUnique({ where: { ruleId: "policy" }, select: { params: true, updatedAt: true } });
  const { digestRecipientEmails, ...numbers } = mergePolicy(row?.params);
  return {
    numbers,
    digestRecipientEmails,
    updatedAt: row?.updatedAt ?? null,
    fields: POLICY_FIELDS.map(({ key, unit, min, max }) => ({ key, unit, min, max })),
  };
}

export async function updateHermesPolicy(request: Request, context: Context) {
  const body = await readExportInput(request);
  const { approvalId, ...changes } = body && typeof body === "object" && !Array.isArray(body) ? body : { approvalId: undefined };
  const parsedInput = policyInputSchema.safeParse(changes);
  const parsedId = z.uuid().safeParse(approvalId);
  const target = "WatchRuleConfig:policy";
  if (!parsedInput.success || !parsedId.success) {
    return { response: Response.json({ error: "Provide an approval ID and policy changes." }, { status: 400 }), target };
  }
  const input = parsedInput.data;

  try {
    const changed = await db.$transaction(async (tx) => {
      const approval = await claimHermesApproval(tx, {
        id: parsedId.data, operation: policyApproval.operation, targetId: "policy", intent: policyApproval.intent, input,
      });
      if (!approval) throw new Conflict();
      const row = await tx.watchRuleConfig.findUnique({ where: { ruleId: "policy" } });
      const before: WatchPolicy = mergePolicy(row?.params);
      const result = parsePolicyForm({
        numbers: { ...before, ...input.numbers },
        recipients: input.recipients ?? before.digestRecipientEmails.join(","),
      });
      if (!result.ok) throw new Conflict();
      const params = result.policy as unknown as Prisma.InputJsonObject;

      if (approval.expectedUpdatedAt) {
        const updated = await tx.watchRuleConfig.updateMany({
          where: { ruleId: "policy", updatedAt: approval.expectedUpdatedAt },
          data: { params, updatedById: null },
        });
        if (!updated.count) throw new Conflict();
      } else {
        await tx.watchRuleConfig.create({ data: { ruleId: "policy", enabled: true, params } });
      }

      const diffs = Object.fromEntries(
        keys.filter((key) => result.policy[key] !== before[key]).map((key) => [key, { from: before[key], to: result.policy[key] }]),
      );
      await tx.auditLog.create({
        data: {
          actorEmail: "service:hermes",
          action: "hermes.watch-policy:update",
          resource: target,
          diff: {
            ...context, status: 200, approvalId: parsedId.data, approvedById: approval.approvedById, changes: diffs,
            recipientCount: result.policy.digestRecipientEmails.length,
            recipientsChanged: result.policy.digestRecipientEmails.join() !== before.digestRecipientEmails.join(),
          },
        },
      });
      return diffs;
    });
    return { response: Response.json({ changes: changed }), target, auditPersisted: true as const };
  } catch (error) {
    if (error instanceof Conflict || (error instanceof Prisma.PrismaClientKnownRequestError && error.code === "P2002")) {
      return {
        response: Response.json({ error: "The approval is invalid, expired, already used, bound to different changes, or the policy has changed." }, { status: 409 }),
        target,
        metadata: { approvalId: parsedId.success ? parsedId.data : "" },
      };
    }
    throw error;
  }
}
