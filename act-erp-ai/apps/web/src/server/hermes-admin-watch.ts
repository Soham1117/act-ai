import { z } from "zod";
import { db } from "@/lib/db";
import { applyAction } from "@/lib/watch/status";
import { claimHermesApproval } from "@/server/hermes-approval";
import type { HermesApprovalDefinition } from "@/server/hermes-approval-types";
import { recordPage, recordPageSize, validRecordId } from "@/server/hermes-record-page";
import { readExportInput } from "@/server/reporting-workbook";
import { decideProposal } from "@/server/watch/proposals";

type Context = { requestId: string; credentialId: string };
const recordId = z.string().regex(/^[A-Za-z0-9_-]{1,80}$/);

// ---- Proposal decisions (approval-gated) ----

export const decisionInputSchema = z.strictObject({
  action: z.enum(["APPROVE", "REJECT", "UNDO"]),
  /** The approving admin confirms the proposed clock-out is the actual time worked. Required to apply. */
  confirmedActualEnd: z.literal(true).optional(),
}).refine((input) => input.action !== "APPROVE" || input.confirmedActualEnd === true);
type DecisionInput = z.infer<typeof decisionInputSchema>;

export const decisionApproval: HermesApprovalDefinition<DecisionInput> = {
  operation: "watch-proposals:decide",
  resourceType: "WatchProposal",
  intent: "decide",
  label: "Apply, reject or undo a Watch clock-out proposal",
  input: decisionInputSchema,
  reason: "audit",
  async currentRevision(tx, targetId, input) {
    const proposal = await tx.watchProposal.findUnique({ where: { id: targetId }, select: { status: true, updatedAt: true } });
    const eligible = proposal && proposal.status === (input.action === "UNDO" ? "APPLIED" : "PENDING");
    return eligible ? { revision: proposal.updatedAt } : null;
  },
  async describe(tx, targetId, input) {
    const proposal = await tx.watchProposal.findUnique({ where: { id: targetId }, select: { proposedClockOut: true, reason: true } });
    const end = proposal?.proposedClockOut.toISOString() ?? "unknown";
    const effect = input.action === "APPROVE"
      ? `Close the open shift at ${end} (approving confirms this is the actual time worked; changes pay)`
      : input.action === "UNDO" ? "Reopen the shift closed by this proposal" : "Reject the draft; no hours change";
    return `${effect}. Draft reason: ${proposal?.reason ?? ""}`.slice(0, 500);
  },
};

const executeSchema = z.object({ proposalId: recordId, approvalId: z.uuid() });

class Rejected extends Error {}

/** Run a Watch proposal decision as the admin who approved the request. The approval is claimed in the decision transaction. */
export async function decideHermesProposal(request: Request, context: Context) {
  const body = await readExportInput(request);
  const { proposalId, approvalId, ...rest } = body && typeof body === "object" && !Array.isArray(body) ? body as Record<string, unknown> : {} as Record<string, unknown>;
  const ids = executeSchema.safeParse({ proposalId, approvalId });
  const parsed = decisionInputSchema.safeParse(rest);
  const target = ids.success ? `WatchProposal:${ids.data.proposalId}` : "WatchProposal";
  if (!ids.success || !parsed.success) {
    return { response: Response.json({ error: "Provide a proposal ID, approval ID and decision." }, { status: 400 }), target };
  }
  const input = parsed.data;
  const conflict = (error: string) => ({ response: Response.json({ error }, { status: 409 }), target, metadata: { approvalId: ids.data.approvalId } });

  const approval = await db.hermesOperationApproval.findUnique({ where: { id: ids.data.approvalId }, select: { approvedById: true } });
  const actor = approval ? await db.user.findUnique({ where: { id: approval.approvedById }, select: { id: true, email: true } }) : null;
  if (!actor) return conflict("The approval is invalid, expired, or already used.");

  let rejected = false;
  const result = await decideProposal(actor, { id: ids.data.proposalId, ...input }, {
    async beforeCommit(tx, proposal) {
      const claimed = await claimHermesApproval(tx, {
        id: ids.data.approvalId, operation: decisionApproval.operation, targetId: proposal.id, intent: decisionApproval.intent, input,
      });
      if (!claimed || claimed.approvedById !== actor.id || claimed.expectedUpdatedAt?.getTime() !== proposal.updatedAt.getTime()) {
        rejected = true;
        throw new Rejected();
      }
      await tx.auditLog.create({
        data: {
          actorEmail: "service:hermes", action: "hermes.watch-proposals:decide", resource: target,
          diff: { ...context, status: 200, approvalId: ids.data.approvalId, approvedById: actor.id, decision: input.action },
        },
      });
    },
  });
  if (rejected) return conflict("The approval is invalid, expired, already used, bound to a different decision, or the proposal changed.");
  if (!result.ok) return conflict(result.error);
  return { response: Response.json(result), target, auditPersisted: true as const };
}

// ---- Findings ----

const findingStatuses = ["OPEN", "ACKNOWLEDGED", "SNOOZED", "RESOLVED", "DISMISSED"] as const;
type FindingStatus = (typeof findingStatuses)[number];

export async function listHermesWatchFindings(request: Request) {
  const params = new URL(request.url).searchParams;
  const afters = params.getAll("after");
  const after = afters[0] ?? null;
  const status = params.get("status");
  const ruleId = params.get("ruleId");
  if (
    afters.length > 1 || (after !== null && !validRecordId(after)) || params.getAll("status").length > 1 ||
    (status !== null && !findingStatuses.includes(status as FindingStatus)) || (ruleId !== null && !/^[A-Za-z0-9_.-]{1,80}$/.test(ruleId))
  ) return { response: Response.json({ error: "Invalid query parameters." }, { status: 400 }), target: "WatchFinding" };

  const rows = await db.watchFinding.findMany({
    where: {
      status: status ? (status as FindingStatus) : { in: ["OPEN", "ACKNOWLEDGED", "SNOOZED"] },
      ...(ruleId ? { ruleId } : {}),
    },
    orderBy: [{ lastSeenAt: "desc" }, { id: "desc" }],
    ...(after ? { cursor: { id: after }, skip: 1 } : {}),
    take: recordPageSize + 1,
    select: {
      id: true, ruleId: true, severity: true, status: true, subjectType: true, subjectId: true, employeeId: true,
      title: true, detail: true, likelyCause: true, suggestedFix: true, evidence: true,
      firstSeenAt: true, lastSeenAt: true, snoozeUntil: true, handledNote: true,
    },
  });
  const { records: findings, nextCursor } = recordPage(rows);
  return { response: Response.json({ findings, nextCursor }), target: "WatchFinding", metadata: { resultCount: findings.length } };
}

const actSchema = z.strictObject({
  id: recordId,
  action: z.enum(["ACKNOWLEDGE", "SNOOZE_1D", "SNOOZE_7D", "DISMISS", "REOPEN"]),
  expectedStatus: z.enum(findingStatuses),
  /** The lastSeenAt Hermes read. WatchFinding has no updatedAt, so this is its revision token. */
  expectedLastSeenAt: z.iso.datetime(),
  note: z.string().trim().max(200).optional(),
});

class Stale extends Error {}

/** Acknowledge, snooze, dismiss or reopen one finding. Rechecks (RESOLVE) are not exposed. */
export async function actOnHermesFinding(request: Request, context: Context) {
  const parsed = actSchema.safeParse(await readExportInput(request));
  if (!parsed.success) {
    return { response: Response.json({ error: "Provide a finding ID, action, and its current status and lastSeenAt." }, { status: 400 }), target: "WatchFinding" };
  }
  const data = parsed.data;
  const target = `WatchFinding:${data.id}`;
  try {
    const status = await db.$transaction(async (tx) => {
      const finding = await tx.watchFinding.findUnique({ where: { id: data.id }, select: { status: true, ruleId: true, lastSeenAt: true } });
      if (!finding) return null;
      const next = finding.status === data.expectedStatus ? applyAction(finding.status, data.action, new Date()) : null;
      if (!next || finding.lastSeenAt.getTime() !== new Date(data.expectedLastSeenAt).getTime()) throw new Stale();
      const updated = await tx.watchFinding.updateMany({
        where: { id: data.id, status: finding.status, lastSeenAt: finding.lastSeenAt },
        data: { status: next.status, snoozeUntil: next.snoozeUntil, handledNote: data.note ? `Hermes: ${data.note}` : "Hermes", resolvedAt: null },
      });
      if (!updated.count) throw new Stale();
      await tx.auditLog.create({
        data: {
          actorEmail: "service:hermes", action: "hermes.watch-findings:act", resource: target,
          diff: { ...context, status: 200, ruleId: finding.ruleId, action: data.action, from: finding.status, to: next.status },
        },
      });
      return next.status;
    });
    if (!status) return { response: new Response(null, { status: 404 }), target };
    return { response: Response.json({ id: data.id, status }), target, auditPersisted: true as const };
  } catch (error) {
    if (!(error instanceof Stale)) throw error;
    return { response: Response.json({ error: "The finding changed or that action no longer applies." }, { status: 409 }), target };
  }
}
