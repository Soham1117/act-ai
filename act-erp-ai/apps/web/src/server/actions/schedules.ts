"use server";

import { revalidatePath } from "next/cache";
import { z } from "zod";
import { db } from "@/lib/db";
import { requireAdmin, requireUser } from "@/lib/auth";
import { audit } from "@/lib/audit";
import { notifyEmployees } from "@/lib/notify";
import { ok, fail, failFromUnknown, type ActionResult } from "@/lib/action-result";
import { formatDateOnly } from "@/lib/format";
import { parseDateOnly } from "@/lib/time-rules";
import {
  dayDiff,
  formatShiftRange,
  shiftDateTimes,
  shiftsOverlap,
  isOvernight,
} from "@/lib/schedule-rules";

import {
  dateRe, timeRe, scheduleSchema, ds, checkTimes, checkJobCode,
  loadNeighbors, leaveWarnings, lockScheduleEmployees, insertValidatedSchedule, newShiftNotification,
} from "@/server/schedule-create";

import { deleteScheduleInTransaction, shiftCancelledNotification } from "@/server/schedule-delete";
import { shiftChangeNotification, updateScheduleSchema, updateValidatedSchedule } from "@/server/schedule-update";

function revalidateSchedules() {
  revalidatePath("/admin/schedules");
  revalidatePath("/dashboard/schedule");
}

// ──────────────────────────────────────────────────────────────────────
// Create
// ──────────────────────────────────────────────────────────────────────

export async function createSchedule(
  input: z.infer<typeof scheduleSchema>,
): Promise<ActionResult<{ id: string; warnings: string[] }>> {
  const admin = await requireAdmin();
  try {
    const data = scheduleSchema.parse(input);
    const result = await db.$transaction(async (tx) => {
      await lockScheduleEmployees(tx, [data.employeeId]);
      return insertValidatedSchedule(tx, data, admin.id);
    }, { isolationLevel: "ReadCommitted" });
    if (!result.ok) return fail(result.error);
    const { created, jobCode } = result;
    const warnings = await leaveWarnings([{ ...data, employeeId: created.employeeId }]);

    await audit({
      action: "schedule.create",
      resource: `Schedule:${created.id}`,
      diff: { employeeId: created.employeeId, date: data.date, startTime: data.startTime, endTime: data.endTime, jobCode },
    });
    await notifyEmployees([created.employeeId], newShiftNotification(created));

    revalidateSchedules();
    return ok({ id: created.id, warnings });
  } catch (err) {
    return failFromUnknown(err);
  }
}

// ──────────────────────────────────────────────────────────────────────
// Update
// ──────────────────────────────────────────────────────────────────────

export async function updateSchedule(
  input: z.infer<typeof updateScheduleSchema>,
): Promise<ActionResult<{ id: string; warnings: string[] }>> {
  await requireAdmin();
  try {
    const data = updateScheduleSchema.parse(input);
    const current = await db.schedule.findUnique({ where: { id: data.id }, select: { employeeId: true } });
    if (!current) return fail("That shift no longer exists. Refresh the page and try again.");
    const result = await db.$transaction(async (tx) => {
      await lockScheduleEmployees(tx, [current.employeeId]);
      return updateValidatedSchedule(tx, data);
    }, { isolationLevel: "ReadCommitted" });
    if ("error" in result) return fail(result.error ?? "Couldn't edit the shift.");
    const { existing, next, updated } = result;
    const warnings = await leaveWarnings([{ employeeId: existing.employeeId, ...next }]);

    await audit({
      action: "schedule.update",
      resource: `Schedule:${updated.id}`,
      diff: {
        employeeId: existing.employeeId,
        before: {
          date: ds(existing.date),
          startTime: existing.startTime,
          endTime: existing.endTime,
          jobCode: existing.jobCode,
        },
        after: next,
      },
    });
    const notification = shiftChangeNotification(existing, updated);
    if (notification) await notifyEmployees([existing.employeeId], notification);
    revalidateSchedules();
    return ok({ id: updated.id, warnings });
  } catch (err) {
    return failFromUnknown(err);
  }
}

// ──────────────────────────────────────────────────────────────────────
// Delete
// ──────────────────────────────────────────────────────────────────────

export async function deleteSchedule(id: string): Promise<ActionResult> {
  await requireAdmin();
  try {
    const existing = await db.$transaction(
      (tx) => deleteScheduleInTransaction(tx, id),
      { isolationLevel: "ReadCommitted" },
    );
    if (!existing) return fail("That shift was already deleted. Refresh the page.");
    await audit({
      action: "schedule.delete",
      resource: `Schedule:${id}`,
      diff: {
        employeeId: existing.employeeId,
        date: ds(existing.date),
        startTime: existing.startTime,
        endTime: existing.endTime,
        jobCode: existing.jobCode,
      },
    });
    await notifyEmployees([existing.employeeId], shiftCancelledNotification(existing));
    revalidateSchedules();
    return ok();
  } catch (err) {
    return failFromUnknown(err);
  }
}

// ──────────────────────────────────────────────────────────────────────
// Bulk
// ──────────────────────────────────────────────────────────────────────

const bulkSchema = z.object({
  employeeIds: z.array(z.string().min(1)).min(1).max(200),
  dates: z.array(z.string().regex(dateRe)).min(1).max(366),
  jobCode: z.string().trim().min(1, "Enter a job code."),
  startTime: z.string().regex(timeRe),
  endTime: z.string().regex(timeRe),
  notes: z.string().max(2000).optional(),
});

/**
 * Bulk create {employees x dates} in ONE transaction. Conflicting slots are
 * skipped (and counted); everything else is all-or-nothing.
 */
export async function createSchedulesBulk(
  input: z.infer<typeof bulkSchema>,
): Promise<ActionResult<{ created: number; skipped: number; warnings: string[] }>> {
  const admin = await requireAdmin();
  try {
    const data = bulkSchema.parse(input);
    const jobCode = data.jobCode.toUpperCase();
    const employeeIds = [...new Set(data.employeeIds)];
    const dates = [...new Set(data.dates)].sort();
    if (employeeIds.length * dates.length > 1500) {
      return fail("That's too many shifts at once (max 1500). Split it into smaller batches.");
    }
    for (const d of dates) {
      const e = checkTimes(d, data.startTime, data.endTime);
      if (e) return fail(e);
    }
    const jcErr = await checkJobCode(jobCode);
    if (jcErr) return fail(jcErr);

    const employees = await db.employee.findMany({
      where: { id: { in: employeeIds } },
      select: { id: true, name: true, employmentStatus: true },
    });
    if (employees.length !== employeeIds.length) {
      return fail("One of the selected employees no longer exists. Refresh and try again.");
    }
    const inactive = employees.filter((e) => e.employmentStatus !== "ACTIVE");
    if (inactive.length > 0) {
      return fail(
        `Only active employees can be scheduled. Remove: ${inactive.map((e) => e.name).join(", ")}.`,
      );
    }

    const notes = data.notes?.trim() ? data.notes.trim() : null;
    const result = await db.$transaction(async (tx) => {
      await lockScheduleEmployees(tx, employeeIds);
      const existing = await loadNeighbors(tx, employeeIds, dates[0]!, dates[dates.length - 1]!);
      const occupied = [...existing];
      const toCreate: { employeeId: string; date: string }[] = [];
      let skipped = 0;
      for (const employeeId of employeeIds) {
        for (const date of dates) {
          const cand = { date, startTime: data.startTime, endTime: data.endTime };
          if (occupied.some((o) => o.employeeId === employeeId && shiftsOverlap(cand, o))) {
            skipped++;
            continue;
          }
          occupied.push({ id: "new", employeeId, ...cand });
          toCreate.push({ employeeId, date });
        }
      }
      if (toCreate.length > 0) {
        await tx.schedule.createMany({
          data: toCreate.map((c) => ({
            employeeId: c.employeeId,
            date: parseDateOnly(c.date)!,
            jobCode,
            startTime: data.startTime,
            endTime: data.endTime,
            notes,
            createdById: admin.id,
          })),
        });
      }
      return { toCreate, skipped };
    }, { isolationLevel: "ReadCommitted" });

    const warnings = await leaveWarnings(
      result.toCreate.map((c) => ({
        ...c,
        startTime: data.startTime,
        endTime: data.endTime,
      })),
    );

    await audit({
      action: "schedule.bulk_create",
      resource: "Schedule:bulk",
      diff: {
        employeeIds,
        dates: [dates[0], dates[dates.length - 1]],
        startTime: data.startTime,
        endTime: data.endTime,
        jobCode,
        created: result.toCreate.length,
        skipped: result.skipped,
      },
    });
    const perEmployee = new Map<string, number>();
    for (const c of result.toCreate) {
      perEmployee.set(c.employeeId, (perEmployee.get(c.employeeId) ?? 0) + 1);
    }
    for (const [employeeId, n] of perEmployee) {
      await notifyEmployees([employeeId], {
        type: "SCHEDULE",
        title: n === 1 ? "New shift scheduled" : `${n} new shifts scheduled`,
        message:
          n === 1
            ? `${formatDateOnly(parseDateOnly(result.toCreate.find((c) => c.employeeId === employeeId)!.date))}, ${formatShiftRange(data.startTime, data.endTime)} (${jobCode}).`
            : `${n} shifts, ${formatShiftRange(data.startTime, data.endTime)} (${jobCode}), between ${formatDateOnly(parseDateOnly(dates[0]!))} and ${formatDateOnly(parseDateOnly(dates[dates.length - 1]!))}.`,
        link: "/dashboard/schedule",
      });
    }
    revalidateSchedules();
    return ok({ created: result.toCreate.length, skipped: result.skipped, warnings });
  } catch (err) {
    return failFromUnknown(err);
  }
}

// ──────────────────────────────────────────────────────────────────────
// Reads for month navigation (past and future months)
// ──────────────────────────────────────────────────────────────────────

const rangeSchema = z.object({ start: z.string().regex(dateRe), end: z.string().regex(dateRe) });

export type ScheduleEvent = {
  id: string;
  title: string;
  start: string; // "YYYY-MM-DD HH:mm"
  end: string;
  description: string;
  employeeId: string;
  employeeName: string;
  departmentId: string | null;
  departmentName: string | null;
  jobCode: string;
  notes: string | null;
  date: string;
  startTime: string;
  endTime: string;
  overnight: boolean;
};

function rangeBounds(input: z.infer<typeof rangeSchema>) {
  const data = rangeSchema.parse(input);
  const start = parseDateOnly(data.start);
  const end = parseDateOnly(data.end);
  if (!start || !end || end < start) return null;
  if (dayDiff(data.start, data.end) > 100) return null;
  // One extra day back so an overnight shift that began before the range still shows.
  return { gte: new Date(start.getTime() - 86_400_000), lte: end };
}

/** Admin: all shifts overlapping a date range. */
export async function getScheduleEvents(
  input: z.infer<typeof rangeSchema>,
): Promise<ActionResult<{ events: ScheduleEvent[] }>> {
  await requireAdmin();
  try {
    const bounds = rangeBounds(input);
    if (!bounds) return fail("That date range isn't valid.");
    const rows = await db.schedule.findMany({
      where: { date: bounds },
      include: {
        employee: {
          select: { name: true, department: { select: { id: true, name: true } } },
        },
      },
      orderBy: [{ date: "asc" }, { startTime: "asc" }],
      take: 5000,
    });
    return ok({
      events: rows.map((s) => {
        const date = ds(s.date);
        const over = isOvernight(s.startTime, s.endTime);
        const { start, end } = shiftDateTimes(date, s.startTime, s.endTime);
        return {
          id: s.id,
          title: `${s.employee.name} · ${s.jobCode}${over ? " (+1 day)" : ""}`,
          start,
          end,
          description: s.notes ?? "",
          employeeId: s.employeeId,
          employeeName: s.employee.name,
          departmentId: s.employee.department?.id ?? null,
          departmentName: s.employee.department?.name ?? null,
          jobCode: s.jobCode,
          notes: s.notes,
          date,
          startTime: s.startTime,
          endTime: s.endTime,
          overnight: over,
        };
      }),
    });
  } catch (err) {
    return failFromUnknown(err);
  }
}

/** Employee: my own shifts overlapping a date range (read-only). */
export async function getMyScheduleEvents(
  input: z.infer<typeof rangeSchema>,
): Promise<
  ActionResult<{
    events: { id: string; title: string; start: string; end: string; description: string }[];
  }>
> {
  const user = await requireUser();
  try {
    if (!user.employeeId) return ok({ events: [] });
    const bounds = rangeBounds(input);
    if (!bounds) return fail("That date range isn't valid.");
    const rows = await db.schedule.findMany({
      where: { employeeId: user.employeeId, date: bounds },
      orderBy: [{ date: "asc" }, { startTime: "asc" }],
    });
    return ok({
      events: rows.map((s) => {
        const { start, end } = shiftDateTimes(ds(s.date), s.startTime, s.endTime);
        return {
          id: s.id,
          title: `${s.jobCode}${isOvernight(s.startTime, s.endTime) ? " (+1 day)" : ""}`,
          start,
          end,
          description: s.notes ?? "",
        };
      }),
    });
  } catch (err) {
    return failFromUnknown(err);
  }
}
