import { z } from "zod";
import { db } from "@/lib/db";
import { claimHermesApproval } from "@/server/hermes-approval";
import { hermesApprovalDefinition } from "@/server/hermes-approval-registry";
import { loadEmployeeDocumentFile } from "@/server/hermes-documents-file";
import { hermesReporting } from "@/server/hermes-reporting";
import { readExportInput } from "@/server/reporting-workbook";

export const runtime = "nodejs";

/**
 * Benefits and training documents need a one-time admin approval per download. Personal and onboarding
 * documents are never served. The approval is claimed only after the file has been read and verified.
 */
export function POST(request: Request, { params }: { params: Promise<{ id: string }> }) {
  return hermesReporting(request, "employee-documents:download-restricted", async (context) => {
    const { id } = await params;
    const definition = hermesApprovalDefinition("employee-documents:download-restricted");
    const body = z.object({ approvalId: z.uuid() }).passthrough().safeParse(await readExportInput(request, 16 * 1024));
    if (!definition || !body.success) return { response: new Response(null, { status: 400 }), target: "Document" };
    const { approvalId, ...rest } = body.data;
    const input = definition.input.safeParse({ ...rest, documentId: id });
    if (!input.success || rest.documentId !== undefined) return { response: new Response(null, { status: 400 }), target: "Document" };

    const target = `Document:${id}`;
    const { employeeId } = input.data as { employeeId: string };
    const file = await db.document.findFirst({
      where: { id, employeeId, documentType: { in: ["BENEFITS", "TRAINING"] } },
      select: { title: true, fileName: true, fileType: true, documentType: true },
    });
    if (!file) return { response: new Response(null, { status: 404 }), target };
    const loaded = await loadEmployeeDocumentFile(employeeId, file);
    if (!loaded) return { response: Response.json({ error: "The employee document file could not be verified." }, { status: 502 }), target };

    const claimed = await db.$transaction(async (tx) => {
      const approval = await claimHermesApproval(tx, { id: approvalId, operation: "employee-documents:download-restricted", targetId: id, intent: definition.intent, input: input.data });
      if (!approval) return false;
      await tx.auditLog.create({
        data: {
          actorEmail: "service:hermes", action: "hermes.employee-documents:download-restricted", resource: target,
          diff: { ...context, status: 200, approvalId, approvedById: approval.approvedById, employeeId, documentType: file.documentType, sizeBytes: loaded.bytes.byteLength, sha256: loaded.sha256 },
        },
      });
      return true;
    });
    if (!claimed) {
      return { response: Response.json({ error: "A current approval for this exact download is required." }, { status: 409 }), target, metadata: { approvalId } };
    }
    return { response: new Response(loaded.bytes, { headers: loaded.headers }), target, auditPersisted: true };
  });
}
