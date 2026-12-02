import type { Prisma } from "@prisma/client";
import { assertEvidenceOwner, canAssignTemplate, handbookReceiptText } from "@/lib/onboarding-checklist";

/** Assigns an approved onboarding template to an employee or open invite. Caller writes the audit row when `created`. */
export async function assignChecklistTemplate(tx: Prisma.TransactionClient, data: { employeeId?: string; inviteId?: string; versionId: string; required: boolean }) {
  const owner = data.employeeId ? `employee:${data.employeeId}` : `invite:${data.inviteId}`;
  await tx.$executeRaw`SELECT pg_advisory_xact_lock(hashtext(${`onboarding-owner:${owner}`}))`;
  if (data.employeeId) {
    if (!await tx.employee.findUnique({ where: { id: data.employeeId }, select: { id: true } })) throw new Error("That employee no longer exists.");
  } else {
    const invite = await tx.onboardingInvite.findUnique({ where: { id: data.inviteId } });
    if (!invite || invite.status !== "PENDING" || invite.expiresAt <= new Date()) throw new Error("Choose an unexpired, unused invite.");
  }
  const version = await tx.companyDocumentVersion.findUnique({ where: { id: data.versionId }, include: { document: true } });
  if (!version || !canAssignTemplate(version)) throw new Error("Choose an approved, active onboarding template.");
  const existing = await tx.onboardingChecklistItem.findFirst({ where: {
    versionId: data.versionId, ...(data.employeeId ? { employeeId: data.employeeId } : { inviteId: data.inviteId }),
  } });
  if (existing) return { id: existing.id, created: false as const, owner, versionId: version.id };
  const item = await tx.onboardingChecklistItem.create({ data: {
    employeeId: data.employeeId ?? null, inviteId: data.inviteId ?? null, versionId: version.id,
    title: version.document.title, itemType: version.document.category === "HANDBOOK" ? "HANDBOOK" : "FORM", required: data.required,
  } });
  return { id: item.id, created: true as const, owner, versionId: version.id };
}

/** HR decision on a checklist item. Returns the item as it was before the decision. Caller writes the audit row. */
export async function reviewChecklistItem(tx: Prisma.TransactionClient, data: {
  id: string; expectedUpdatedAt: string | Date; decision: "ACCEPTED" | "NEEDS_CORRECTION" | "NOT_APPLICABLE"; reason: string;
  paperEvidenceDocumentId?: string;
}, actorId: string) {
  await tx.$executeRaw`SELECT pg_advisory_xact_lock(hashtext(${`onboarding-item:${data.id}`}))`;
  const item = await tx.onboardingChecklistItem.findUnique({ where: { id: data.id }, include: { acknowledgment: true } });
  if (!item || !item.employeeId) throw new Error("Review is available after the employee has completed their invite.");
  if (item.updatedAt.getTime() !== new Date(data.expectedUpdatedAt).getTime()) throw new Error("This item changed. Refresh before reviewing it.");
  if (item.acknowledgment && data.decision === "NEEDS_CORRECTION") {
    throw new Error("This handbook receipt is permanent. Assign a new handbook version if a replacement acknowledgment is needed.");
  }
  if (data.decision === "ACCEPTED") {
    if (item.itemType === "HANDBOOK") {
      if (!item.acknowledgment) {
        if (!data.paperEvidenceDocumentId) throw new Error("The employee must acknowledge this handbook, or select their signed paper receipt.");
        assertEvidenceOwner(await tx.document.findUnique({ where: { id: data.paperEvidenceDocumentId }, select: { employeeId: true } }), item.employeeId);
        const version = await tx.companyDocumentVersion.findUniqueOrThrow({ where: { id: item.versionId } });
        await tx.handbookAcknowledgment.create({ data: { checklistItemId: item.id, employeeId: item.employeeId, versionId: item.versionId, acknowledgmentText: handbookReceiptText(item.title, version.version), method: "PAPER", evidenceDocumentId: data.paperEvidenceDocumentId, actorId } });
      }
    } else {
      if (item.status !== "SUBMITTED" || !item.submittedDocumentId) throw new Error("An employee-owned completed document must be submitted before acceptance.");
      assertEvidenceOwner(await tx.document.findUnique({ where: { id: item.submittedDocumentId }, select: { employeeId: true } }), item.employeeId);
    }
  }
  await tx.onboardingChecklistItem.update({ where: { id: item.id }, data: { status: data.decision, reviewNotes: data.reason, reviewedById: actorId, reviewedAt: new Date() } });
  return item;
}
