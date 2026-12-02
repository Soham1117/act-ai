import type { Prisma } from "@prisma/client";
import { revalidatePath } from "next/cache";
import { z } from "zod";
import { db } from "@/lib/db";
import { formatDateOnly } from "@/lib/format";
import { dayDiff, formatShiftRange, shiftEndDate, shiftsOverlap } from "@/lib/schedule-rules";
import { parseDateOnly } from "@/lib/time-rules";
import { idempotencyKeyRe, findScheduleReceipt, scheduleReceipt } from "@/server/hermes-schedule-receipt";
import { readExportInput } from "@/server/reporting-workbook";
import {
  checkJobCode, checkTimes, dateRe, ds, loadNeighbors, lockScheduleEmployees, timeRe,
} from "@/server/schedule-create";

export const maxBulkEmployees = 50;
export const maxBulkDays = 31;

/** Index matches Date#getUTCDay. */
export const weekdayNames = ["sun", "mon", "tue", "wed", "thu", "fri", "sat"] as const;
export const weekdaysSchema = z.array(z.enum(weekdayNames)).min(1).max(7)
  .refine((days) => new Set(days).size === days.length, "Weekdays must be unique.");

const id = z.string().regex(/^[A-Za-z0-9_-]{1,80}$/);
export const employeeIdsSchema = z.array(id).min(1).max(maxBulkEmployees)
  .refine((ids) => new Set(ids).size === ids.length, "Employee IDs must be unique.");
const date = z.string().regex(dateRe);

/** Inclusive YYYY-MM-DD dates from..to, or null when invalid or longer than the cap. */
export function dateRange(from: string, to: string): string[] | null {
  const start = parseDateOnly(from);
  if (!start || !parseDateOnly(to)) return null;
  const days = dayDiff(from, to) + 1;
  if (days < 1 || days > maxBulkDays) return null;
  return Array.from({ length: days }, (_, i) => ds(new Date(start.getTime() + i * 86_400_000)));
}

export const bulkDeleteInput = z.strictObject({
  employeeIds: employeeIdsSchema,
  from: date,
  to: date,
  expectedCount: z.number().int().min(1).max(maxBulkEmployees * maxBulkDays),
}).refine((input) => dateRange(input.from, input.to) !== null, "Provide a valid range of up to 31 days.");

export function bulkShiftWhere(input: { employeeIds: string[]; from: string; to: string }) {
  return { employeeId: { in: input.employeeIds }, date: { gte: parseDateOnly(input.from)!, lte: parseDateOnly(input.to)! } };
}

export function countBulkShifts(
  client: Pick<Prisma.TransactionClient, "schedule">,
  input: { employeeIds: string[]; from: string; to: string },
) {
  return client.schedule.count({ where: bulkShiftWhere(input) });
}

const bulkCreateSchema = z.strictObject({
  employeeIds: employeeIdsSchema,
  from: date,
  to: date,
  templateId: id.optional(),
  weekdays: weekdaysSchema.optional(),
  jobCode: z.string().trim().min(1).max(128).optional(),
  startTime: z.string().regex(timeRe).optional(),
  endTime: z.string().regex(timeRe).optional(),
  onConflict: z.enum(["fail", "skip"]).default("fail"),
}).refine((input) => dateRange(input.from, input.to) !== null, "Provide a valid range of up to 31 days.")
  .refine((input) => input.templateId
    ? !input.weekdays && !input.startTime && !input.endTime
    : input.weekdays && input.jobCode && input.startTime && input.endTime,
  "Provide either templateId (with an optional jobCode), or weekdays, jobCode, startTime and endTime.");

type Conflict = { employeeId: string; date: string; existingShiftId: string | null };
type Failure = { error: string; status: number; conflicts?: Conflict[] };

function failure(error: string, status: number, conflicts?: Conflict[]): Failure {
  return { error, status, conflicts };
}

function bulkNotification(dates: string[], startTime: string, endTime: string, jobCode: string) {
  const n = dates.length;
  return {
    type: "SCHEDULE" as const,
    title: n === 1 ? "New shift scheduled" : `${n} new shifts scheduled`,
    message: n === 1
      ? `${formatDateOnly(parseDateOnly(dates[0]!))}, ${formatShiftRange(startTime, endTime)} (${jobCode}).`
      : `${n} shifts, ${formatShiftRange(startTime, endTime)} (${jobCode}), between ${formatDateOnly(parseDateOnly(dates[0]!))} and ${formatDateOnly(parseDateOnly(dates[n - 1]!))}.`,
    link: "/dashboard/schedule",
  };
}

/**
 * Create the same shift for {employees x matching weekdays in a date range} in ONE transaction.
 * Fails with the per-shift conflict list unless onConflict is "skip" (which matches the admin form).
 */
export async function createHermesSchedulesBulk(request: Request, context: { requestId: string; credentialId: string }) {
  const key = request.headers.get("Idempotency-Key") ?? "";
  const parsed = bulkCreateSchema.safeParse(await readExportInput(request));
  const target = "Schedule:bulk";
  if (!idempotencyKeyRe.test(key) || !parsed.success) {
    return {
      response: Response.json({ error: "Provide a valid Idempotency-Key and bulk shift payload (up to 50 employees and 31 days)." }, { status: 400 }),
      target,
    };
  }
  const data = parsed.data;
  const receipt = scheduleReceipt("schedule-bulk", key, data);
  const days = dateRange(data.from, data.to)!;

  const outcome = await db.$transaction(async (tx) => {
    const prior = await findScheduleReceipt(tx, receipt);
    if (prior?.conflict) return failure("That Idempotency-Key was already used with a different request.", 409);
    if (prior) return { replay: true, body: prior.result } as const;

    let weekdays: readonly string[] = data.weekdays ?? [];
    let startTime = data.startTime ?? "";
    let endTime = data.endTime ?? "";
    let jobCode = data.jobCode;
    if (data.templateId) {
      const template = await tx.scheduleTemplate.findUnique({ where: { id: data.templateId } });
      if (!template) return failure("That schedule template doesn't exist.", 404);
      if (!template.isActive) return failure("That schedule template is inactive.", 422);
      const onDays = [template.sunday, template.monday, template.tuesday, template.wednesday, template.thursday, template.friday, template.saturday];
      weekdays = weekdayNames.filter((_, i) => onDays[i]);
      startTime = template.startTime;
      endTime = template.endTime;
      jobCode = data.jobCode ?? template.jobCode ?? undefined;
    }
    if (!jobCode) return failure("That template has no job code. Provide jobCode.", 422);
    jobCode = jobCode.toUpperCase();
    const timeError = checkTimes(data.from, startTime, endTime);
    if (timeError) return failure(timeError, 400);
    const jobCodeError = await checkJobCode(jobCode, tx);
    if (jobCodeError) return failure(jobCodeError, 422);

    const dates = days.filter((d) => weekdays.includes(weekdayNames[parseDateOnly(d)!.getUTCDay()]!));
    if (dates.length === 0) return failure("No days in that range match the weekdays.", 422);

    const employees = await tx.employee.findMany({
      where: { id: { in: data.employeeIds } }, select: { id: true, employmentStatus: true },
    });
    if (employees.length !== data.employeeIds.length) return failure("One of the employees doesn't exist.", 404);
    if (employees.some((e) => e.employmentStatus !== "ACTIVE")) return failure("Only active employees can be scheduled.", 422);

    await lockScheduleEmployees(tx, data.employeeIds);
    const occupied = await loadNeighbors(tx, data.employeeIds, dates[0]!, dates[dates.length - 1]!);
    const created: { employeeId: string; date: string }[] = [];
    const conflicts: Conflict[] = [];
    for (const employeeId of data.employeeIds) {
      for (const d of dates) {
        const candidate = { date: d, startTime, endTime };
        const clash = occupied.find((o) => o.employeeId === employeeId && shiftsOverlap(candidate, o));
        if (clash) {
          conflicts.push({ employeeId, date: d, existingShiftId: clash.id === "new" ? null : clash.id });
          continue;
        }
        occupied.push({ id: "new", employeeId, ...candidate });
        created.push({ employeeId, date: d });
      }
    }
    if (conflicts.length > 0 && data.onConflict === "fail") {
      return failure("Some shifts overlap existing shifts. Nothing was created.", 409, conflicts);
    }

    let leaves: { employeeId: string; startDate: Date; endDate: Date }[] = [];
    if (created.length > 0) {
      await tx.schedule.createMany({
        data: created.map((c) => ({ employeeId: c.employeeId, date: parseDateOnly(c.date)!, jobCode, startTime, endTime })),
      });
      leaves = await tx.leaveRequest.findMany({
        where: {
          employeeId: { in: data.employeeIds },
          status: "APPROVED",
          startDate: { lte: parseDateOnly(shiftEndDate(dates[dates.length - 1]!, startTime, endTime))! },
          endDate: { gte: parseDateOnly(dates[0]!)! },
        },
        select: { employeeId: true, startDate: true, endDate: true },
      });
    }

    const shifts = [
      ...created.map((c) => ({
        ...c,
        status: "created" as const,
        approvedLeaveOverlap: leaves.some((l) =>
          l.employeeId === c.employeeId && ds(l.startDate) <= shiftEndDate(c.date, startTime, endTime) && ds(l.endDate) >= c.date),
      })),
      ...conflicts.map((c) => ({ employeeId: c.employeeId, date: c.date, status: "conflict" as const })),
    ];
    for (const employeeId of data.employeeIds) {
      const employeeDates = created.filter((c) => c.employeeId === employeeId).map((c) => c.date);
      if (employeeDates.length === 0) continue;
      await tx.notification.create({
        data: { ...bulkNotification(employeeDates, startTime, endTime, jobCode), recipients: { create: { employeeId } } },
      });
    }
    const body = { created: created.length, skipped: conflicts.length, shifts };
    await tx.auditLog.create({
      data: {
        id: receipt.id,
        actorEmail: "service:hermes",
        action: "hermes.schedules:bulk-create",
        resource: target,
        diff: {
          ...context, status: 201, payloadHash: receipt.payloadHash, result: body,
          employeeIds: data.employeeIds, from: data.from, to: data.to, jobCode, startTime, endTime,
          created: created.length, skipped: conflicts.length,
        },
      },
    });
    return { replay: false, body } as const;
  }, { isolationLevel: "ReadCommitted", maxWait: 10_000, timeout: 30_000 });

  if ("error" in outcome) {
    return { response: Response.json({ error: outcome.error, conflicts: outcome.conflicts }, { status: outcome.status }), target };
  }
  if (outcome.replay) {
    return { response: Response.json(outcome.body), target, metadata: { replay: "true" } };
  }
  try {
    revalidatePath("/admin/schedules");
    revalidatePath("/dashboard/schedule");
  } catch {
    console.error("[hermes] schedule revalidation failed", { requestId: context.requestId });
  }
  return { response: Response.json(outcome.body, { status: 201 }), target, auditPersisted: true as const };
}
