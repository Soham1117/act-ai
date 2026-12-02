import { db } from "@/lib/db";
import { displayFileName } from "@/lib/file-response";
import { getObjectStream } from "@/lib/storage";
import { downloadHeaders, UPLOAD_SPECS, validateUpload } from "@/lib/upload-validation";
import { validRecordId } from "@/server/hermes-record-page";
import { hermesReporting } from "@/server/hermes-reporting";

export const runtime = "nodejs";

export function GET(request: Request, { params }: { params: Promise<{ id: string }> }) {
  return hermesReporting(request, "reimbursement-receipts:download", async () => {
    const { id } = await params;
    const query = new URL(request.url).searchParams;
    const employeeId = query.get("employeeId");
    const reimbursementId = query.get("reimbursementId");
    if (!validRecordId(id) || !validRecordId(employeeId) || !validRecordId(reimbursementId)) {
      return {
        response: Response.json({ error: "Provide valid receipt, employee and reimbursement IDs." }, { status: 400 }),
        target: "ReimbursementReceipt",
      };
    }

    const target = `ReimbursementReceipt:${id}`;
    const receipt = await db.reimbursementReceipt.findFirst({
      where: { id, reimbursementId, reimbursement: { employeeId } },
      select: { fileName: true, originalName: true, fileSize: true, mimeType: true },
    });
    if (!receipt) return { response: new Response(null, { status: 404 }), target };

    const unavailable = () => ({
      response: Response.json({ error: "The receipt file could not be verified." }, { status: 502 }),
      target,
    });
    const [owner, storedName, extra] = receipt.fileName.split("/");
    if (owner !== employeeId || !storedName || extra !== undefined ||
        !/^[A-Za-z0-9_ -]+\.(?:pdf|png|jpe?g)$/i.test(storedName) ||
        receipt.fileSize < 1 || receipt.fileSize > UPLOAD_SPECS.receipt.maxBytes) return unavailable();

    try {
      const { stream, contentLength } = await getObjectStream(`reimbursement-receipts/${receipt.fileName}`);
      const bytes = await readReceiptBytes(stream, receipt.fileSize, contentLength);
      if (!bytes) return unavailable();

      const validated = validateUpload("receipt", { name: storedName, bytes });
      if (!validated.ok || validated.contentType !== receipt.mimeType) return unavailable();

      const fileName = displayFileName(receipt.originalName, storedName, validated.contentType);
      const headers = downloadHeaders({ fileName, fileType: validated.contentType });
      return {
        response: new Response(bytes, { headers: { ...headers, "Content-Length": String(bytes.byteLength) } }),
        target,
        metadata: { sizeBytes: bytes.byteLength },
      };
    } catch {
      return unavailable();
    }
  });
}

async function readReceiptBytes(stream: ReadableStream<Uint8Array>, size: number, contentLength: number | undefined) {
  if (contentLength !== undefined && contentLength !== size) {
    await stream.cancel();
    return null;
  }

  const bytes = new Uint8Array(size);
  const reader = stream.getReader();
  let offset = 0;
  try {
    for (;;) {
      const { done, value } = await reader.read();
      if (done) return offset === size ? bytes : null;
      if (offset + value.byteLength > size) {
        await reader.cancel();
        return null;
      }
      bytes.set(value, offset);
      offset += value.byteLength;
    }
  } finally {
    reader.releaseLock();
  }
}
