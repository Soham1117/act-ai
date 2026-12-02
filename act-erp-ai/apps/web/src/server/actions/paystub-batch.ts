"use server";

import { revalidatePath } from "next/cache";
import { z } from "zod";
import { requireAdmin } from "@/lib/auth";
import { db } from "@/lib/db";
import { fail, failFromUnknown, ok, type ActionResult } from "@/lib/action-result";
import { parseDateOnly } from "@/lib/time-rules";
import { type BatchDecision, type BatchPeriodSummary, type BatchPreview, type BatchReceipt } from "@/lib/paystub-import";
import { deleteFile } from "@/lib/storage";
import { IMPORT_PERIOD_NOTE } from "@/server/paystub-periods";
import { analyzePayrollSource, type SourceFile } from "@/server/paystub-analysis";
import { importReviewedPaystubBatch } from "@/server/paystub-batch-import";

const day = z.string().refine((value) => !!parseDateOnly(value), "Enter a valid calendar date.");
const decisionSchema = z.object({
  pageNumber: z.number().int().min(1).max(200), employeeId: z.string().min(1), payPeriodStart: day, payPeriodEnd: day,
  reviewToken: z.string().regex(/^[a-f0-9]{64}$/), confirmed: z.literal(true), overrideReason: z.string().trim().max(500).optional(), dateReason: z.string().trim().max(500).optional(),
  duplicateMode: z.enum(["KEEP", "ADDITIONAL", "REPLACE"]), replaceId: z.string().optional(), replaceVersion: z.string().optional(),
});

export async function previewPaystubBatch(file: SourceFile, options?: { ocr?: boolean }): Promise<ActionResult<BatchPreview>> {
  await requireAdmin();
  try { return ok(await analyzePayrollSource(file, options?.ocr === true)); }
  catch (error) { return failFromUnknown(error); }
}

export async function confirmPaystubBatch(input: { sourceHash: string; ocr: boolean; rows: BatchDecision[] }, file: SourceFile): Promise<ActionResult<{ results: BatchReceipt[]; periods: BatchPeriodSummary }>> {
  const actor = await requireAdmin();
  try {
    const data = z.object({ sourceHash: z.string().regex(/^[a-f0-9]{64}$/), ocr: z.boolean(), rows: z.array(decisionSchema).min(1).max(200) }).parse(input);
    const saved = await importReviewedPaystubBatch(actor, data, file);
    if (!saved.ok) return saved;
    try { revalidatePath("/admin/payroll"); revalidatePath("/dashboard/payroll"); }
    catch { for (const result of saved.results) if (result.status !== "FAILED") result.warning = "Saved successfully. Refresh the payroll page to see the latest documents."; }
    return ok({ results: saved.results, periods: saved.periods });
  } catch (error) { return failFromUnknown(error); }
}

const UNDO_WINDOW_MS = 24 * 60 * 60 * 1000;

/**
 * Removes pages saved by one import: only the caller's own imported documents
 * from the last 24 hours, plus periods that import auto-created and that hold
 * no other documents. Replaced originals are not restored, so the UI does not
 * offer this for batches that replaced documents.
 */
export async function undoPaystubBatch(input: { documentIds: string[]; periodIds: string[] }): Promise<ActionResult<{ removedDocuments: number; removedPeriods: number }>> {
  const actor = await requireAdmin();
  try {
    const data = z.object({ documentIds: z.array(z.string().min(1)).max(500), periodIds: z.array(z.string().min(1)).max(100) }).parse(input);
    const since = new Date(Date.now() - UNDO_WINDOW_MS);
    const docs = await db.payroll.findMany({ where: { id: { in: data.documentIds }, uploadedById: actor.id, importKey: { not: null }, uploadedAt: { gte: since } } });
    if (docs.length) {
      await db.$transaction(async (tx) => {
        await tx.$executeRaw`SELECT pg_advisory_xact_lock(hashtext('payroll-document-write'))`;
        await tx.payroll.deleteMany({ where: { id: { in: docs.map((doc) => doc.id) } } });
        await tx.auditLog.create({ data: { actorId: actor.id, actorEmail: actor.email ?? null, action: "payroll.import.undo", resource: "Payroll:batch", diff: { documentIds: docs.map((doc) => doc.id) } } });
      });
      for (const doc of docs) await deleteFile("payroll", doc.fileName).catch(() => console.error("[payroll] undo: private object cleanup failed"));
    }
    let removedPeriods = 0;
    for (const id of data.periodIds) {
      const period = await db.payrollCalendar.findUnique({ where: { id } });
      if (!period || period.notes !== IMPORT_PERIOD_NOTE || period.createdById !== actor.id || period.createdAt < since) continue;
      const remaining = await db.payroll.count({ where: { payPeriodStart: { lte: period.payPeriodEnd }, payPeriodEnd: { gte: period.payPeriodStart } } });
      if (remaining) continue;
      await db.payrollCalendar.delete({ where: { id } });
      await db.auditLog.create({ data: { actorId: actor.id, actorEmail: actor.email ?? null, action: "payroll.period.delete", resource: `PayrollCalendar:${id}`, diff: { source: "paystub-import-undo" } } });
      removedPeriods++;
    }
    try { revalidatePath("/admin/payroll"); revalidatePath("/dashboard/payroll"); } catch { /* refreshes on next load */ }
    return ok({ removedDocuments: docs.length, removedPeriods });
  } catch (error) { return failFromUnknown(error); }
}
