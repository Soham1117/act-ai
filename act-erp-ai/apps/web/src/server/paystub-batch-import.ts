import { PDFDocument } from "pdf-lib";
import { db } from "@/lib/db";
import { fail, failFromUnknown, ok } from "@/lib/action-result";
import { shouldNotifyForStub, type BatchDecision, type BatchReceipt } from "@/lib/paystub-import";
import { stubNameKey } from "@/lib/paystub-match";
import { ensureImportPeriods, type ImportPeriod } from "@/server/paystub-periods";
import { analyzePayrollSource, semanticPaystubHash, sourcePageKey, splitPaystubPage, type SourceFile } from "@/server/paystub-analysis";
import { persistPayrollDocument, type SaveInput } from "@/server/paystub-persistence";

export type ConfirmedBatchInput = { sourceHash: string; ocr: boolean; rows: BatchDecision[] };

/** Saves reviewed pages one by one. Shared by the admin action and the Hermes import route; callers revalidate paths. */
export async function importReviewedPaystubBatch(
  actor: { id: string; email?: string | null; employeeId?: string | null },
  data: ConfirmedBatchInput,
  file: SourceFile,
) {
  if (new Set(data.rows.map((row) => row.pageNumber)).size !== data.rows.length) return fail("A page can only be selected once per review.");
  const preview = await analyzePayrollSource(file, data.ocr);
  if (preview.sourceHash !== data.sourceHash) return fail("The source file changed. Analyze it again before saving.");
  const source = await PDFDocument.load(file.bytes);
  const results: BatchReceipt[] = [];
  const filed: ImportPeriod[] = [];
  for (const decision of data.rows) {
    try {
      const page = preview.pages.find((page) => page.pageNumber === decision.pageNumber);
      if (!page || page.status !== "SUPPORTED" || !page.parsed) throw new Error(page?.reason ?? "This page is unsupported and cannot be published.");
      const receipt = await db.payroll.findUnique({ where: { importKey: sourcePageKey(preview.sourceHash, page.pageNumber) } });
      if (receipt) {
        if (receipt.employeeId !== decision.employeeId || receipt.payPeriodStart.toISOString().slice(0, 10) !== decision.payPeriodStart || receipt.payPeriodEnd.toISOString().slice(0, 10) !== decision.payPeriodEnd) throw new Error("This page was already saved with a different employee or period.");
        results.push({ pageNumber: page.pageNumber, status: "EXISTING", id: receipt.id });
        filed.push({ start: decision.payPeriodStart, end: decision.payPeriodEnd, payDate: page.parsed.payDate });
        continue;
      }
      const saved = await persistPayrollDocument(await reviewedPageSaveInput(actor, preview, source, file, decision));
      results.push(saved);
      if (saved.status === "SAVED" || saved.status === "EXISTING") {
        filed.push({ start: decision.payPeriodStart, end: decision.payPeriodEnd, payDate: page.parsed.payDate });
      }
      if (saved.status === "SAVED" && page.parsed.employeeName && !page.match.nameOk) await rememberStubName(actor.id, decision.employeeId, page.parsed.employeeName);
    } catch (error) { const result = failFromUnknown(error); results.push({ pageNumber: decision.pageNumber, status: "FAILED", error: result.error }); }
  }
  const periods = await ensureImportPeriods(actor.id, filed).catch(() => ({ created: [], existing: 0, skipped: [] }));
  return ok({ results, periods });
}

type Preview = Awaited<ReturnType<typeof analyzePayrollSource>>;

/**
 * Applies the reviewer rules to one decision on a page with no saved receipt and builds its save input.
 * Throws a user-facing error when a rule fails. Shared by the admin batch and the Hermes import.
 */
export async function reviewedPageSaveInput(
  actor: SaveInput["actor"], preview: Preview, source: PDFDocument, file: SourceFile, decision: BatchDecision,
): Promise<SaveInput> {
  const page = preview.pages.find((page) => page.pageNumber === decision.pageNumber);
  if (!page || page.status !== "SUPPORTED" || !page.parsed) throw new Error(page?.reason ?? "This page is unsupported and cannot be published.");
  if (decision.reviewToken !== page.reviewToken) throw new Error("The source or roster evidence changed. Analyze this file again and review the match.");
  if (decision.payPeriodEnd < decision.payPeriodStart) throw new Error("The period end cannot be before the start.");
  if ((page.match.confidence !== "high" || decision.employeeId !== page.match.employeeId || page.extraction === "OCR") && (!decision.overrideReason || decision.overrideReason.length < 3)) throw new Error("Enter a reason confirming this employee match before saving.");
  if ((decision.payPeriodStart !== page.parsed.payPeriodStart || decision.payPeriodEnd !== page.parsed.payPeriodEnd) && (!decision.dateReason || decision.dateReason.length < 3)) throw new Error("The selected dates differ from the stub. Confirm the correction with a reason.");
  if (decision.duplicateMode === "REPLACE" && (!decision.replaceId || !decision.replaceVersion)) throw new Error("Select the specific existing document to replace.");
  const bytes = await splitPaystubPage(source, page.pageNumber);
  return {
    actor, sourcePageCount: preview.pageCount, expectedRosterHash: preview.rosterHash, employeeId: decision.employeeId, title: `Pay Stub — ${decision.payPeriodEnd}`, category: "Pay Stub",
    payPeriodStart: decision.payPeriodStart, payPeriodEnd: decision.payPeriodEnd, bytes, fileType: "application/pdf", safeName: `paystub-page-${page.pageNumber}.pdf`, decision,
    provenance: { sourceSha256: preview.sourceHash, sourceFileName: file.name.replace(/[\\/\x00-\x1f]/g, "_").slice(0, 200), sourcePage: page.pageNumber, importKey: sourcePageKey(preview.sourceHash, page.pageNumber), semanticHash: semanticPaystubHash(page), payDate: page.parsed.payDate, checkReference: page.parsed.checkNumber?.slice(0, 100) ?? null },
    notify: shouldNotifyForStub(page.parsed.payDate ?? decision.payPeriodEnd),
  };
}

/** Best effort: the stub is already saved, so a failure here must never fail the import. */
export async function rememberStubName(actorId: string, employeeId: string, stubName: string) {
  const aliasKey = stubNameKey(stubName);
  if (!aliasKey) return;
  await db.paystubNameAlias.upsert({
    where: { aliasKey_employeeId: { aliasKey, employeeId } },
    create: { aliasKey, aliasName: stubName.slice(0, 200), employeeId, createdById: actorId },
    update: {},
  }).catch(() => undefined);
}

