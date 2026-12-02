import { db } from "@/lib/db";
import { departmentSchema } from "@/server/employee-catalog";
import { assertRevision, hermesIdempotentWrite, HermesWriteError } from "@/server/hermes-employees-write";
import { departmentCreateInput, departmentUpdateInput } from "@/server/hermes-employees-schemas";
import { hermesReporting } from "@/server/hermes-reporting";
import { Prisma } from "@prisma/client";

const pageSize = 50;

export function GET(request: Request) {
  return hermesReporting(request, "departments:read", async () => {
    const after = new URL(request.url).searchParams.get("after");
    if (after !== null && (!after || after.length > 128 || after.includes("\u0000"))) {
      return {
        response: Response.json({ error: "Invalid pagination cursor." }, { status: 400 }),
        target: "Department",
      };
    }

    const rows = await db.department.findMany({
      where: after === null ? undefined : { name: { gt: after } },
      orderBy: { name: "asc" },
      take: pageSize + 1,
      select: { id: true, name: true, code: true, description: true, updatedAt: true },
    });
    const departments = rows.slice(0, pageSize);
    return {
      response: Response.json({
        departments,
        nextCursor: rows.length > pageSize ? departments[pageSize - 1].name : null,
      }),
      target: "Department",
      metadata: { resultCount: departments.length },
    };
  });
}

const paths = ["/admin/departments"];

function uniqueViolation(error: unknown) {
  return error instanceof Prisma.PrismaClientKnownRequestError && error.code === "P2002";
}

export function POST(request: Request) {
  return hermesReporting(request, "departments:create", (context) =>
    hermesIdempotentWrite(request, context, {
      scope: "departments:create", resourceType: "Department", schema: departmentCreateInput, paths, status: 201,
      async run(tx, data) {
        let dept;
        try {
          dept = await tx.department.create({ data });
        } catch (error) {
          if (uniqueViolation(error)) throw new HermesWriteError("A department with that name or code already exists.");
          throw error;
        }
        return {
          body: { id: dept.id, updatedAt: dept.updatedAt },
          target: `Department:${dept.id}`,
          audit: { name: data.name, code: data.code },
        };
      },
    }));
}

export function PATCH(request: Request) {
  return hermesReporting(request, "departments:update", (context) =>
    hermesIdempotentWrite(request, context, {
      scope: "departments:update", resourceType: "Department", schema: departmentUpdateInput, paths,
      async run(tx, { id, expectedUpdatedAt, ...fields }) {
        const data = departmentSchema.parse(fields);
        const before = await tx.department.findUnique({ where: { id } });
        if (!before) throw new HermesWriteError("That department no longer exists.", 404);
        assertRevision(new Date(expectedUpdatedAt), before.updatedAt, "department");
        let dept;
        try {
          dept = await tx.department.update({ where: { id }, data });
        } catch (error) {
          if (uniqueViolation(error)) throw new HermesWriteError("A department with that name or code already exists.");
          throw error;
        }
        return {
          body: { id, updatedAt: dept.updatedAt },
          target: `Department:${id}`,
          audit: {
            name: before.name === data.name ? undefined : { from: before.name, to: data.name },
            code: before.code === data.code ? undefined : { from: before.code, to: data.code },
            description: before.description === data.description ? undefined : "[changed]",
          },
        };
      },
    }));
}
