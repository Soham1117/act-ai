import { revalidatePath } from "next/cache";
import { deleteFile } from "@/lib/storage";
import { deleteEmployeeDocumentRow, employeeDocumentIsRetained } from "@/server/document-employee";
import { approvedDocumentWrite, DocumentConflict } from "@/server/hermes-documents-approved";
import { hermesReporting } from "@/server/hermes-reporting";

export function POST(request: Request) {
  return hermesReporting(request, "employee-documents:delete", async (context) => {
    let purge: string | null = null;
    const result = await approvedDocumentWrite<{ documentId: string; employeeId: string }>(request, context, {
      operation: "employee-documents:delete",
      targetId: (input) => input.documentId,
      async run(tx, _approval, input) {
        const doc = await tx.document.findFirst({ where: { id: input.documentId, employeeId: input.employeeId } });
        if (!doc) throw new DocumentConflict("That document no longer exists.");
        if (await employeeDocumentIsRetained(tx, doc.id)) {
          throw new DocumentConflict("This file is retained as onboarding or handbook evidence.");
        }
        if (await deleteEmployeeDocumentRow(tx, doc)) purge = doc.fileName;
        return { body: { documentId: doc.id, deleted: true }, diff: { employeeId: doc.employeeId, documentType: doc.documentType, title: doc.title } };
      },
      after() {
        revalidatePath("/admin/documents");
        revalidatePath("/dashboard/documents");
        revalidatePath("/dashboard/benefits");
      },
    });
    if (purge && result.response.status === 200) await deleteFile("documents", purge).catch(() => null);
    return result;
  });
}
