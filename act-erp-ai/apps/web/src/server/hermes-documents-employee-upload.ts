import { revalidatePath } from "next/cache";
import { z } from "zod";
import { db } from "@/lib/db";
import { deleteFile, uploadFile } from "@/lib/storage";
import { documentAvailableNotification, documentUploadFields, employeeDocumentPath } from "@/server/document-employee";
import { hermesInputDigest } from "@/server/hermes-approval";
import { idempotencyKey, keyDigest, readHermesUpload } from "@/server/hermes-documents-upload";

const metaSchema = z.strictObject({
  employeeId: z.string().regex(/^[A-Za-z0-9_-]{1,80}$/),
  ...documentUploadFields,
  description: z.string().max(1000).optional(),
});

const receiptSchema = z.object({ documentId: z.string(), payloadHash: z.string() });

export async function uploadHermesEmployeeDocument(request: Request, context: { requestId: string; credentialId: string }) {
  const key = idempotencyKey(request);
  if (!key) return { response: Response.json({ error: "Provide a valid Idempotency-Key." }, { status: 400 }), target: "Document" };
  const upload = await readHermesUpload(request, metaSchema);
  if (!upload.ok) return { response: upload.response, target: "Document" };
  const { meta, validated } = upload;
  const receiptId = `hermes-employee-document-${keyDigest(key)}`;
  const payloadHash = hermesInputDigest({ meta, sha256: validated.sha256 });
  const target = `Employee:${meta.employeeId}`;

  const replayed = async (client: Pick<typeof db, "auditLog">) => {
    const prior = await client.auditLog.findUnique({ where: { id: receiptId }, select: { diff: true } });
    if (!prior) return null;
    const parsed = receiptSchema.parse(prior.diff);
    return parsed.payloadHash === payloadHash
      ? { response: Response.json({ id: parsed.documentId, sha256: validated.sha256 }), target, metadata: { replay: "true" } }
      : { response: Response.json({ error: "That Idempotency-Key was already used with a different upload." }, { status: 409 }), target };
  };
  const earlier = await replayed(db);
  if (earlier) return earlier;
  if (!await db.employee.findUnique({ where: { id: meta.employeeId }, select: { id: true } })) {
    return { response: new Response(null, { status: 404 }), target };
  }

  const path = employeeDocumentPath(meta.employeeId, validated.safeFileName);
  const { key: storageKey } = await uploadFile("documents", path, upload.bytes as unknown as ArrayBuffer, { contentType: validated.contentType });
  try {
    const outcome = await db.$transaction(async (tx) => {
      await tx.$executeRaw`SELECT pg_advisory_xact_lock(1373149518, hashtext(${receiptId}))`;
      const prior = await replayed(tx);
      if (prior) return prior;
      const doc = await tx.document.create({
        data: {
          title: meta.title, description: meta.description ?? null, fileName: path, fileType: validated.contentType,
          fileUrl: storageKey, documentType: meta.documentType, employeeId: meta.employeeId,
        },
      });
      await tx.notification.create({
        data: { ...documentAvailableNotification(meta.title), recipients: { create: { employeeId: meta.employeeId } } },
      });
      await tx.auditLog.create({
        data: {
          id: receiptId, actorEmail: "service:hermes", action: "hermes.employee-documents:upload", resource: `Document:${doc.id}`,
          diff: {
            requestId: context.requestId, credentialId: context.credentialId, status: 201, documentId: doc.id, payloadHash,
            employeeId: meta.employeeId, documentType: meta.documentType, sha256: validated.sha256, sizeBytes: validated.size,
          },
        },
      });
      return { response: Response.json({ id: doc.id, sha256: validated.sha256 }, { status: 201 }), target: `Document:${doc.id}`, auditPersisted: true as const };
    }, { isolationLevel: "ReadCommitted", maxWait: 10_000, timeout: 20_000 });
    if (!("auditPersisted" in outcome)) {
      await deleteFile("documents", path).catch(() => null);
    } else {
      try {
        revalidatePath("/admin/documents");
        revalidatePath("/dashboard/documents");
        revalidatePath(`/admin/employees/${meta.employeeId}`);
      } catch {
        console.error("[hermes] document revalidation failed", { requestId: context.requestId });
      }
    }
    return outcome;
  } catch (error) {
    await deleteFile("documents", path).catch(() => null);
    throw error;
  }
}
