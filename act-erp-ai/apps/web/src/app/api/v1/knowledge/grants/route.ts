import { revalidatePath } from "next/cache";
import { replaceKnowledgeGrants } from "@/server/document-knowledge";
import { approvedDocumentWrite, DocumentConflict } from "@/server/hermes-documents-approved";
import { hermesReporting } from "@/server/hermes-reporting";

export function POST(request: Request) {
  return hermesReporting(request, "knowledge-documents:set-grants", (context) =>
    approvedDocumentWrite<{ documentId: string; userIds: string[] }>(request, context, {
      operation: "knowledge-documents:set-grants",
      targetId: (input) => input.documentId,
      async run(tx, approval, input) {
        const doc = await tx.knowledgeDocument.findUnique({ where: { id: input.documentId }, select: { updatedAt: true } });
        if (!doc || !approval.expectedUpdatedAt || doc.updatedAt.getTime() !== approval.expectedUpdatedAt.getTime()) {
          throw new DocumentConflict("The document changed or a current approval is missing.");
        }
        if (await tx.user.count({ where: { id: { in: input.userIds } } }) !== input.userIds.length) {
          throw new DocumentConflict("One or more users no longer exist.");
        }
        await replaceKnowledgeGrants(tx, input.documentId, input.userIds, approval.approvedById);
        return { body: { documentId: input.documentId, grantCount: input.userIds.length }, diff: { grantCount: input.userIds.length } };
      },
      after() {
        revalidatePath("/admin/knowledge");
      },
    }));
}
