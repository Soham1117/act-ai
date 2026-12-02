import { revalidatePath } from "next/cache";
import { promoteCompanyVersion } from "@/server/document-company";
import { approvedDocumentWrite, DocumentConflict } from "@/server/hermes-documents-approved";
import { hermesReporting } from "@/server/hermes-reporting";

export function POST(request: Request) {
  return hermesReporting(request, "company-documents:approve", (context) =>
    approvedDocumentWrite<{ versionId: string; purpose: string; sha256: string }>(request, context, {
      operation: "company-documents:approve",
      targetId: (input) => input.versionId,
      async run(tx, approval, input) {
        const version = await tx.companyDocumentVersion.findUnique({ where: { id: input.versionId }, select: { sha256: true } });
        if (version?.sha256 !== input.sha256) throw new DocumentConflict("The file no longer matches the approved request.");
        if (await promoteCompanyVersion(tx, { id: input.versionId, purpose: input.purpose, approvedById: approval.approvedById }) === "unchanged") {
          throw new DocumentConflict("This version is already approved.");
        }
        return { body: { versionId: input.versionId, status: "APPROVED", purpose: input.purpose }, diff: { purpose: input.purpose, sha256: input.sha256 } };
      },
      after() {
        revalidatePath("/admin/documents/company");
        revalidatePath("/admin/onboarding/checklists");
      },
    }));
}
