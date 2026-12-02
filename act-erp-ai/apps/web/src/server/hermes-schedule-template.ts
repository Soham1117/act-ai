import { Prisma } from "@prisma/client";
import { revalidatePath } from "next/cache";
import { z } from "zod";
import { db } from "@/lib/db";
import { shiftDurationMinutes } from "@/lib/schedule-rules";
import { weekdayNames, weekdaysSchema } from "@/server/hermes-schedule-bulk";
import { findScheduleReceipt, idempotencyKeyRe, scheduleReceipt } from "@/server/hermes-schedule-receipt";
import { readExportInput } from "@/server/reporting-workbook";
import { checkJobCode, checkTimes, timeRe } from "@/server/schedule-create";

type Context = { requestId: string; credentialId: string };

const name = z.string().trim().min(1).max(100);
const description = z.string().trim().max(500);
const jobCode = z.string().trim().min(1).max(128);

const createSchema = z.strictObject({
  name,
  description: description.optional(),
  jobCode: jobCode.optional(),
  weekdays: weekdaysSchema,
  startTime: z.string().regex(timeRe),
  endTime: z.string().regex(timeRe),
});

const updateSchema = z.strictObject({
  id: z.string().regex(/^[A-Za-z0-9_-]{1,80}$/),
  expectedUpdatedAt: z.iso.datetime(),
  name: name.optional(),
  description: description.nullable().optional(),
  jobCode: jobCode.nullable().optional(),
  weekdays: weekdaysSchema.optional(),
  startTime: z.string().regex(timeRe).optional(),
  endTime: z.string().regex(timeRe).optional(),
  isActive: z.boolean().optional(),
}).refine((input) => Object.keys(input).some((k) => k !== "id" && k !== "expectedUpdatedAt"));

function dayFlags(weekdays: readonly string[]) {
  const on = (d: (typeof weekdayNames)[number]) => weekdays.includes(d);
  return {
    sunday: on("sun"), monday: on("mon"), tuesday: on("tue"), wednesday: on("wed"),
    thursday: on("thu"), friday: on("fri"), saturday: on("sat"),
  };
}

function hoursPerDay(startTime: string, endTime: string) {
  return Math.round((shiftDurationMinutes(startTime, endTime) / 60) * 100) / 100;
}

function revalidate(requestId: string) {
  try {
    revalidatePath("/admin/schedules");
  } catch {
    console.error("[hermes] schedule template revalidation failed", { requestId });
  }
}

function duplicate(error: unknown) {
  return error instanceof Prisma.PrismaClientKnownRequestError && error.code === "P2002";
}

export async function createHermesScheduleTemplate(request: Request, context: Context) {
  const key = request.headers.get("Idempotency-Key") ?? "";
  const parsed = createSchema.safeParse(await readExportInput(request));
  if (!idempotencyKeyRe.test(key) || !parsed.success) {
    return {
      response: Response.json({ error: "Provide a valid Idempotency-Key and template payload." }, { status: 400 }),
      target: "ScheduleTemplate",
    };
  }
  const data = parsed.data;
  const receipt = scheduleReceipt("schedule-template", key, data);
  const code = data.jobCode?.toUpperCase();

  try {
    const outcome = await db.$transaction(async (tx) => {
      const prior = await findScheduleReceipt(tx, receipt);
      if (prior?.conflict) return { error: "That Idempotency-Key was already used with a different template.", status: 409 } as const;
      if (prior) return { replay: true, body: prior.result } as const;

      const problem = checkTimes("2000-01-01", data.startTime, data.endTime) ?? (code ? await checkJobCode(code, tx) : null);
      if (problem) return { error: problem, status: 422 } as const;

      const created = await tx.scheduleTemplate.create({
        data: {
          name: data.name,
          description: data.description || null,
          jobCode: code ?? null,
          ...dayFlags(data.weekdays),
          hoursPerDay: hoursPerDay(data.startTime, data.endTime),
          startTime: data.startTime,
          endTime: data.endTime,
        },
        select: { id: true, updatedAt: true },
      });
      const body = { id: created.id, updatedAt: created.updatedAt };
      await tx.auditLog.create({
        data: {
          id: receipt.id,
          actorEmail: "service:hermes",
          action: "hermes.schedule-templates:create",
          resource: `ScheduleTemplate:${created.id}`,
          diff: { ...context, status: 201, payloadHash: receipt.payloadHash, result: body, name: data.name },
        },
      });
      return { replay: false, body } as const;
    }, { isolationLevel: "ReadCommitted" });

    if ("error" in outcome) return { response: Response.json({ error: outcome.error }, { status: outcome.status }), target: "ScheduleTemplate" };
    if (outcome.replay) return { response: Response.json(outcome.body), target: "ScheduleTemplate", metadata: { replay: "true" } };
    revalidate(context.requestId);
    return { response: Response.json(outcome.body, { status: 201 }), target: "ScheduleTemplate", auditPersisted: true as const };
  } catch (error) {
    if (!duplicate(error)) throw error;
    return { response: Response.json({ error: "A template with that name already exists." }, { status: 409 }), target: "ScheduleTemplate" };
  }
}

export async function editHermesScheduleTemplate(request: Request, context: Context) {
  const parsed = updateSchema.safeParse(await readExportInput(request));
  if (!parsed.success) {
    return {
      response: Response.json({ error: "Provide a template ID, its current revision, and at least one change." }, { status: 400 }),
      target: "ScheduleTemplate",
    };
  }
  const { id, expectedUpdatedAt, weekdays, ...changes } = parsed.data;
  const target = `ScheduleTemplate:${id}`;

  try {
    const outcome = await db.$transaction(async (tx) => {
      const current = await tx.scheduleTemplate.findUnique({ where: { id } });
      if (!current) return { status: 404 } as const;
      if (current.updatedAt.getTime() !== Date.parse(expectedUpdatedAt)) {
        return { status: 409, error: "That template changed. Read the current revision before editing." } as const;
      }
      const startTime = changes.startTime ?? current.startTime;
      const endTime = changes.endTime ?? current.endTime;
      const code = changes.jobCode === undefined ? undefined : changes.jobCode?.toUpperCase() ?? null;
      const problem = checkTimes("2000-01-01", startTime, endTime) ?? (code ? await checkJobCode(code, tx) : null);
      if (problem) return { status: 422, error: problem } as const;

      const updated = await tx.scheduleTemplate.update({
        where: { id, updatedAt: current.updatedAt },
        data: {
          name: changes.name,
          description: changes.description === undefined ? undefined : changes.description || null,
          jobCode: code,
          ...(weekdays ? dayFlags(weekdays) : {}),
          startTime,
          endTime,
          hoursPerDay: hoursPerDay(startTime, endTime),
          isActive: changes.isActive,
        },
        select: { updatedAt: true },
      });
      await tx.auditLog.create({
        data: {
          actorEmail: "service:hermes",
          action: "hermes.schedule-templates:update",
          resource: target,
          diff: {
            ...context, status: 200, previousRevision: expectedUpdatedAt, revision: updated.updatedAt.toISOString(),
            fields: Object.keys(parsed.data).filter((k) => k !== "id" && k !== "expectedUpdatedAt"),
          },
        },
      });
      return { status: 200, updatedAt: updated.updatedAt } as const;
    }, { isolationLevel: "ReadCommitted" });

    if (outcome.status === 404) return { response: new Response(null, { status: 404 }), target };
    if (outcome.status !== 200) return { response: Response.json({ error: outcome.error }, { status: outcome.status }), target };
    revalidate(context.requestId);
    return { response: Response.json({ id, updatedAt: outcome.updatedAt }), target, auditPersisted: true as const };
  } catch (error) {
    if (duplicate(error)) return { response: Response.json({ error: "A template with that name already exists." }, { status: 409 }), target };
    if (error instanceof Prisma.PrismaClientKnownRequestError && error.code === "P2025") {
      return { response: Response.json({ error: "That template changed or was deleted." }, { status: 409 }), target };
    }
    throw error;
  }
}
