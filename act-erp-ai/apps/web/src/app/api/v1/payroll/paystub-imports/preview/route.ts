import { previewPaystubImport } from "@/server/hermes-payroll-paystubs";

export const runtime = "nodejs";

export function POST(request: Request) {
  return previewPaystubImport(request);
}
