import { db } from "@/lib/db";
import { displayFileName } from "@/lib/file-response";
import { getObjectStream } from "@/lib/storage";
import { downloadHeaders, UPLOAD_SPECS, validateUpload } from "@/lib/upload-validation";
import { validRecordId } from "@/server/hermes-record-page";
import { hermesReporting } from "@/server/hermes-reporting";

export const runtime = "nodejs";

/** Streams one employee's paystub PDF. The record must belong to the requested employee and be a Pay Stub. */
export function GET(request: Request, { params }: { params: Promise<{ id: string }> }) {
  return hermesReporting(request, "paystubs:download", async () => {
    const { id } = await params;
    const owners = new URL(request.url).searchParams.getAll("employeeId");
    const employeeId = owners.length === 1 ? owners[0] ?? null : null;
    if (!validRecordId(id) || !validRecordId(employeeId)) {
      return { response: Response.json({ error: "Provide a valid paystub ID and one employee ID." }, { status: 400 }), target: "Payroll" };
    }

    const target = `Payroll:${id}`;
    const stub = await db.payroll.findFirst({
      where: { id, employeeId, category: { in: ["Pay Stub", "Paystub", "Pay-Stub"], mode: "insensitive" } },
      select: { title: true, fileName: true, fileType: true },
    });
    if (!stub) return { response: new Response(null, { status: 404 }), target };

    const unavailable = () => ({
      response: Response.json({ error: "The paystub file could not be verified." }, { status: 502 }),
      target,
    });
    const [namespace, storedName, extra] = stub.fileName.split("/", 3);
    if (namespace !== employeeId || extra !== undefined || !storedName || !/^[A-Za-z0-9 _.\-—]{1,200}$/.test(storedName)) {
      return unavailable();
    }

    try {
      const { stream, contentLength } = await getObjectStream(`payroll/${stub.fileName}`);
      const bytes = await readBounded(stream, contentLength);
      if (!bytes) return unavailable();
      const validated = validateUpload("paystub", { name: stub.fileName, bytes });
      if (!validated.ok) return unavailable();
      const headers = downloadHeaders({ fileName: displayFileName(stub.title, stub.fileName, validated.contentType), fileType: validated.contentType });
      return {
        response: new Response(bytes, { headers: { ...headers, "Content-Length": String(bytes.byteLength) } }),
        target,
        metadata: { employeeId, sizeBytes: bytes.byteLength },
      };
    } catch {
      return unavailable();
    }
  });
}

async function readBounded(stream: ReadableStream<Uint8Array>, contentLength?: number) {
  const maxBytes = UPLOAD_SPECS.paystub.maxBytes;
  if (contentLength !== undefined && (!Number.isSafeInteger(contentLength) || contentLength < 1 || contentLength > maxBytes)) {
    await stream.cancel();
    return null;
  }
  const chunks: Uint8Array[] = [];
  const reader = stream.getReader();
  let total = 0;
  try {
    for (;;) {
      const { done, value } = await reader.read();
      if (done) break;
      total += value.byteLength;
      if (total > (contentLength ?? maxBytes)) {
        await reader.cancel();
        return null;
      }
      if (value.byteLength) chunks.push(value);
    }
  } finally {
    reader.releaseLock();
  }
  if (!total || (contentLength !== undefined && total !== contentLength)) return null;
  return Buffer.concat(chunks, total);
}
