import { revalidatePath } from "next/cache";
import { z } from "zod";
import { db } from "@/lib/db";
import { formatDateOnly } from "@/lib/format";
import { parseDateOnly } from "@/lib/time-rules";
import { claimHermesApproval } from "@/server/hermes-approval";
import { hermesReporting } from "@/server/hermes-reporting";
import { bulkDeleteInput, bulkShiftWhere } from "@/server/hermes-schedule-bulk";
import { readExportInput } from "@/server/reporting-workbook";
import { lockScheduleEmployees } from "@/server/schedule-create";
import { shiftCancelledNotification } from "@/server/schedule-delete";

const approvalIdSchema = z.uuid();

class BulkDeleteConflict extends Error {}

export function POST(request: Request) {
  return hermesReporting(request, "schedules:bulk-delete", async (context) => {
    const body = await readExportInput(request);
    const target = "Schedule:bulk";
    const { approvalId: rawApprovalId, ...rest } = (typeof body === "object" && body !== null ? body : {}) as Record<string, unknown>;
    const approvalIdResult = approvalIdSchema.safeParse(rawApprovalId);
    const parsed = bulkDeleteInput.safeParse(rest);
    if (!approvalIdResult.success || !parsed.success) return { response: new Response(null, { status: 400 }) };
    const approvalId = approvalIdResult.data;
    const input = parsed.data;
    const { employeeIds, from, to, expectedCount } = input;

    try {
      const deleted = await db.$transaction(async (tx) => {
        const approval = await claimHermesApproval(tx, {
          id: approvalId, operation: "schedules:bulk-delete", targetId: "bulk", intent: "bulk-delete", input,
        });
        if (!approval) throw new BulkDeleteConflict();
        await lockScheduleEmployees(tx, employeeIds);
        const where = bulkShiftWhere(input);
        const rows = await tx.schedule.findMany({
          where, select: { employeeId: true, date: true, startTime: true, endTime: true, jobCode: true },
        });
        if (rows.length !== expectedCount) throw new BulkDeleteConflict();
        const result = await tx.schedule.deleteMany({ where });
        if (result.count !== rows.length) throw new BulkDeleteConflict();

        for (const employeeId of employeeIds) {
          const mine = rows.filter((r) => r.employeeId === employeeId);
          if (mine.length === 0) continue;
          const notification = mine.length === 1
            ? shiftCancelledNotification(mine[0]!)
            : {
                type: "SCHEDULE" as const,
                title: `${mine.length} shifts were cancelled`,
                message: `${mine.length} shifts between ${formatDateOnly(parseDateOnly(from))} and ${formatDateOnly(parseDateOnly(to))} were removed from your schedule.`,
                link: "/dashboard/schedule",
              };
          await tx.notification.create({ data: { ...notification, recipients: { create: { employeeId } } } });
        }
        await tx.auditLog.create({
          data: {
            actorEmail: "service:hermes",
            action: "hermes.schedules:bulk-delete",
            resource: target,
            diff: { ...context, status: 200, approvalId, approvedById: approval.approvedById, employeeIds, from, to, deleted: rows.length },
          },
        });
        return rows.length;
      }, { isolationLevel: "ReadCommitted", maxWait: 10_000, timeout: 30_000 });

      try {
        revalidatePath("/admin/schedules");
        revalidatePath("/dashboard/schedule");
      } catch {
        console.error("[hermes] schedule revalidation failed", { requestId: context.requestId });
      }
      return { response: Response.json({ deleted }), target, auditPersisted: true };
    } catch (error) {
      if (!(error instanceof BulkDeleteConflict)) throw error;
      return {
        response: Response.json({ error: "The shifts changed or a current approval is missing." }, { status: 409 }),
        target,
        metadata: { approvalId },
      };
    }
  });
}
