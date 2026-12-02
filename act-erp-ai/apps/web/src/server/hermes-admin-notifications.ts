import { createHash } from "node:crypto";
import { revalidatePath } from "next/cache";
import { z } from "zod";
import { db } from "@/lib/db";
import { claimHermesApproval } from "@/server/hermes-approval";
import type { HermesApprovalDefinition } from "@/server/hermes-approval-types";
import { recordPage, recordPageSize, validRecordId } from "@/server/hermes-record-page";
import { createBroadcast, resolveBroadcastRecipients } from "@/server/notification-broadcast";
import { readExportInput } from "@/server/reporting-workbook";

type Context = { requestId: string; credentialId: string };
const recordId = z.string().regex(/^[A-Za-z0-9_-]{1,80}$/);
const unique = (ids: string[]) => new Set(ids).size === ids.length;
const copy = {
  type: z.enum(["COMPANY", "ANNOUNCEMENT", "POLICY", "OTHER"]),
  title: z.string().trim().min(2).max(80),
  message: z.string().trim().min(2).max(300),
  priority: z.enum(["LOW", "MEDIUM", "HIGH", "URGENT"]),
  link: z.url({ protocol: /^https$/ }).max(150).optional(),
};

// Request bodies are capped at 1 KiB by readExportInput, which also bounds these lists.
export const sendSchema = z.strictObject({
  ...copy,
  employeeIds: z.array(recordId).min(1).max(10).refine(unique),
});

export const broadcastInputSchema = z.strictObject({
  ...copy,
  departmentIds: z.array(recordId).min(1).max(5).refine(unique).optional(),
});
const broadcastSchema = z.strictObject({ ...broadcastInputSchema.shape, approvalId: z.uuid() });

const receiptSchema = z.object({ notificationId: z.string(), payloadHash: z.string(), recipientCount: z.number() });
const digest = (value: string) => createHash("sha256").update(value).digest("hex");

class Rejected extends Error {
  constructor(readonly status: number, message: string) { super(message); }
}

export const broadcastApproval: HermesApprovalDefinition<z.infer<typeof broadcastInputSchema>> = {
  operation: "notifications:broadcast",
  resourceType: "Notification",
  intent: "broadcast",
  label: "Broadcast a notification to employees",
  input: broadcastInputSchema,
  reason: "audit",
  currentRevision: async () => ({ revision: null }),
  async describe(tx, _targetId, input) {
    const recipients = await resolveBroadcastRecipients(tx, { ...input, link: input.link ?? "" });
    const audience = input.departmentIds
      ? `${recipients.length} active employees in ${input.departmentIds.length} department(s)`
      : `all ${recipients.length} active employees`;
    return `Notify ${audience}: "${input.title}" (${input.type}, ${input.priority})`;
  },
};

export async function listHermesNotifications(request: Request) {
  const afters = new URL(request.url).searchParams.getAll("after");
  const after = afters[0] ?? null;
  if (afters.length > 1 || (after !== null && !validRecordId(after))) {
    return { response: Response.json({ error: "Invalid pagination cursor." }, { status: 400 }), target: "Notification" };
  }
  const rows = await db.notification.findMany({
    orderBy: [{ createdAt: "desc" }, { id: "desc" }],
    ...(after ? { cursor: { id: after }, skip: 1 } : {}),
    take: recordPageSize + 1,
    select: {
      id: true, type: true, title: true, message: true, priority: true, link: true, createdAt: true,
      _count: { select: { recipients: true } },
    },
  });
  const { records, nextCursor } = recordPage(rows);
  const notifications = records.map(({ _count, ...notification }) => ({ ...notification, recipientCount: _count.recipients }));
  return {
    response: Response.json({ notifications, nextCursor }),
    target: "Notification",
    metadata: { resultCount: notifications.length },
  };
}

function bad(error: string, target: string) {
  return { response: Response.json({ error }, { status: 400 }), target };
}

function refresh(requestId: string) {
  try {
    revalidatePath("/admin/notifications");
    revalidatePath("/dashboard/notifications");
  } catch {
    console.error("[hermes] notification revalidation failed", { requestId });
  }
}

/** Notify up to 10 named active employees. A replay with the same Idempotency-Key returns the first result. */
export async function sendHermesNotification(request: Request, context: Context) {
  const key = request.headers.get("Idempotency-Key") ?? "";
  const input = sendSchema.safeParse(await readExportInput(request));
  if (!/^[A-Za-z0-9_-]{16,80}$/.test(key) || !input.success) {
    return bad("Provide a valid Idempotency-Key and notification payload.", "Notification");
  }
  const data = input.data;
  const receiptId = `hermes-notification-${digest(key)}`;
  const payloadHash = digest(JSON.stringify(data));
  try {
    const outcome = await db.$transaction(async (tx) => {
      await tx.$executeRaw`SELECT pg_advisory_xact_lock(1373149518, hashtext(${receiptId}))`;
      const prior = await tx.auditLog.findUnique({ where: { id: receiptId }, select: { diff: true } });
      if (prior) {
        const parsed = receiptSchema.parse(prior.diff);
        if (parsed.payloadHash !== payloadHash) throw new Rejected(409, "That Idempotency-Key was already used with a different notification.");
        return { id: parsed.notificationId, recipientCount: parsed.recipientCount, replay: true };
      }
      const active = await tx.employee.findMany({ where: { id: { in: data.employeeIds }, employmentStatus: "ACTIVE" }, select: { id: true } });
      if (active.length !== data.employeeIds.length) throw new Rejected(422, "Every recipient must be an existing active employee.");
      const created = await createBroadcast(tx, { ...data, link: data.link ?? "" }, null, active);
      await tx.auditLog.create({
        data: {
          id: receiptId, actorEmail: "service:hermes", action: "hermes.notifications:send", resource: `Notification:${created.id}`,
          diff: { ...context, status: 201, notificationId: created.id, payloadHash, recipientCount: active.length, type: data.type, title: data.title },
        },
      });
      return { id: created.id, recipientCount: active.length, replay: false };
    }, { isolationLevel: "ReadCommitted", maxWait: 10_000, timeout: 20_000 });

    const target = `Notification:${outcome.id}`;
    const body = { id: outcome.id, recipientCount: outcome.recipientCount };
    if (outcome.replay) return { response: Response.json(body), target, metadata: { replay: "true" } };
    refresh(context.requestId);
    return { response: Response.json(body, { status: 201 }), target, auditPersisted: true as const };
  } catch (error) {
    if (!(error instanceof Rejected)) throw error;
    return { response: Response.json({ error: error.message }, { status: error.status }), target: "Notification" };
  }
}

/** Broadcast to every active employee, or to the named departments. Needs a one-time admin approval bound to this exact input. */
export async function broadcastHermesNotification(request: Request, context: Context) {
  const parsed = broadcastSchema.safeParse(await readExportInput(request));
  if (!parsed.success) return bad("Provide an approval ID and a notification.", "Notification");
  const { approvalId, ...data } = parsed.data;
  try {
    const outcome = await db.$transaction(async (tx) => {
      const approval = await claimHermesApproval(tx, {
        id: approvalId, operation: broadcastApproval.operation, targetId: "all", intent: broadcastApproval.intent, input: data,
      });
      if (!approval) throw new Rejected(409, "The approval is invalid, expired, already used, or bound to a different notification.");
      const recipients = await resolveBroadcastRecipients(tx, { ...data, link: data.link ?? "" });
      if (recipients.length === 0) throw new Rejected(422, "No active employees matched the recipients.");
      const created = await createBroadcast(tx, { ...data, link: data.link ?? "" }, null, recipients);
      await tx.auditLog.create({
        data: {
          actorEmail: "service:hermes", action: "hermes.notifications:broadcast", resource: `Notification:${created.id}`,
          diff: {
            ...context, status: 201, approvalId, approvedById: approval.approvedById, notificationId: created.id,
            recipientCount: recipients.length, departmentCount: data.departmentIds?.length ?? 0, type: data.type, title: data.title,
          },
        },
      });
      return { id: created.id, recipientCount: recipients.length };
    }, { isolationLevel: "ReadCommitted", maxWait: 10_000, timeout: 20_000 });
    refresh(context.requestId);
    return { response: Response.json(outcome, { status: 201 }), target: `Notification:${outcome.id}`, auditPersisted: true as const };
  } catch (error) {
    if (!(error instanceof Rejected)) throw error;
    return { response: Response.json({ error: error.message }, { status: error.status }), target: "Notification", metadata: { approvalId } };
  }
}
