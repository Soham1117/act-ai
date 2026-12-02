import { z } from "zod";

// Strict input schemas for approval-gated time writes (bodies stay under the 16 KiB approval-request cap).
const id = z.string().regex(/^[A-Za-z0-9_-]{1,80}$/);
/** America/Chicago local time, the same meaning as the admin form's datetime-local value. */
const local = z.string().regex(/^\d{4}-\d{2}-\d{2}T\d{2}:\d{2}$/);
const reason = z.string().trim().min(3).max(500);
const notes = z.string().trim().max(1000).nullable().optional();
const jobCode = z.string().trim().min(1).max(40);
const breaks = z.array(z.strictObject({ id: id.optional(), start: local, end: local })).max(20).optional();

export const timeEditInput = z.strictObject({
  timeEntryId: id, clockIn: local, clockOut: local.nullable().optional(), jobCode, notes, breaks, reason,
});
export const timeCreateInput = z.strictObject({
  employeeId: id, clockIn: local, clockOut: local, jobCode, notes, breaks, reason,
});
export const timeDeleteInput = z.strictObject({ timeEntryId: id, reason });
export const timeReopenInput = z.strictObject({ timeEntryId: id, reason });
export const timeForceInput = z.strictObject({ timeEntryId: id, clockOut: local, reason });

const bulkEntries = z.array(z.strictObject({ id, rev: z.number().int().positive() })).min(1).max(50);
/** `rev` is the entry's updatedAt in epoch milliseconds, as listed by GET /time-entries/approvals. */
export const bulkApproveInput = z.strictObject({ entries: bulkEntries, notes: z.string().trim().max(1000).optional() });
export const bulkRejectInput = z.strictObject({ entries: bulkEntries, notes: z.string().trim().min(3).max(1000) });
export const reApproveInput = z.strictObject({ timeEntryId: id, notes: z.string().trim().max(1000).optional() });
export const reRejectInput = z.strictObject({ timeEntryId: id, notes: z.string().trim().min(3).max(1000) });

export const massHoursInput = z.strictObject({
  employeeIds: z.array(id).min(1).max(50),
  date: z.string().regex(/^\d{4}-\d{2}-\d{2}$/),
  clockInTime: z.string().regex(/^\d{2}:\d{2}$/),
  clockOutTime: z.string().regex(/^\d{2}:\d{2}$/),
  jobCode,
  breakMin: z.number().int().min(0).max(240),
  reason,
});

export const withApproval = <T extends z.ZodRawShape>(schema: z.ZodObject<T>) =>
  schema.extend({ approvalId: z.uuid() });
