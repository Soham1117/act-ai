import type { Prisma } from "@prisma/client";
import type { z } from "zod";
import { allowedCompanyPurpose, type companyDocumentSchema } from "@/lib/company-documents";

type CompanyDocumentData = z.output<typeof companyDocumentSchema>;

/** Creates (or extends) a company document with a new DRAFT version. Caller writes the audit row. */
export async function insertCompanyDocumentVersion(tx: Prisma.TransactionClient, args: {
  data: CompanyDocumentData; documentId: string; versionId: string; stagedPath: string; originalName: string;
  contentType: string; sha256: string; sizeBytes: number; createdById: string;
}) {
  const { data, documentId, versionId, stagedPath, createdById } = args;
  await tx.$executeRaw`SELECT pg_advisory_xact_lock(hashtext(${`company-document:${documentId}`}))`;
  if (data.documentId) {
    const doc = await tx.companyDocument.findUnique({ where: { id: documentId } });
    if (!doc || doc.isArchived) throw new Error("This document is missing or archived. Refresh the page.");
    if (doc.category !== data.category) throw new Error("A new version must keep the document category.");
  } else {
    await tx.companyDocument.create({ data: { id: documentId, title: data.title, category: data.category, issuer: data.issuer || null, createdById } });
  }
  const previous = await tx.companyDocumentVersion.aggregate({ where: { documentId }, _max: { version: true } });
  await tx.companyDocumentVersion.create({ data: {
    id: versionId, documentId, version: (previous._max.version ?? 0) + 1,
    originalName: args.originalName.replace(/[\\/\x00-\x1f]/g, "_").slice(0, 200), fileName: stagedPath, fileType: args.contentType,
    sha256: args.sha256, sizeBytes: args.sizeBytes, createdById,
    year: data.year, quarter: data.quarter,
    periodStart: data.periodStart ? new Date(`${data.periodStart}T00:00:00Z`) : null,
    periodEnd: data.periodEnd ? new Date(`${data.periodEnd}T00:00:00Z`) : null,
    effectiveDate: data.effectiveDate ? new Date(`${data.effectiveDate}T00:00:00Z`) : null,
    sourceReference: data.sourceReference || null, notes: data.notes || null,
  } });
}

/** Moves a DRAFT version to APPROVED for a purpose. Returns "unchanged" when it is already approved for that purpose. */
export async function promoteCompanyVersion(tx: Prisma.TransactionClient, args: { id: string; purpose: string; approvedById: string }) {
  const version = await tx.companyDocumentVersion.findUnique({ where: { id: args.id }, include: { document: true } });
  if (!version || version.document.isArchived) throw new Error("This version is missing or archived.");
  if (!allowedCompanyPurpose(version.document.category, args.purpose)) throw new Error("This category cannot be used for that purpose. Payroll and tax documents remain HR only.");
  if (version.status === "APPROVED") {
    if (version.purpose === args.purpose) return "unchanged" as const;
    throw new Error("An approved version's purpose cannot change. Upload a new version instead.");
  }
  const updated = await tx.companyDocumentVersion.updateMany({ where: { id: args.id, status: "DRAFT" }, data: { status: "APPROVED", purpose: args.purpose, approvedAt: new Date(), approvedById: args.approvedById } });
  if (updated.count !== 1) throw new Error("This version changed during review. Refresh the page.");
  return "approved" as const;
}
