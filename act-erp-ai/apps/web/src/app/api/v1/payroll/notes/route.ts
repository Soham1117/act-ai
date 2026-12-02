import { revalidatePath } from "next/cache";
import { z } from "zod";
import { db } from "@/lib/db";
import { readExportInput } from "@/server/reporting-workbook";
import { recordPageSize, validRecordId } from "@/server/hermes-record-page";
import { hermesReporting } from "@/server/hermes-reporting";
import { savePayrollNoteInTransaction } from "@/server/payroll-note-save";

const id = z.string().regex(/^[A-Za-z0-9_-]{1,80}$/);
const putSchema = z.strictObject({
  periodId: id,
  employeeId: id,
  /** An empty note removes it. */
  note: z.string().trim().max(500),
  /** Revision of the current note, or null when none exists yet. */
  expectedUpdatedAt: z.iso.datetime().nullable(),
});

export function GET(request: Request) {
  return hermesReporting(request, "payroll-notes:read", async () => {
    const params = new URL(request.url).searchParams;
    const periodId = params.get("periodId");
    const after = params.get("after");
    if (!validRecordId(periodId) || params.getAll("periodId").length !== 1 ||
        (after !== null && !validRecordId(after)) || params.getAll("after").length > 1) {
      return { response: Response.json({ error: "Provide one valid period ID and a valid cursor." }, { status: 400 }), target: "PayrollNote" };
    }
    const target = `PayrollCalendar:${periodId}`;
    const period = await db.payrollCalendar.findUnique({ where: { id: periodId }, select: { payPeriodStart: true, payPeriodEnd: true } });
    if (!period) return { response: new Response(null, { status: 404 }), target };

    const rows = await db.payrollPeriodNote.findMany({
      where: { periodStart: period.payPeriodStart, periodEnd: period.payPeriodEnd, ...(after ? { employeeId: { gt: after } } : {}) },
      orderBy: { employeeId: "asc" },
      take: recordPageSize + 1,
      select: { employeeId: true, note: true, updatedAt: true },
    });
    const page = rows.slice(0, recordPageSize);
    const notes = page.map((row) => ({ employeeId: row.employeeId, note: row.note, updatedAt: row.updatedAt }));
    return {
      response: Response.json({ periodId, notes, nextCursor: rows.length > recordPageSize ? page[page.length - 1].employeeId : null }),
      target,
      metadata: { resultCount: notes.length },
    };
  });
}

class NoteConflict extends Error {}

export function PUT(request: Request) {
  return hermesReporting(request, "payroll-notes:write", async (context) => {
    const input = putSchema.safeParse(await readExportInput(request, 4096));
    if (!input.success) {
      return { response: Response.json({ error: "Provide a period, employee, note and current revision." }, { status: 400 }), target: "PayrollNote" };
    }
    const { periodId, employeeId, note, expectedUpdatedAt } = input.data;
    const target = `PayrollCalendar:${periodId}`;
    const employee = await db.employee.findUnique({ where: { id: employeeId }, select: { id: true } });
    if (!employee) return { response: new Response(null, { status: 404 }), target };

    try {
      const saved = await db.$transaction(async (tx) => {
        const outcome = await savePayrollNoteInTransaction(tx, {
          periodId, employeeId, note, actorId: null, expectedUpdatedAt: expectedUpdatedAt ? new Date(expectedUpdatedAt) : null,
        });
        if (!outcome.ok) throw new NoteConflict(outcome.error);
        await tx.auditLog.create({
          data: {
            actorEmail: "service:hermes",
            action: "hermes.payroll-notes:write",
            resource: target,
            diff: { ...context, status: 200, employeeId, removed: !note },
          },
        });
        return outcome;
      });
      try { revalidatePath(`/admin/payroll/${periodId}`); } catch { console.error("[hermes] payroll note revalidation failed"); }
      return { response: Response.json({ periodId, employeeId, updatedAt: saved.updatedAt }), target, auditPersisted: true as const };
    } catch (error) {
      if (!(error instanceof NoteConflict)) throw error;
      return { response: Response.json({ error: error.message }, { status: 409 }), target };
    }
  });
}
