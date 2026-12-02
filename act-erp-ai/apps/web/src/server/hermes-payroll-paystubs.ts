import { revalidatePath } from "next/cache";
import { PDFDocument } from "pdf-lib";
import { failFromUnknown } from "@/lib/action-result";
import type { Prisma } from "@prisma/client";
import { z } from "zod";
import { db } from "@/lib/db";
import { deleteFile } from "@/lib/storage";
import { UPLOAD_SPECS, validateUpload } from "@/lib/upload-validation";
import { claimHermesApproval } from "@/server/hermes-approval";
import type { HermesApprovalDefinition } from "@/server/hermes-approval-types";
import { readExportInput } from "@/server/reporting-workbook";
import { hermesReporting } from "@/server/hermes-reporting";
import { analyzePayrollSource } from "@/server/paystub-analysis";
import { rememberStubName, reviewedPageSaveInput } from "@/server/paystub-batch-import";
import { commitPayrollDocumentInTx, stagePayrollDocument, type SaveInput, type StagedPayrollDocument } from "@/server/paystub-persistence";
import { ensureImportPeriods } from "@/server/paystub-periods";
import { parseDateOnly } from "@/lib/time-rules";

const id = z.string().regex(/^[A-Za-z0-9_-]{1,80}$/);
const paystubCategories = ["Pay Stub", "Paystub", "Pay-Stub"];

// ── Delete one paystub (approval-gated) ────────────────────────────────────────

export const deletePaystubInput = z.strictObject({ paystubId: id });

async function findPaystub(tx: Pick<Prisma.TransactionClient, "payroll">, paystubId: string) {
  return tx.payroll.findFirst({
    where: { id: paystubId, category: { in: paystubCategories, mode: "insensitive" } },
    select: { id: true, employeeId: true, fileName: true, payPeriodEnd: true, title: true },
  });
}

export const deletePaystubApproval: HermesApprovalDefinition<z.infer<typeof deletePaystubInput>> = {
  operation: "paystubs:delete",
  resourceType: "Payroll",
  intent: "delete",
  label: "Delete an employee paystub",
  input: deletePaystubInput,
  reason: "audit",
  async currentRevision(tx, targetId, input) {
    return input.paystubId === targetId && (await findPaystub(tx, targetId)) ? { revision: null } : null;
  },
  async describe(tx, targetId) {
    const stub = await findPaystub(tx, targetId);
    return stub ? `Delete the paystub for the pay period ending ${stub.payPeriodEnd.toISOString().slice(0, 10)} (employee ${stub.employeeId})` : `Delete paystub ${targetId}`;
  },
};

class PaystubConflict extends Error {}

export function deleteApprovedPaystub(request: Request) {
  return hermesReporting(request, "paystubs:delete", async (context) => {
    const body = deletePaystubInput.extend({ approvalId: z.uuid() }).safeParse(await readExportInput(request, 1024));
    if (!body.success) return { response: Response.json({ error: "Provide a paystub ID and approvalId." }, { status: 400 }), target: "Payroll" };
    const { paystubId, approvalId } = body.data;
    const target = `Payroll:${paystubId}`;
    let fileName = "";
    try {
      await db.$transaction(async (tx) => {
        const approval = await claimHermesApproval(tx, {
          id: approvalId, operation: "paystubs:delete", targetId: paystubId, intent: "delete", input: { paystubId },
        });
        if (!approval) throw new PaystubConflict("A current approval for this exact change is required.");
        const stub = await findPaystub(tx, paystubId);
        if (!stub) throw new PaystubConflict("That paystub no longer exists.");
        await tx.payroll.delete({ where: { id: paystubId } });
        fileName = stub.fileName;
        await tx.auditLog.create({
          data: {
            actorEmail: "service:hermes",
            action: "hermes.paystubs:delete",
            resource: target,
            diff: {
              ...context, status: 200, approvalId, approvedById: approval.approvedById,
              employeeId: stub.employeeId, payPeriodEnd: stub.payPeriodEnd.toISOString().slice(0, 10),
            },
          },
        });
      }, { isolationLevel: "ReadCommitted" });
    } catch (error) {
      if (!(error instanceof PaystubConflict)) throw error;
      return { response: Response.json({ error: error.message }, { status: 409 }), target, metadata: { approvalId } };
    }
    await deleteFile("payroll", fileName).catch(() => console.error("[hermes] paystub object cleanup failed"));
    try { revalidatePath("/admin/payroll"); revalidatePath("/dashboard/payroll"); } catch { console.error("[hermes] paystub revalidation failed"); }
    return { response: Response.json({ paystubId, deleted: true }), target, auditPersisted: true as const };
  });
}

// ── Reviewed paystub import ────────────────────────────────────────────────────

const decisionSchema = z.strictObject({
  pageNumber: z.number().int().min(1).max(200),
  employeeId: id,
  payPeriodStart: z.string().refine((value) => !!parseDateOnly(value)),
  payPeriodEnd: z.string().refine((value) => !!parseDateOnly(value)),
  reviewToken: z.string().regex(/^[a-f0-9]{64}$/),
  confirmed: z.literal(true),
  overrideReason: z.string().trim().max(500).optional(),
  dateReason: z.string().trim().max(500).optional(),
  duplicateMode: z.enum(["KEEP", "ADDITIONAL", "REPLACE"]),
  replaceId: id.optional(),
  replaceVersion: z.string().regex(/^[a-f0-9]{64}$/).optional(),
});
const rowsSchema = z.array(decisionSchema).min(1).max(200);

/**
 * The approval binds the exact reviewed decisions (page → employee, period, duplicate handling), so the admin
 * approves the mapping itself. The execution route must send the identical rows.
 */
export const importApprovalInput = z.strictObject({
  sourceHash: z.string().regex(/^[a-f0-9]{64}$/),
  pageCount: z.number().int().min(1).max(200),
  rows: rowsSchema,
});
type ImportApproval = z.infer<typeof importApprovalInput>;

const uniquePages = (rows: ImportApproval["rows"]) => new Set(rows.map((row) => row.pageNumber)).size === rows.length;

export const paystubImportApproval: HermesApprovalDefinition<ImportApproval> = {
  operation: "paystub-imports:import",
  resourceType: "PayrollImport",
  intent: "import",
  label: "Import reviewed paystub PDF",
  input: importApprovalInput,
  reason: "audit",
  async currentRevision(tx, targetId, input) {
    if (targetId !== input.sourceHash || !uniquePages(input.rows) || input.rows.some((row) => row.pageNumber > input.pageCount)) return null;
    const ids = [...new Set(input.rows.map((row) => row.employeeId))];
    const eligible = await tx.employee.count({ where: { id: { in: ids }, employmentStatus: { not: "PENDING_REVIEW" } } });
    return eligible === ids.length ? { revision: null } : null;
  },
  async describe(tx, _targetId, input) {
    const ids = [...new Set(input.rows.map((row) => row.employeeId))];
    const names = new Map((await tx.employee.findMany({ where: { id: { in: ids } }, select: { id: true, name: true } })).map((e) => [e.id, e.name]));
    const lines = [...input.rows].sort((a, b) => a.pageNumber - b.pageNumber).map((row) => {
      const notes = [
        row.duplicateMode !== "KEEP" && row.duplicateMode.toLowerCase(),
        row.overrideReason && `match override: ${row.overrideReason}`,
        row.dateReason && `date change: ${row.dateReason}`,
      ].filter(Boolean).join("; ");
      return `Page ${row.pageNumber} → ${names.get(row.employeeId) ?? row.employeeId}, ${row.payPeriodStart} to ${row.payPeriodEnd}${notes ? ` (${notes})` : ""}`;
    });
    return [`Publish ${input.rows.length} of ${input.pageCount} pages of paystub PDF ${input.sourceHash.slice(0, 12)}… to employees:`, ...lines].join("\n");
  },
};

const maxSourceBytes = UPLOAD_SPECS.paystub.maxBytes;

async function readSource(request: Request) {
  const length = Number(request.headers.get("content-length"));
  if (!Number.isFinite(length) || length < 1 || length > maxSourceBytes + 256 * 1024) return null;
  let form: FormData;
  try { form = await request.formData(); } catch { return null; }
  const file = form.get("file");
  if (!(file instanceof File) || file.size < 1 || file.size > maxSourceBytes) return null;
  return { form, source: { name: file.name, type: file.type, bytes: await file.arrayBuffer() } };
}

export function previewPaystubImport(request: Request) {
  return hermesReporting(request, "paystub-imports:preview", async () => {
    const read = await readSource(request);
    const target = "PayrollImport";
    if (!read) return { response: Response.json({ error: "Send one PDF in multipart field \"file\" (max 10 MB)." }, { status: 400 }), target };
    const validated = validateUpload("paystub", read.source);
    if (!validated.ok) return { response: Response.json({ error: validated.error }, { status: 400 }), target };
    // OCR is never used: it sends the file to a third-party service.
    const preview = await analyzePayrollSource(read.source, false).catch((error: unknown) => error instanceof Error ? error : new Error("Analysis failed."));
    if (preview instanceof Error) return { response: Response.json({ error: preview.message }, { status: 422 }), target: `PayrollImport:${validated.sha256}` };
    const pages = preview.pages.map((page) => ({
      pageNumber: page.pageNumber,
      status: page.status,
      reason: page.reason,
      parsed: page.parsed && { employeeName: page.parsed.employeeName, payPeriodStart: page.parsed.payPeriodStart, payPeriodEnd: page.parsed.payPeriodEnd, payDate: page.parsed.payDate },
      match: { employeeId: page.match.employeeId, confidence: page.match.confidence, reason: page.match.reason },
      reviewToken: page.reviewToken,
      duplicates: page.duplicates,
    }));
    return {
      response: Response.json({ sourceHash: preview.sourceHash, pageCount: preview.pageCount, pages }),
      target: `PayrollImport:${preview.sourceHash}`,
      metadata: { pageCount: preview.pageCount },
    };
  });
}

const importBody = importApprovalInput.extend({ approvalId: z.uuid() });

/** A reviewer rule or save check failed on one page. Nothing was committed and the approval stays unused. */
class PageFailure extends Error {
  constructor(readonly pageNumber: number, readonly failure: unknown) { super("page failed"); }
}

const unpublishable = (pageNumber: number, error: unknown) =>
  Response.json({ error: `Page ${pageNumber}: ${failFromUnknown(error).error}`, pageNumber }, { status: 422 });

/**
 * All-or-nothing import. Every page passes the reviewer rules, then every page object is staged privately, then one
 * transaction claims the approval, saves every page, and writes the Hermes audit. Any failure rolls the transaction
 * back, removes the staged objects, and leaves the approval unused so Hermes can retry the identical import.
 */
export function importApprovedPaystubs(request: Request) {
  return hermesReporting(request, "paystub-imports:import", async (context) => {
    const target = "PayrollImport";
    const read = await readSource(request);
    const raw = read?.form.get("input");
    let json: unknown = null;
    try { json = typeof raw === "string" && raw.length <= 200_000 ? JSON.parse(raw) : null; } catch { json = null; }
    const body = importBody.safeParse(json);
    if (!read || !body.success) {
      return { response: Response.json({ error: "Send multipart fields \"file\" and \"input\" with sourceHash, pageCount, rows and approvalId." }, { status: 400 }), target };
    }
    const { approvalId, ...approved } = body.data;
    const importTarget = `PayrollImport:${approved.sourceHash}`;
    const conflict = (error: string) => ({ response: Response.json({ error }, { status: 409 }), target: importTarget, metadata: { approvalId } });
    const validated = validateUpload("paystub", read.source);
    if (!validated.ok) return { response: Response.json({ error: validated.error }, { status: 400 }), target: importTarget };
    if (validated.sha256 !== approved.sourceHash || !uniquePages(approved.rows)) return conflict("The file or decisions do not match the approved import.");

    const preview = await analyzePayrollSource(read.source, false);
    if (preview.sourceHash !== approved.sourceHash || preview.pageCount !== approved.pageCount) return conflict("The file or decisions do not match the approved import.");
    const sourcePdf = await PDFDocument.load(read.source.bytes);
    const pending = { id: "", email: "service:hermes", employeeId: null };
    const inputs: SaveInput[] = [];
    for (const row of approved.rows) {
      try { inputs.push(await reviewedPageSaveInput(pending, preview, sourcePdf, read.source, row)); }
      catch (error) { return { response: unpublishable(row.pageNumber, error), target: importTarget, metadata: { approvalId } }; }
    }

    const staged: StagedPayrollDocument[] = [];
    const discardStaged = () => Promise.all(staged.map((object) => deleteFile("payroll", object.path)
      .catch(() => console.error("[hermes] staged paystub object cleanup failed"))));
    let outcome: { approvedById: string; saved: Awaited<ReturnType<typeof commitPayrollDocumentInTx>>[] };
    try {
      for (const input of inputs) staged.push(await stagePayrollDocument(input));
      outcome = await db.$transaction(async (tx) => {
        const approval = await claimHermesApproval(tx, { id: approvalId, operation: "paystub-imports:import", targetId: approved.sourceHash, intent: "import", input: approved });
        if (!approval) throw new PaystubConflict("A current approval for this exact import is required.");
        const actor = { id: approval.approvedById, email: "service:hermes", employeeId: null };
        const saved: Awaited<ReturnType<typeof commitPayrollDocumentInTx>>[] = [];
        for (const [index, input] of inputs.entries()) {
          try { saved.push(await commitPayrollDocumentInTx(tx, { ...input, actor }, staged[index])); }
          catch (error) { throw new PageFailure(input.provenance?.sourcePage ?? 0, error); }
        }
        const count = (status: string) => saved.filter(({ result }) => result.status === status).length;
        await tx.auditLog.create({
          data: {
            actorEmail: "service:hermes",
            action: "hermes.paystub-imports:import",
            resource: importTarget,
            diff: { ...context, status: 200, approvalId, approvedById: approval.approvedById, pageCount: approved.pageCount, rowCount: approved.rows.length, saved: count("SAVED"), existing: count("EXISTING") },
          },
        });
        return { approvedById: approval.approvedById, saved };
      }, { isolationLevel: "ReadCommitted", maxWait: 10_000, timeout: 120_000 });
    } catch (error) {
      await discardStaged();
      if (error instanceof PaystubConflict) return conflict(error.message);
      if (error instanceof PageFailure) return { response: unpublishable(error.pageNumber, error.failure), target: importTarget, metadata: { approvalId } };
      throw error;
    }

    // Committed. Remove objects for pages that were already saved and objects replaced by this import.
    await Promise.all(outcome.saved.flatMap(({ result, oldPath }, index) => [
      ...(result.status === "SAVED" ? [] : [staged[index].path]),
      ...(oldPath ? [oldPath] : []),
    ]).map((path) => deleteFile("payroll", path).catch(() => console.error("[hermes] paystub object cleanup failed"))));
    const filed = approved.rows.map((row) => {
      const page = preview.pages.find((candidate) => candidate.pageNumber === row.pageNumber);
      return { start: row.payPeriodStart, end: row.payPeriodEnd, payDate: page?.parsed?.payDate ?? null };
    });
    const periods = await ensureImportPeriods(outcome.approvedById, filed).catch(() => ({ created: [], existing: 0, skipped: [] }));
    for (const [index, row] of approved.rows.entries()) {
      const page = preview.pages.find((candidate) => candidate.pageNumber === row.pageNumber);
      if (outcome.saved[index].result.status === "SAVED" && page?.parsed?.employeeName && !page.match.nameOk) {
        await rememberStubName(outcome.approvedById, row.employeeId, page.parsed.employeeName);
      }
    }
    try { revalidatePath("/admin/payroll"); revalidatePath("/dashboard/payroll"); } catch { console.error("[hermes] paystub import revalidation failed"); }
    return {
      response: Response.json({ results: outcome.saved.map(({ result }) => result), periods }),
      target: importTarget,
      auditPersisted: true as const,
    };
  });
}
