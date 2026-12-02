"use server";

import { randomUUID } from "node:crypto";
import { revalidatePath } from "next/cache";
import { z } from "zod";
import { Prisma } from "@prisma/client";
import { db } from "@/lib/db";
import { requireAdmin } from "@/lib/auth";
import { uploadFile, deleteFile } from "@/lib/storage";
import { validateUpload } from "@/lib/upload-validation";
import { companyDocumentSchema, type CompanyDocumentInput } from "@/lib/company-documents";
import { insertCompanyDocumentVersion, promoteCompanyVersion } from "@/server/document-company";
import { ok, fail, failFromUnknown, type ActionResult } from "@/lib/action-result";

function refresh() { revalidatePath("/admin/documents/company"); revalidatePath("/admin/onboarding/checklists"); }

export async function uploadCompanyDocument(input: CompanyDocumentInput, file: {name: string; type: string; bytes: ArrayBuffer}): Promise<ActionResult<{id: string; versionId: string}>> {
  const admin = await requireAdmin();
  let stagedPath: string | null = null;
  try {
    const data = companyDocumentSchema.parse(input);
    const validation = validateUpload("document", {name: file.name, bytes: file.bytes});
    if (!validation.ok) return fail(validation.error);
    const duplicate = await db.companyDocumentVersion.findUnique({where: {sha256: validation.sha256}, select: {document: {select: {title: true}}}});
    if (duplicate) return fail(`This exact file is already in the company library: ${duplicate.document.title}.`);
    const documentId = data.documentId ?? randomUUID();
    const versionId = randomUUID();
    stagedPath = `company-library/${documentId}/${versionId}/${validation.safeFileName}`;
    await uploadFile("documents", stagedPath, file.bytes, {contentType: validation.contentType});
    await db.$transaction(async (tx) => {
      await insertCompanyDocumentVersion(tx, {
        data, documentId, versionId, stagedPath: stagedPath!, originalName: file.name, contentType: validation.contentType,
        sha256: validation.sha256, sizeBytes: file.bytes.byteLength, createdById: admin.id,
      });
      await tx.auditLog.create({data: {actorId: admin.id, actorEmail: admin.email, action: "company.document.upload", resource: `CompanyDocumentVersion:${versionId}`, diff: {documentId, category: data.category, sha256: validation.sha256}}});
    });
    stagedPath = null;
    refresh();
    return ok({id: documentId, versionId});
  } catch (error) {
    if (stagedPath) await deleteFile("documents", stagedPath).catch(() => console.error("[company-library] staged object cleanup failed"));
    if (error instanceof Prisma.PrismaClientKnownRequestError && error.code === "P2002") return fail("This file was already uploaded. Refresh the company library.");
    return failFromUnknown(error);
  }
}

export async function approveCompanyVersion(input: {id: string; purpose: string; reason: string}): Promise<ActionResult> {
  const admin = await requireAdmin();
  try {
    const data = z.object({id: z.string().min(1), purpose: z.enum(["HR_ONLY", "ONBOARDING_TEMPLATE", "BENEFIT_RESOURCE"]), reason: z.string().trim().min(3).max(500)}).parse(input);
    await db.$transaction(async (tx) => {
      if (await promoteCompanyVersion(tx, {id: data.id, purpose: data.purpose, approvedById: admin.id}) === "unchanged") return;
      await tx.auditLog.create({data: {actorId: admin.id, actorEmail: admin.email, action: "company.document.approve", resource: `CompanyDocumentVersion:${data.id}`, diff: {purpose: data.purpose, reason: data.reason}}});
    });
    refresh(); return ok();
  } catch (error) { return failFromUnknown(error); }
}

export async function setCompanyDocumentArchived(input: {id: string; archived: boolean; reason: string}): Promise<ActionResult> {
  const admin = await requireAdmin();
  try {
    const data = z.object({id: z.string().min(1), archived: z.boolean(), reason: z.string().trim().min(3).max(500)}).parse(input);
    await db.$transaction(async (tx) => {
      const before = await tx.companyDocument.findUnique({where: {id: data.id}});
      if (!before) throw new Error("This document no longer exists.");
      await tx.companyDocument.update({where: {id: data.id}, data: {isArchived: data.archived}});
      await tx.auditLog.create({data: {actorId: admin.id, actorEmail: admin.email, action: data.archived ? "company.document.archive" : "company.document.restore", resource: `CompanyDocument:${data.id}`, diff: {before: before.isArchived, after: data.archived, reason: data.reason}}});
    });
    refresh(); return ok();
  } catch (error) { return failFromUnknown(error); }
}
