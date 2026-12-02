import { randomUUID } from "node:crypto";
import { revalidatePath } from "next/cache";
import { Prisma } from "@prisma/client";
import { z } from "zod";
import { companyDocumentSchema } from "@/lib/company-documents";
import { db } from "@/lib/db";
import { deleteFile, uploadFile } from "@/lib/storage";
import { insertCompanyDocumentVersion } from "@/server/document-company";
import { hermesInputDigest } from "@/server/hermes-approval";
import { hermesNilActorId, idempotencyKey, keyDigest, readHermesUpload } from "@/server/hermes-documents-upload";

const receiptSchema = z.object({ documentId: z.string(), versionId: z.string(), payloadHash: z.string() });

/** Uploads a DRAFT company document or new version. Nothing goes live until an admin-approved publish. */
export async function uploadHermesCompanyDocument(request: Request, context: { requestId: string; credentialId: string }) {
  const key = idempotencyKey(request);
  if (!key) return { response: Response.json({ error: "Provide a valid Idempotency-Key." }, { status: 400 }), target: "CompanyDocument" };
  const upload = await readHermesUpload(request, companyDocumentSchema);
  if (!upload.ok) return { response: upload.response, target: "CompanyDocument" };
  const { meta: data, validated } = upload;
  const receiptId = `hermes-company-document-${keyDigest(key)}`;
  const payloadHash = hermesInputDigest({ data, sha256: validated.sha256 });

  const replayed = async (client: Pick<typeof db, "auditLog">) => {
    const prior = await client.auditLog.findUnique({ where: { id: receiptId }, select: { diff: true } });
    if (!prior) return null;
    const parsed = receiptSchema.parse(prior.diff);
    return parsed.payloadHash === payloadHash
      ? { response: Response.json({ id: parsed.documentId, versionId: parsed.versionId, sha256: validated.sha256 }), target: `CompanyDocumentVersion:${parsed.versionId}`, metadata: { replay: "true" } }
      : { response: Response.json({ error: "That Idempotency-Key was already used with a different upload." }, { status: 409 }), target: "CompanyDocument" };
  };
  const earlier = await replayed(db);
  if (earlier) return earlier;
  const duplicate = await db.companyDocumentVersion.findUnique({ where: { sha256: validated.sha256 }, select: { id: true } });
  if (duplicate) return { response: Response.json({ error: "This exact file is already in the company library." }, { status: 409 }), target: "CompanyDocument" };

  const documentId = data.documentId ?? randomUUID();
  const versionId = randomUUID();
  const stagedPath = `company-library/${documentId}/${versionId}/${validated.safeFileName}`;
  await uploadFile("documents", stagedPath, upload.bytes as unknown as ArrayBuffer, { contentType: validated.contentType });
  try {
    const outcome = await db.$transaction(async (tx) => {
      await tx.$executeRaw`SELECT pg_advisory_xact_lock(1373149519, hashtext(${receiptId}))`;
      const prior = await replayed(tx);
      if (prior) return prior;
      await insertCompanyDocumentVersion(tx, {
        data, documentId, versionId, stagedPath, originalName: upload.name, contentType: validated.contentType,
        sha256: validated.sha256, sizeBytes: validated.size, createdById: hermesNilActorId,
      });
      await tx.auditLog.create({
        data: {
          id: receiptId, actorEmail: "service:hermes", action: "hermes.company-documents:upload", resource: `CompanyDocumentVersion:${versionId}`,
          diff: {
            requestId: context.requestId, credentialId: context.credentialId, status: 201, documentId, versionId, payloadHash,
            category: data.category, sha256: validated.sha256, sizeBytes: validated.size,
          },
        },
      });
      return { response: Response.json({ id: documentId, versionId, sha256: validated.sha256, status: "DRAFT" }, { status: 201 }), target: `CompanyDocumentVersion:${versionId}`, auditPersisted: true as const };
    }, { isolationLevel: "ReadCommitted", maxWait: 10_000, timeout: 20_000 });
    if (!("auditPersisted" in outcome)) {
      await deleteFile("documents", stagedPath).catch(() => null);
    } else {
      try {
        revalidatePath("/admin/documents/company");
        revalidatePath("/admin/onboarding/checklists");
      } catch {
        console.error("[hermes] company document revalidation failed", { requestId: context.requestId });
      }
    }
    return outcome;
  } catch (error) {
    await deleteFile("documents", stagedPath).catch(() => null);
    if (error instanceof Prisma.PrismaClientKnownRequestError && error.code === "P2002") {
      return { response: Response.json({ error: "This file was already uploaded." }, { status: 409 }), target: "CompanyDocument" };
    }
    if (error instanceof Error && /missing or archived|keep the document category/.test(error.message)) {
      return { response: Response.json({ error: error.message }, { status: 409 }), target: `CompanyDocument:${documentId}` };
    }
    throw error;
  }
}
