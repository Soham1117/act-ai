import { displayFileName } from "@/lib/file-response";
import { getObjectStream } from "@/lib/storage";
import { downloadHeaders, UPLOAD_SPECS, validateUpload } from "@/lib/upload-validation";

/** Reads a stored employee document, verifying its path, size, content and type. Returns null when it cannot be verified. */
export async function loadEmployeeDocumentFile(employeeId: string, file: { title: string; fileName: string; fileType: string }) {
  const [namespace, storedName, extra] = file.fileName.split("/", 3);
  if ((namespace !== employeeId && namespace !== "_shared") || extra !== undefined ||
      !storedName || !/^[A-Za-z0-9_-][A-Za-z0-9 _.-]{0,119}\.[A-Za-z0-9]{1,8}$/.test(storedName)) {
    return null;
  }

  try {
    const { stream, contentLength } = await getObjectStream(`documents/${file.fileName}`);
    const bytes = await readDocumentBytes(stream, contentLength);
    if (!bytes) return null;

    const validated = validateUpload("document", { name: file.fileName, bytes });
    const normalizeMime = (value: string) => value.split(";")[0]?.trim().toLowerCase();
    if (!validated.ok || normalizeMime(validated.contentType) !== normalizeMime(file.fileType)) return null;

    const fileName = displayFileName(file.title, file.fileName, validated.contentType);
    const headers = downloadHeaders({ fileName, fileType: validated.contentType });
    return { bytes, headers: { ...headers, "Content-Length": String(bytes.byteLength) }, sha256: validated.sha256 };
  } catch {
    return null;
  }
}

async function readDocumentBytes(stream: ReadableStream<Uint8Array>, contentLength?: number) {
  const maxBytes = UPLOAD_SPECS.document.maxBytes;
  if (contentLength !== undefined && (!Number.isSafeInteger(contentLength) || contentLength < 1 || contentLength > maxBytes)) {
    await stream.cancel();
    return null;
  }

  const chunks: Uint8Array[] = [];
  const reader = stream.getReader();
  let byteLength = 0;
  try {
    for (;;) {
      const { done, value } = await reader.read();
      if (done) break;
      byteLength += value.byteLength;
      if (byteLength > (contentLength ?? maxBytes)) {
        await reader.cancel();
        return null;
      }
      if (value.byteLength) chunks.push(value);
    }
  } finally {
    reader.releaseLock();
  }

  if (!byteLength || (contentLength !== undefined && byteLength !== contentLength)) return null;
  return Buffer.concat(chunks, byteLength);
}
