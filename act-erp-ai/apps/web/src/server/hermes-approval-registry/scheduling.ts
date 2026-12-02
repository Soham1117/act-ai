import { z } from "zod";
import type { HermesApprovalDefinition } from "@/server/hermes-approval-types";
import { bulkDeleteInput, countBulkShifts } from "@/server/hermes-schedule-bulk";

const templateDeleteInput = z.strictObject({ templateId: z.string().regex(/^[A-Za-z0-9_-]{1,80}$/) });

// Approval-gated Hermes operations owned by the scheduling domain.
// eslint-disable-next-line @typescript-eslint/no-explicit-any
export const schedulingApprovals: HermesApprovalDefinition<any>[] = [
  {
    operation: "schedule-templates:delete",
    resourceType: "ScheduleTemplate",
    intent: "delete",
    label: "Delete a schedule template",
    input: templateDeleteInput,
    reason: "audit",
    async currentRevision(tx, targetId, input: z.infer<typeof templateDeleteInput>) {
      if (input.templateId !== targetId) return null;
      const template = await tx.scheduleTemplate.findUnique({ where: { id: targetId }, select: { updatedAt: true } });
      return template && { revision: template.updatedAt };
    },
    async describe(tx, targetId) {
      const template = await tx.scheduleTemplate.findUnique({ where: { id: targetId }, select: { name: true } });
      return `Delete schedule template "${template?.name ?? targetId}".`;
    },
  },
  {
    operation: "schedules:bulk-delete",
    resourceType: "Schedule",
    intent: "bulk-delete",
    label: "Delete shifts for several employees over a date range",
    input: bulkDeleteInput,
    reason: "audit",
    async currentRevision(tx, targetId, input: z.infer<typeof bulkDeleteInput>) {
      if (targetId !== "bulk") return null;
      return (await countBulkShifts(tx, input)) === input.expectedCount ? { revision: null } : null;
    },
    async describe(_tx, _targetId, input: z.infer<typeof bulkDeleteInput>) {
      return `Delete ${input.expectedCount} shifts for ${input.employeeIds.length} employee(s) from ${input.from} to ${input.to}.`;
    },
  },
];
