import { readFile } from "node:fs/promises";
import path from "node:path";
import { downloadHeaders } from "@/lib/upload-validation";
import { hermesReporting } from "@/server/hermes-reporting";

export const runtime = "nodejs";

export function GET(request: Request) {
  return hermesReporting(request, "employee-handbook:download", async () => {
    const target = "EmployeeHandbook";
    try {
      const pdf = await readFile(path.join(process.cwd(), "private-documents/2026_Handbook_Revised.pdf"));
      return {
        response: new Response(new Uint8Array(pdf), { headers: downloadHeaders({ fileName: "2026_Handbook_Revised.pdf" }) }),
        target,
        metadata: { sizeBytes: pdf.byteLength },
      };
    } catch {
      return { response: Response.json({ error: "The handbook file is unavailable." }, { status: 502 }), target };
    }
  });
}
