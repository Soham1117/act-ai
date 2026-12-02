import { z } from "zod";
import { accessLevelFor } from "@/lib/access";
import { db } from "@/lib/db";
import { claimHermesApproval } from "@/server/hermes-approval";
import { hermesReporting } from "@/server/hermes-reporting";
import { readExportInput } from "@/server/reporting-workbook";
import { revalidateTimePages } from "@/server/time-core";
import { timeReviewNotification, writeTimeReview } from "@/server/time-review";

const schema = z.strictObject({
  timeEntryId: z.string().regex(/^[A-Za-z0-9_-]{1,80}$/),
  approvalId: z.uuid(),
});

class ApprovalConflict extends Error {}

export function reviewApprovedTimeEntry(request: Request, intent: "approve" | "reject") {
  const scope = intent === "approve" ? "time-approvals:approve" : "time-approvals:reject";
  const decision = intent === "approve" ? "APPROVED" : "REJECTED";
  return hermesReporting(request, scope, async (context) => {
    const input = schema.safeParse(await readExportInput(request));
    if (!input.success) return { response: new Response(null, { status: 400 }) };
    const { timeEntryId, approvalId } = input.data;
    const target = `TimeEntry:${timeEntryId}`;

    try {
      await db.$transaction(async (tx) => {
        const approval = await claimHermesApproval(tx, {
          id: approvalId, operation: scope, targetId: timeEntryId, intent,
        });
        if (!approval?.expectedUpdatedAt) throw new ApprovalConflict("A current approval is required.");
        if (intent === "reject" && !approval.reason?.trim()) {
          throw new ApprovalConflict("The approving admin must provide a rejection reason.");
        }
        const entry = await tx.timeEntry.findUnique({
          where: { id: timeEntryId }, select: { employeeId: true, date: true },
        });
        if (!entry) throw new ApprovalConflict("The time entry no longer exists.");
        await tx.$executeRaw`SELECT pg_advisory_xact_lock(hashtext(${entry.employeeId}))`;

        await tx.$queryRaw`SELECT id FROM "User" WHERE id = ${approval.approvedById}::uuid FOR SHARE`;
        await tx.$queryRaw`SELECT id FROM "Employee" WHERE "userId" = ${approval.approvedById}::uuid FOR SHARE`;
        const approver = await tx.user.findUnique({ where: { id: approval.approvedById }, include: { employee: true } });
        if (!approver?.employee || approver.role !== "ADMIN" || accessLevelFor(approver) !== "FULL") {
          throw new ApprovalConflict("The approving admin needs a linked employee profile and current admin access.");
        }

        await tx.$queryRaw`SELECT id FROM "PayrollCalendar"
          WHERE "payPeriodStart" <= ${entry.date} AND "payPeriodEnd" >= ${entry.date} ORDER BY id FOR UPDATE`;
        const closed = await tx.payrollCalendar.findFirst({
          where: { closedAt: { not: null }, payPeriodStart: { lte: entry.date }, payPeriodEnd: { gte: entry.date } },
          select: { id: true },
        });
        if (closed) throw new ApprovalConflict("This entry belongs to a closed pay period.");

        const updated = await writeTimeReview(tx, {
          id: timeEntryId, decision, approverId: approver.employee.id,
          notes: approval.reason, expectedUpdatedAt: approval.expectedUpdatedAt,
        });
        if (!updated) throw new ApprovalConflict("The entry changed or is no longer pending review.");
        await tx.notification.create({
          data: {
            ...timeReviewNotification(decision, updated.date, updated.totalWorkMin, approval.reason),
            recipients: { create: { employeeId: updated.employeeId } },
          },
        });
        await tx.auditLog.create({
          data: {
            actorEmail: "service:hermes",
            action: `hermes.${scope}`,
            resource: target,
            diff: { ...context, status: 200, approvalId, approvedById: approval.approvedById },
          },
        });
      }, { maxWait: 10_000, timeout: 20_000 });
    } catch (error) {
      if (!(error instanceof ApprovalConflict)) throw error;
      return {
        response: Response.json({ error: error.message }, { status: 409 }),
        target,
        metadata: { approvalId },
      };
    }

    try {
      revalidateTimePages();
    } catch {
      console.error("[hermes] time review cache invalidation failed", { requestId: context.requestId });
    }
    return { response: Response.json({ timeEntryId, approvalStatus: decision }), target, auditPersisted: true };
  });
}
