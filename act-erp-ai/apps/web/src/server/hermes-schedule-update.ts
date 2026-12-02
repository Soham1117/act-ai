import { Prisma } from "@prisma/client";
import { revalidatePath } from "next/cache";
import { z } from "zod";
import { db } from "@/lib/db";
import { readExportInput } from "@/server/reporting-workbook";
import { leaveWarnings, lockScheduleEmployees } from "@/server/schedule-create";
import { shiftChangeNotification, updateScheduleSchema, updateValidatedSchedule } from "@/server/schedule-update";

const schema = updateScheduleSchema.omit({ notes: true }).extend({
  id: z.string().regex(/^[A-Za-z0-9_-]{1,80}$/),
  jobCode: z.string().trim().min(1).max(128).optional(),
  expectedUpdatedAt: z.iso.datetime(),
}).strict().refine((input) => [input.date, input.jobCode, input.startTime, input.endTime].some((value) => value !== undefined));

export async function editHermesSchedule(request: Request, context: { requestId: string; credentialId: string }) {
  const input = schema.safeParse(await readExportInput(request));
  if (!input.success) {
    return { response: Response.json({ error: "Provide a shift ID, its current revision, and at least one change." }, { status: 400 }), target: "Schedule" };
  }

  const { expectedUpdatedAt, ...changes } = input.data;
  const target = `Schedule:${changes.id}`;
  const current = await db.schedule.findUnique({ where: { id: changes.id }, select: { employeeId: true } });
  if (!current) return { response: new Response(null, { status: 404 }), target };

  try {
    const result = await db.$transaction(async (tx) => {
      await lockScheduleEmployees(tx, [current.employeeId]);
      const outcome = await updateValidatedSchedule(tx, changes, new Date(expectedUpdatedAt));
      if ("error" in outcome) return { error: outcome.error };
      const { existing, next, updated } = outcome;
      const approvedLeaveOverlap = (await leaveWarnings([{ employeeId: updated.employeeId, ...next }], tx)).length > 0;
      const notification = shiftChangeNotification(existing, updated);
      if (notification) {
        await tx.notification.create({
          data: { ...notification, recipients: { create: { employeeId: updated.employeeId } } },
        });
      }
      await tx.auditLog.create({
        data: {
          actorEmail: "service:hermes", action: "hermes.schedules:update", resource: target,
          diff: { ...context, status: 200, employeeId: updated.employeeId, previousRevision: expectedUpdatedAt, revision: updated.updatedAt.toISOString() },
        },
      });
      return { updated, approvedLeaveOverlap };
    }, { isolationLevel: "ReadCommitted" });
    if ("error" in result) return { response: Response.json({ error: result.error }, { status: 409 }), target };

    try {
      revalidatePath("/admin/schedules");
      revalidatePath("/dashboard/schedule");
    } catch {
      console.error("[hermes] schedule revalidation failed", { requestId: context.requestId });
    }
    return {
      response: Response.json({ id: result.updated.id, updatedAt: result.updated.updatedAt, approvedLeaveOverlap: result.approvedLeaveOverlap }),
      target,
      auditPersisted: true as const,
    };
  } catch (error) {
    if (!(error instanceof Prisma.PrismaClientKnownRequestError) || error.code !== "P2025") throw error;
    return { response: Response.json({ error: "That shift changed or was deleted." }, { status: 409 }), target };
  }
}
