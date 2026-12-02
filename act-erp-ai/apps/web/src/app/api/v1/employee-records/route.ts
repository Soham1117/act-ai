import { z } from "zod";
import { db } from "@/lib/db";
import { hermesReporting } from "@/server/hermes-reporting";
import { readExportInput } from "@/server/reporting-workbook";

export function GET(request: Request) {
  return hermesReporting(request, "employee-records:read", async () => {
    const employeeId = new URL(request.url).searchParams.get("employeeId");
    if (!employeeId || !/^[A-Za-z0-9_-]{1,80}$/.test(employeeId)) {
      return { response: Response.json({ error: "Provide a valid employee ID." }, { status: 400 }), target: "Employee" };
    }

    const target = `Employee:${employeeId}`;
    const employee = await db.employee.findUnique({
      where: { id: employeeId },
      select: {
        id: true,
        employeeId: true,
        name: true,
        departmentId: true,
        position: true,
        jobTitle: true,
        supervisorId: true,
        primaryJobCodeId: true,
        employmentType: true,
        employmentStatus: true,
        workLocation: true,
        updatedAt: true,
      },
    });
    return {
      response: employee ? Response.json({ employee }) : new Response(null, { status: 404 }),
      target,
    };
  });
}

const workText = z.string().trim().max(2000).nullable().optional().transform((value) => value === "" ? null : value);
const workProfilePatch = z.strictObject({
  expectedUpdatedAt: z.iso.datetime(),
  jobTitle: workText,
  position: workText,
}).refine((value) => value.jobTitle !== undefined || value.position !== undefined);

export function PATCH(request: Request) {
  return hermesReporting(request, "employee-work-profile:write", async ({ requestId, credentialId }) => {
    const employeeId = new URL(request.url).searchParams.get("employeeId");
    if (!employeeId || !/^[A-Za-z0-9_-]{1,80}$/.test(employeeId)) {
      return { response: Response.json({ error: "Provide a valid employee ID." }, { status: 400 }), target: "Employee" };
    }

    const target = `Employee:${employeeId}`;
    const input = workProfilePatch.safeParse(await readExportInput(request));
    if (!input.success) {
      return { response: Response.json({ error: "Provide the current updatedAt value and a job title or position." }, { status: 400 }), target };
    }

    const { expectedUpdatedAt, jobTitle, position } = input.data;
    const expected = new Date(expectedUpdatedAt);
    if (!Number.isFinite(expected.getTime()) || expected.getUTCFullYear() >= 9999) {
      return { response: Response.json({ error: "Provide a valid updatedAt value." }, { status: 400 }), target };
    }
    const updatedAt = new Date(Math.max(Date.now(), expected.getTime() + 1));
    const fields = {
      ...(jobTitle !== undefined ? { jobTitle } : {}),
      ...(position !== undefined ? { position } : {}),
    };
    const status = await db.$transaction(async (tx) => {
      const changed = await tx.employee.updateMany({
        where: { id: employeeId, updatedAt: expected },
        data: { ...fields, updatedAt },
      });
      if (!changed.count) {
        return await tx.employee.findUnique({ where: { id: employeeId }, select: { id: true } }) ? 409 : 404;
      }

      await tx.auditLog.create({
        data: {
          actorEmail: "service:hermes",
          action: "hermes.employee-work-profile:write",
          resource: target,
          diff: { requestId, credentialId, status: 200, fields: Object.keys(fields) },
        },
      });
      return 200;
    });

    if (status !== 200) {
      return { response: new Response(null, { status }), target };
    }
    return {
      response: Response.json({ employeeId, updatedAt }),
      target,
      auditPersisted: true as const,
    };
  });
}
