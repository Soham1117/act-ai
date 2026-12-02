import { Prisma } from "@prisma/client";
import { db } from "@/lib/db";
import {
  DEFAULT_MUST_BE_ACTIVE, createJobCodeInTx, jobCodeSchema, updateJobCodeInTx,
} from "@/server/employee-catalog";
import { assertRevision, hermesIdempotentWrite, HermesWriteError } from "@/server/hermes-employees-write";
import { jobCodeCreateInput, jobCodeUpdateInput } from "@/server/hermes-employees-schemas";
import { hermesReporting } from "@/server/hermes-reporting";

const pageSize = 50;

export function GET(request: Request) {
  return hermesReporting(request, "job-codes:read", async () => {
    const params = new URL(request.url).searchParams;
    const after = params.get("after");
    if (after !== null && (!after || after.length > 128)) {
      return { response: Response.json({ error: "Invalid pagination cursor." }, { status: 400 }), target: "JobCode" };
    }

    const rows = await db.jobCode.findMany({
      where: after === null ? undefined : { code: { gt: after } },
      orderBy: { code: "asc" },
      take: pageSize + 1,
      select: { id: true, code: true, title: true, description: true, isActive: true, isDefault: true, departmentId: true, updatedAt: true },
    });
    const jobCodes = rows.slice(0, pageSize);
    return {
      response: Response.json({
        jobCodes,
        nextCursor: rows.length > pageSize ? jobCodes[pageSize - 1].code : null,
      }),
      target: "JobCode",
      metadata: { resultCount: jobCodes.length },
    };
  });
}

const paths = ["/admin/job-codes"];

function uniqueViolation(error: unknown) {
  return error instanceof Prisma.PrismaClientKnownRequestError && error.code === "P2002";
}

async function assertDepartment(tx: Prisma.TransactionClient, departmentId: string | null | undefined) {
  if (departmentId && !await tx.department.findUnique({ where: { id: departmentId }, select: { id: true } })) {
    throw new HermesWriteError("That department does not exist.", 400);
  }
}

// The pay rate field is never read or written through the API; new codes get the default "NA".
export function POST(request: Request) {
  return hermesReporting(request, "job-codes:create", (context) =>
    hermesIdempotentWrite(request, context, {
      scope: "job-codes:create", resourceType: "JobCode", schema: jobCodeCreateInput, paths, status: 201,
      async run(tx, fields) {
        const data = jobCodeSchema.parse(fields);
        if (data.isDefault && !data.isActive) throw new HermesWriteError(DEFAULT_MUST_BE_ACTIVE, 400);
        await assertDepartment(tx, data.departmentId);
        let jc;
        try {
          jc = await createJobCodeInTx(tx, data);
        } catch (error) {
          if (uniqueViolation(error)) throw new HermesWriteError("A job code with that code already exists.");
          throw error;
        }
        return {
          body: { id: jc.id, updatedAt: jc.updatedAt },
          target: `JobCode:${jc.id}`,
          audit: { code: data.code, title: data.title, isDefault: data.isDefault },
        };
      },
    }));
}

export function PATCH(request: Request) {
  return hermesReporting(request, "job-codes:update", (context) =>
    hermesIdempotentWrite(request, context, {
      scope: "job-codes:update", resourceType: "JobCode", schema: jobCodeUpdateInput, paths,
      async run(tx, { id, expectedUpdatedAt, ...fields }) {
        const before = await tx.jobCode.findUnique({ where: { id } });
        if (!before) throw new HermesWriteError("That job code no longer exists.", 404);
        assertRevision(new Date(expectedUpdatedAt), before.updatedAt, "job code");
        // Active state and pay rate keep their current values; use activate/deactivate for the former.
        const data = jobCodeSchema.parse({ ...fields, rate: before.rate, isActive: before.isActive });
        if (data.isDefault && !data.isActive) throw new HermesWriteError(DEFAULT_MUST_BE_ACTIVE, 400);
        await assertDepartment(tx, data.departmentId);
        let jc;
        try {
          jc = await updateJobCodeInTx(tx, id, data);
        } catch (error) {
          if (uniqueViolation(error)) throw new HermesWriteError("A job code with that code already exists.");
          throw error;
        }
        const changed = <T,>(a: T, b: T) => (a === b ? undefined : { from: a, to: b });
        return {
          body: { id, updatedAt: jc.updatedAt },
          target: `JobCode:${id}`,
          audit: {
            code: changed(before.code, data.code),
            title: changed(before.title, data.title),
            isDefault: changed(before.isDefault, data.isDefault),
          },
        };
      },
    }));
}
