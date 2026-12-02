import type { Prisma } from "@prisma/client";
import { z } from "zod";

export const DOC_TYPES = ["PERSONAL", "COMPANY", "ONBOARDING", "BENEFITS", "TRAINING"] as const;

export const documentUploadFields = {
  title: z.string().trim().min(2).max(200),
  description: z.string().optional(),
  documentType: z.enum(DOC_TYPES),
};

/** Storage path the UI uses for a single-employee upload. */
export function employeeDocumentPath(employeeId: string, safeFileName: string, now = Date.now()) {
  return `${employeeId}/${now}-${safeFileName}`;
}

/** The "new document" notification the UI sends to the recipient. */
export function documentAvailableNotification(title: string, type: "COMPANY" | "BENEFITS" = "COMPANY") {
  return {
    translationKey: "notificationTemplates.documentAvailable",
    translationParams: { title },
    type,
    title: "New document available",
    message: `A new document "${title}" was added to your documents.`,
    link: "/dashboard/documents",
  };
}

/** Onboarding and handbook evidence must stay until HR reviews its checklist link. */
export async function employeeDocumentIsRetained(tx: Prisma.TransactionClient, id: string) {
  const evidenceReferences = await tx.onboardingChecklistItem.count({ where: { submittedDocumentId: id } });
  const handbookReferences = await tx.handbookAcknowledgment.count({ where: { evidenceDocumentId: id } });
  return evidenceReferences > 0 || handbookReferences > 0;
}

/** Deletes the row. Returns true when no other row shares the stored object, so the caller should delete it. */
export async function deleteEmployeeDocumentRow(tx: Prisma.TransactionClient, doc: { id: string; fileName: string }) {
  await tx.document.delete({ where: { id: doc.id } });
  return (await tx.document.count({ where: { fileName: doc.fileName } })) === 0;
}
