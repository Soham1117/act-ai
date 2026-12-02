import { uploadHermesCompanyDocument } from "@/server/hermes-documents-company-upload";
import { hermesReporting } from "@/server/hermes-reporting";

export function POST(request: Request) {
  return hermesReporting(request, "company-documents:upload", (context) => uploadHermesCompanyDocument(request, context));
}
