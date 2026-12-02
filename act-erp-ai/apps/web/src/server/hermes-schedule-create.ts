import { createHash } from "node:crypto";
import { revalidatePath } from "next/cache";
import { z } from "zod";
import { db } from "@/lib/db";
import {
  insertValidatedSchedule, leaveWarnings, lockScheduleEmployees, newShiftNotification, scheduleSchema,
} from "@/server/schedule-create";
import { readExportInput } from "@/server/reporting-workbook";

const createSchema = scheduleSchema.omit({ notes: true }).extend({
  employeeId: z.string().regex(/^[A-Za-z0-9_-]{1,80}$/),
  jobCode: scheduleSchema.shape.jobCode.max(128).transform((value) => value.toUpperCase()),
}).strict();

const receiptSchema = z.object({
  scheduleId: z.string(),
  payloadHash: z.string(),
  approvedLeaveOverlap: z.boolean(),
});

function digest(value: string) {
  return createHash("sha256").update(value).digest("hex");
}

export async function createHermesSchedule(request: Request, context: { requestId: string; credentialId: string }) {
  const key = request.headers.get("Idempotency-Key") ?? "";
  const input = createSchema.safeParse(await readExportInput(request));
  if (!/^[A-Za-z0-9_-]{16,80}$/.test(key) || !input.success) {
    return {
      response: Response.json({ error: "Provide a valid Idempotency-Key and shift payload." }, { status: 400 }),
      target: "Schedule",
    };
  }

  const data = input.data;
  const receiptId = `hermes-schedule-${digest(key)}`;
  const payloadHash = digest(JSON.stringify(data));
  const outcome = await db.$transaction(async (tx) => {
    await tx.$executeRaw`SELECT pg_advisory_xact_lock(1373149517, hashtext(${receiptId}))`;
    const prior = await tx.auditLog.findUnique({ where: { id: receiptId }, select: { diff: true } });
    if (prior) {
      const parsed = receiptSchema.parse(prior.diff);
      if (parsed.payloadHash !== payloadHash) {
        return { error: "That Idempotency-Key was already used with a different shift.", status: 409 } as const;
      }
      return { scheduleId: parsed.scheduleId, approvedLeaveOverlap: parsed.approvedLeaveOverlap, replay: true } as const;
    }

    await lockScheduleEmployees(tx, [data.employeeId]);
    const result = await insertValidatedSchedule(tx, data);
    if (!result.ok) return result;
    const { created } = result;
    const approvedLeaveOverlap = (await leaveWarnings([data], tx)).length > 0;

    await tx.notification.create({
      data: {
        ...newShiftNotification(created),
        recipients: { create: { employeeId: created.employeeId } },
      },
    });
    await tx.auditLog.create({
      data: {
        id: receiptId,
        actorEmail: "service:hermes",
        action: "hermes.schedules:create",
        resource: `Schedule:${created.id}`,
        diff: {
          requestId: context.requestId,
          credentialId: context.credentialId,
          status: 201,
          scheduleId: created.id,
          payloadHash,
          employeeId: created.employeeId,
          date: data.date,
          jobCode: data.jobCode,
          startTime: data.startTime,
          endTime: data.endTime,
          approvedLeaveOverlap,
        },
      },
    });
    return { scheduleId: created.id, approvedLeaveOverlap, replay: false } as const;
  }, { isolationLevel: "ReadCommitted", maxWait: 10_000, timeout: 20_000 });

  if ("error" in outcome) {
    return { response: Response.json({ error: outcome.error }, { status: outcome.status }), target: `Employee:${data.employeeId}` };
  }

  const target = `Schedule:${outcome.scheduleId}`;
  const body = { id: outcome.scheduleId, approvedLeaveOverlap: outcome.approvedLeaveOverlap };
  if (outcome.replay) {
    return { response: Response.json(body), target, metadata: { replay: "true" } };
  }
  try {
    revalidatePath("/admin/schedules");
    revalidatePath("/dashboard/schedule");
  } catch {
    console.error("[hermes] schedule revalidation failed", { requestId: context.requestId });
  }
  return { response: Response.json(body, { status: 201 }), target, auditPersisted: true as const };
}
