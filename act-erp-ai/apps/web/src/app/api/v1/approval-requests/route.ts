import { z } from "zod";
import { db } from "@/lib/db";
import { hermesInputDigest } from "@/server/hermes-approval";
import { hermesApprovalDefinition } from "@/server/hermes-approval-registry";
import { hermesReporting } from "@/server/hermes-reporting";
import { readExportInput } from "@/server/reporting-workbook";

const requestLifetimeMs = 24 * 60 * 60_000;
const proposal = z.strictObject({
  operation: z.string().regex(/^[a-z0-9:-]{1,80}$/),
  targetId: z.string().regex(/^[A-Za-z0-9_-]{1,80}$/),
  input: z.unknown(),
});

/** Hermes proposes an approval-gated write. An admin decides it in Admin → Settings → Hermes activity. */
export function POST(request: Request) {
  return hermesReporting(request, "approval-requests:create", async (context, scopes) => {
    const body = proposal.safeParse(await readExportInput(request, 65_536));
    if (!body.success) return { response: new Response(null, { status: 400 }) };
    const definition = hermesApprovalDefinition(body.data.operation);
    if (!definition) return { response: Response.json({ error: "Unknown approval operation." }, { status: 404 }) };
    if (!scopes.includes(definition.operation)) return { response: new Response(null, { status: 403 }) };
    const input = definition.input.safeParse(body.data.input);
    if (!input.success) return { response: Response.json({ error: "Invalid operation input." }, { status: 400 }) };
    const { targetId } = body.data;
    const target = `${definition.resourceType}:${targetId}`;
    const inputDigest = hermesInputDigest(input.data);

    const created = await db.$transaction(async (tx) => {
      const current = await definition.currentRevision(tx, targetId, input.data);
      if (!current) return null;
      const now = new Date();
      const existing = await tx.hermesApprovalRequest.findFirst({
        where: {
          operation: definition.operation, targetId, inputDigest, status: "PENDING",
          expiresAt: { gt: now }, expectedUpdatedAt: current.revision,
        },
      });
      if (existing) return existing;
      const summary = definition.describe ? (await definition.describe(tx, targetId, input.data)).slice(0, 8_000) : null;
      return tx.hermesApprovalRequest.create({
        data: {
          operation: definition.operation, targetId, intent: definition.intent,
          input: input.data as object, inputDigest, expectedUpdatedAt: current.revision, summary,
          credentialId: context.credentialId, requestId: context.requestId,
          expiresAt: new Date(now.getTime() + requestLifetimeMs),
        },
      });
    });
    if (!created) {
      return { response: Response.json({ error: "The record is missing or not eligible." }, { status: 409 }), target };
    }
    return {
      response: Response.json({ approvalRequestId: created.id, status: created.status, expiresAt: created.expiresAt }, { status: 201 }),
      target,
      metadata: { approvalRequestId: created.id, operation: definition.operation },
    };
  });
}

/** Hermes polls a proposal. Once approved, it receives the one-time approvalId to send with the operation. */
export function GET(request: Request) {
  return hermesReporting(request, "approval-requests:read", async () => {
    const id = z.uuid().safeParse(new URL(request.url).searchParams.get("id"));
    if (!id.success) return { response: new Response(null, { status: 400 }) };
    const found = await db.hermesApprovalRequest.findUnique({ where: { id: id.data } });
    if (!found) return { response: new Response(null, { status: 404 }) };
    const approval = found.approvalId
      ? await db.hermesOperationApproval.findUnique({ where: { id: found.approvalId }, select: { expiresAt: true, consumedAt: true } })
      : null;
    const expired = found.status === "PENDING" && found.expiresAt <= new Date();
    return {
      response: Response.json({
        approvalRequestId: found.id,
        operation: found.operation,
        targetId: found.targetId,
        status: expired ? "EXPIRED" : found.status,
        approvalId: approval && !approval.consumedAt ? found.approvalId : null,
        approvalExpiresAt: approval?.expiresAt ?? null,
        approvalConsumed: Boolean(approval?.consumedAt),
      }),
      target: `HermesApprovalRequest:${found.id}`,
    };
  });
}
