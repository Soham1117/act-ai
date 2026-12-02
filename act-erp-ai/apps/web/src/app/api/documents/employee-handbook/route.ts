import { readFile } from "node:fs/promises";
import path from "node:path";
import { getSessionUser } from "@/lib/auth";
import { downloadHeaders } from "@/lib/upload-validation";

export async function GET() {
  const user = await getSessionUser();
  if (!user) return new Response("Unauthorized", { status: 401 });
  if (!user.employeeId) return new Response("Forbidden", { status: 403 });

  const pdf = await readFile(path.join(process.cwd(), "private-documents/2026_Handbook_Revised.pdf"));
  return new Response(new Uint8Array(pdf), {
    headers: downloadHeaders({ fileName: "2026_Handbook_Revised.pdf" }),
  });
}
