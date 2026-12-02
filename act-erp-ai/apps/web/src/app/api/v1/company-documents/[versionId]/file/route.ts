import { db } from "@/lib/db";
import { displayFileName } from "@/lib/file-response";
import { getObjectStream } from "@/lib/storage";
import { downloadHeaders, UPLOAD_SPECS, validateUpload } from "@/lib/upload-validation";
import { hermesCompanyDocumentVersions } from "@/server/hermes-company-documents";
import { validRecordId } from "@/server/hermes-record-page";
import { hermesReporting } from "@/server/hermes-reporting";

export const runtime = "nodejs";

export function GET(request: Request, { params }: { params: Promise<{ versionId: string }> }) {
  return hermesReporting(request, "company-documents:download", async () => {
    const { versionId } = await params;
    if (!validRecordId(versionId)) {
      return {
        response: Response.json({ error: "Provide a valid document version ID." }, { status: 400 }),
        target: "CompanyDocumentVersion",
      };
    }

    const target = `CompanyDocumentVersion:${versionId}`;
    const version = await db.companyDocumentVersion.findFirst({
      where: { id: versionId, ...hermesCompanyDocumentVersions },
      select: {
        fileName: true, fileType: true, sizeBytes: true, sha256: true,
        document: { select: { title: true } },
      },
    });
    if (!version) return { response: new Response(null, { status: 404 }), target };

    const unavailable = () => ({
      response: Response.json({ error: "The document file could not be verified." }, { status: 502 }),
      target,
    });
    if (version.sizeBytes < 1 || version.sizeBytes > UPLOAD_SPECS.document.maxBytes) return unavailable();

    try {
      const { stream, contentLength } = await getObjectStream(`documents/${version.fileName}`);
      const bytes = await readDocumentBytes(stream, version.sizeBytes, contentLength);
      if (!bytes) return unavailable();
      const validated = validateUpload("document", { name: version.fileName, bytes });
      if (!validated.ok || validated.contentType !== version.fileType || validated.sha256 !== version.sha256) {
        return unavailable();
      }

      const fileName = displayFileName(version.document.title, version.fileName, version.fileType);
      const headers = downloadHeaders({ fileName, fileType: version.fileType });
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

async function readDocumentBytes(
  stream: ReadableStream<Uint8Array>,
  sizeBytes: number,
  contentLength: number | undefined,
) {
  if (contentLength !== undefined && contentLength !== sizeBytes) {
    await stream.cancel();
    return null;
  }

  const bytes = new Uint8Array(sizeBytes);
  const reader = stream.getReader();
  let offset = 0;
  try {
    for (;;) {
      const { done, value } = await reader.read();
      if (done) return offset === bytes.byteLength ? bytes : null;
      if (offset + value.byteLength > bytes.byteLength) {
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
