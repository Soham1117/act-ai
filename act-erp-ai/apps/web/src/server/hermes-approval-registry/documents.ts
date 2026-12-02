import { z } from "zod";
import { allowedCompanyPurpose } from "@/lib/company-documents";
import type { HermesApprovalDefinition } from "@/server/hermes-approval-types";
import { employeeDocumentIsRetained } from "@/server/document-employee";

const id = z.string().regex(/^[A-Za-z0-9_-]{1,80}$/);

export const restrictedDocumentTypes = ["BENEFITS", "TRAINING"] as const;

export const employeeDocumentDeleteInput = z.strictObject({ documentId: id, employeeId: id });
export const restrictedDownloadInput = z.strictObject({ documentId: id, employeeId: id });
export const companyApproveInput = z.strictObject({
  versionId: id, purpose: z.enum(["HR_ONLY", "ONBOARDING_TEMPLATE", "BENEFIT_RESOURCE"]), sha256: z.string().regex(/^[a-f0-9]{64}$/),
});
export const knowledgeGrantsInput = z.strictObject({ documentId: id, userIds: z.array(z.uuid()).max(200).refine((ids) => new Set(ids).size === ids.length) });
export const checklistReviewInput = z.strictObject({
  itemId: id, decision: z.enum(["ACCEPTED", "NEEDS_CORRECTION", "NOT_APPLICABLE"]),
  reason: z.string().trim().min(3).max(1000), paperEvidenceDocumentId: id.optional(),
});

// eslint-disable-next-line @typescript-eslint/no-explicit-any
export const documentsApprovals: HermesApprovalDefinition<any>[] = [
  {
    operation: "employee-documents:delete", resourceType: "Document", intent: "delete", label: "Delete an employee document",
    input: employeeDocumentDeleteInput, reason: "audit",
    async currentRevision(tx, targetId, input: z.infer<typeof employeeDocumentDeleteInput>) {
      if (targetId !== input.documentId) return null;
      const doc = await tx.document.findFirst({ where: { id: input.documentId, employeeId: input.employeeId }, select: { id: true } });
      return doc && !await employeeDocumentIsRetained(tx, doc.id) ? { revision: null } : null;
    },
    async describe(tx, targetId) {
      const doc = await tx.document.findUnique({ where: { id: targetId }, select: { title: true, documentType: true } });
      return `Delete ${doc?.documentType ?? ""} document "${doc?.title ?? targetId}"`;
    },
  },
  {
    operation: "employee-documents:download-restricted", resourceType: "Document", intent: "download", label: "Download a benefits or training document",
    input: restrictedDownloadInput, reason: "audit",
    async currentRevision(tx, targetId, input: z.infer<typeof restrictedDownloadInput>) {
      if (targetId !== input.documentId) return null;
      const doc = await tx.document.findFirst({
        where: { id: input.documentId, employeeId: input.employeeId, documentType: { in: [...restrictedDocumentTypes] } }, select: { id: true },
      });
      return doc ? { revision: null } : null;
    },
    async describe(tx, targetId) {
      const doc = await tx.document.findUnique({ where: { id: targetId }, select: { title: true, documentType: true } });
      return `Download ${doc?.documentType ?? ""} document "${doc?.title ?? targetId}"`;
    },
  },
  {
    operation: "company-documents:approve", resourceType: "CompanyDocumentVersion", intent: "approve", label: "Approve and publish a company document version",
    input: companyApproveInput, reason: "audit",
    async currentRevision(tx, targetId, input: z.infer<typeof companyApproveInput>) {
      if (targetId !== input.versionId) return null;
      const version = await tx.companyDocumentVersion.findUnique({ where: { id: targetId }, include: { document: true } });
      if (!version || version.status !== "DRAFT" || version.document.isArchived || version.sha256 !== input.sha256 ||
          !allowedCompanyPurpose(version.document.category, input.purpose)) return null;
      return { revision: null };
    },
    async describe(tx, targetId, input: z.infer<typeof companyApproveInput>) {
      const version = await tx.companyDocumentVersion.findUnique({ where: { id: targetId }, include: { document: true } });
      return `Publish "${version?.document.title ?? targetId}" v${version?.version ?? "?"} (${version?.document.category ?? ""}) as ${input.purpose}, file ${input.sha256.slice(0, 12)}`;
    },
  },
  {
    operation: "knowledge-documents:set-grants", resourceType: "KnowledgeDocument", intent: "set-grants", label: "Replace knowledge document access grants",
    input: knowledgeGrantsInput, reason: "audit",
    async currentRevision(tx, targetId, input: z.infer<typeof knowledgeGrantsInput>) {
      if (targetId !== input.documentId) return null;
      const doc = await tx.knowledgeDocument.findUnique({ where: { id: targetId }, select: { updatedAt: true } });
      if (!doc) return null;
      const users = await tx.user.count({ where: { id: { in: input.userIds } } });
      return users === input.userIds.length ? { revision: doc.updatedAt } : null;
    },
    async describe(tx, targetId, input: z.infer<typeof knowledgeGrantsInput>) {
      const doc = await tx.knowledgeDocument.findUnique({ where: { id: targetId }, select: { title: true } });
      return `Set access for "${doc?.title ?? targetId}" to ${input.userIds.length} user(s)`;
    },
  },
  {
    operation: "onboarding-checklists:review", resourceType: "OnboardingChecklistItem", intent: "review", label: "Review an onboarding checklist item",
    input: checklistReviewInput, reason: "audit",
    async currentRevision(tx, targetId, input: z.infer<typeof checklistReviewInput>) {
      if (targetId !== input.itemId) return null;
      const item = await tx.onboardingChecklistItem.findUnique({ where: { id: targetId }, select: { updatedAt: true, employeeId: true } });
      return item?.employeeId ? { revision: item.updatedAt } : null;
    },
    async describe(tx, targetId, input: z.infer<typeof checklistReviewInput>) {
      const item = await tx.onboardingChecklistItem.findUnique({ where: { id: targetId }, select: { title: true, status: true } });
      return `Mark "${item?.title ?? targetId}" (${item?.status ?? ""}) as ${input.decision}`;
    },
  },
];
