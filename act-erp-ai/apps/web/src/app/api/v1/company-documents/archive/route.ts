import { revalidatePath } from "next/cache";
import { z } from "zod";
import { db } from "@/lib/db";
import { claimHermesApproval } from "@/server/hermes-approval";
import { hermesCompanyDocumentVersions } from "@/server/hermes-company-documents";
import { hermesReporting } from "@/server/hermes-reporting";
import { readExportInput } from "@/server/reporting-workbook";

const schema = z.strictObject({
  documentId: z.string().regex(/^[A-Za-z0-9_-]{1,80}$/),
  approvalId: z.uuid(),
});

class ArchiveConflict extends Error {}

export function POST(request: Request) {
  return hermesReporting(request, "company-documents:archive", async (context) => {
    const input = schema.safeParse(await readExportInput(request));
    if (!input.success) return { response: new Response(null, { status: 400 }) };
    const { documentId, approvalId } = input.data;
    const target = `CompanyDocument:${documentId}`;

    try {
      await db.$transaction(async (tx) => {
        const approval = await claimHermesApproval(tx, {
          id: approvalId, operation: "company-documents:archive", targetId: documentId, intent: "archive",
        });
        if (!approval?.expectedUpdatedAt) throw new ArchiveConflict();
        // Serialize with document uploads before deciding whether the approved
        // document is still eligible and whether a draft arrived after approval.
        await tx.$executeRaw`SELECT pg_advisory_xact_lock(hashtext(${`company-document:${documentId}`}))`;
        const updated = await tx.companyDocument.updateMany({
          where: {
            id: documentId,
            isArchived: false,
            updatedAt: approval.expectedUpdatedAt,
            versions: { some: hermesCompanyDocumentVersions, every: hermesCompanyDocumentVersions },
          },
          data: { isArchived: true },
        });
        if (updated.count !== 1) throw new ArchiveConflict();
        await tx.auditLog.create({
          data: {
            actorEmail: "service:hermes",
            action: "hermes.company-documents:archive",
            resource: target,
            diff: { ...context, status: 200, approvalId, approvedById: approval.approvedById },
          },
        });
      });
    } catch (error) {
      if (!(error instanceof ArchiveConflict)) throw error;
      return {
        response: Response.json({ error: "A current approval for an eligible company document is required." }, { status: 409 }),
        target,
        metadata: { approvalId },
      };
    }

    try {
      revalidatePath("/admin/documents/company");
      revalidatePath("/admin/onboarding/checklists");
    } catch {
      console.error("[hermes] company document cache invalidation failed", { requestId: context.requestId });
    }
    return { response: Response.json({ documentId, archived: true }), target, auditPersisted: true };
  });
}
