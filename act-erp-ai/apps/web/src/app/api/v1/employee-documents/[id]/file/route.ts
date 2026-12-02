import { db } from "@/lib/db";
import { loadEmployeeDocumentFile } from "@/server/hermes-documents-file";
import { validRecordId } from "@/server/hermes-record-page";
import { hermesReporting } from "@/server/hermes-reporting";

export const runtime = "nodejs";

export function GET(request: Request, { params }: { params: Promise<{ id: string }> }) {
  return hermesReporting(request, "employee-documents:download", async () => {
    const { id } = await params;
    const owners = new URL(request.url).searchParams.getAll("employeeId");
    const employeeId = owners.length === 1 ? owners[0] ?? null : null;
    if (!validRecordId(id) || !validRecordId(employeeId)) {
      return {
        response: Response.json({ error: "Provide a valid document ID and one employee ID." }, { status: 400 }),
        target: "Document",
      };
    }

    const target = `Document:${id}`;
    // Only company documents are eligible. Other document types may contain
    // personal records, signed onboarding forms, or benefit elections.
    const file = await db.document.findFirst({
      where: { id, employeeId, documentType: "COMPANY" },
      select: { title: true, fileName: true, fileType: true },
    });
    if (!file) return { response: new Response(null, { status: 404 }), target };

    const loaded = await loadEmployeeDocumentFile(employeeId, file);
    if (!loaded) {
      return {
        response: Response.json({ error: "The employee document file could not be verified." }, { status: 502 }),
        target,
      };
    }
    return {
      response: new Response(loaded.bytes, { headers: loaded.headers }),
      target,
      metadata: { employeeId, sizeBytes: loaded.bytes.byteLength },
    };
  });
}
