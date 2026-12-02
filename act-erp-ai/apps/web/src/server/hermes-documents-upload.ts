import { createHash } from "node:crypto";
import type { z } from "zod";
import { UPLOAD_SPECS, validateUpload } from "@/lib/upload-validation";

/** Service marker for CompanyDocument.createdById (a plain UUID column with no foreign key). */
export const hermesNilActorId = "00000000-0000-0000-0000-000000000000";
const multipartOverhead = 64 * 1024;

export function idempotencyKey(request: Request) {
  const key = request.headers.get("Idempotency-Key") ?? "";
  return /^[A-Za-z0-9_-]{16,80}$/.test(key) ? key : null;
}

export function keyDigest(key: string) {
  return createHash("sha256").update(key).digest("hex");
}

type Upload<T> =
  | { ok: true; meta: T; name: string; bytes: Uint8Array; validated: Extract<ReturnType<typeof validateUpload>, { ok: true }> }
  | { ok: false; response: Response };

/** Reads a bounded multipart body with a JSON `meta` field and a `file`. Applies the same validation as the UI. */
export async function readHermesUpload<T>(request: Request, schema: z.ZodType<T>): Promise<Upload<T>> {
  const bad = (status: number, error: string): Upload<T> => ({ ok: false, response: Response.json({ error }, { status }) });
  const length = Number(request.headers.get("content-length"));
  if (!Number.isSafeInteger(length) || length < 1) return bad(411, "Content-Length is required.");
  if (length > UPLOAD_SPECS.document.maxBytes + multipartOverhead) return bad(413, "File is too large.");
  let form: FormData;
  try {
    form = await request.formData();
  } catch {
    return bad(400, "Send multipart form data with meta and file.");
  }
  const file = form.get("file");
  const rawMeta = form.get("meta");
  if (!(file instanceof File) || typeof rawMeta !== "string" || rawMeta.length > 4096) return bad(400, "Send multipart form data with meta and file.");
  let meta;
  try {
    meta = schema.safeParse(JSON.parse(rawMeta));
  } catch {
    return bad(400, "meta must be JSON.");
  }
  if (!meta.success) return bad(400, "Invalid upload metadata.");
  if (file.size > UPLOAD_SPECS.document.maxBytes) return bad(413, "File is too large.");
  const bytes = new Uint8Array(await file.arrayBuffer());
  const validated = validateUpload("document", { name: file.name, bytes });
  if (!validated.ok) return bad(400, validated.error);
  return { ok: true, meta: meta.data, name: file.name, bytes, validated };
}
