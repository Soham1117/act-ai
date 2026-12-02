import { revalidatePath } from "next/cache";
import { reviewChecklistItem } from "@/server/document-onboarding";
import { approvedDocumentWrite, DocumentConflict } from "@/server/hermes-documents-approved";
import { hermesReporting } from "@/server/hermes-reporting";

export function POST(request: Request) {
  return hermesReporting(request, "onboarding-checklists:review", (context) =>
    approvedDocumentWrite<{ itemId: string; decision: "ACCEPTED" | "NEEDS_CORRECTION" | "NOT_APPLICABLE"; reason: string; paperEvidenceDocumentId?: string }>(request, context, {
      operation: "onboarding-checklists:review",
      targetId: (input) => input.itemId,
      async run(tx, approval, input) {
        if (!approval.expectedUpdatedAt) throw new DocumentConflict("A current approval is missing.");
        const before = await reviewChecklistItem(tx, {
          id: input.itemId, expectedUpdatedAt: approval.expectedUpdatedAt, decision: input.decision,
          reason: input.reason, paperEvidenceDocumentId: input.paperEvidenceDocumentId,
        }, approval.approvedById);
        return { body: { itemId: input.itemId, status: input.decision }, diff: { before: before.status, after: input.decision, versionId: before.versionId } };
      },
      after() {
        revalidatePath("/admin/onboarding/checklists");
        revalidatePath("/dashboard/onboarding");
      },
    }));
}
