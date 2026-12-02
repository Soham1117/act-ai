import { revalidatePath } from "next/cache";
import { z } from "zod";
import { db } from "@/lib/db";
import { assignChecklistTemplate } from "@/server/document-onboarding";
import { hermesReporting } from "@/server/hermes-reporting";
import { recordPage, recordPageQuery, recordPageSize, validRecordId } from "@/server/hermes-record-page";
import { readExportInput } from "@/server/reporting-workbook";

const assignSchema = z.strictObject({
  employeeId: z.string().regex(/^[A-Za-z0-9_-]{1,80}$/),
  versionId: z.string().regex(/^[A-Za-z0-9_-]{1,80}$/),
  required: z.boolean().default(true),
});

/** Checklist items for one employee. Employee notes and review notes are not returned. */
export function GET(request: Request) {
  return hermesReporting(request, "onboarding-checklists:read", async () => {
    const query = recordPageQuery(request);
    if (!query || !validRecordId(query.employeeId)) {
      return { response: Response.json({ error: "Provide a valid employee ID and pagination cursor." }, { status: 400 }), target: "OnboardingChecklistItem" };
    }
    const target = `Employee:${query.employeeId}`;
    const rows = await db.onboardingChecklistItem.findMany({
      where: { employeeId: query.employeeId, id: query.after ? { gt: query.after } : undefined },
      orderBy: { id: "asc" },
      take: recordPageSize + 1,
      select: {
        id: true, versionId: true, title: true, itemType: true, required: true, status: true,
        submittedDocumentId: true, reviewedAt: true, createdAt: true, updatedAt: true,
      },
    });
    const { records, nextCursor } = recordPage(rows);
    return { response: Response.json({ employeeId: query.employeeId, items: records, nextCursor }), target, metadata: { resultCount: records.length } };
  });
}

/** Assign an approved onboarding template to an employee. Naturally idempotent: a repeat returns the existing item. */
export function POST(request: Request) {
  return hermesReporting(request, "onboarding-checklists:assign", async (context) => {
    const input = assignSchema.safeParse(await readExportInput(request));
    if (!input.success) return { response: new Response(null, { status: 400 }), target: "OnboardingChecklistItem" };
    const target = `Employee:${input.data.employeeId}`;
    try {
      const result = await db.$transaction(async (tx) => {
        const assigned = await assignChecklistTemplate(tx, input.data);
        if (assigned.created) {
          await tx.auditLog.create({
            data: {
              actorEmail: "service:hermes", action: "hermes.onboarding-checklists:assign", resource: `OnboardingChecklistItem:${assigned.id}`,
              diff: { requestId: context.requestId, credentialId: context.credentialId, status: 201, owner: assigned.owner, versionId: assigned.versionId, required: input.data.required },
            },
          });
        }
        return assigned;
      });
      if (result.created) {
        try {
          revalidatePath("/admin/onboarding/checklists");
          revalidatePath("/dashboard/onboarding");
        } catch {
          console.error("[hermes] onboarding cache invalidation failed", { requestId: context.requestId });
        }
      }
      return {
        response: Response.json({ id: result.id, created: result.created }, { status: result.created ? 201 : 200 }),
        target,
        ...(result.created ? { auditPersisted: true as const } : { metadata: { replay: "true" } }),
      };
    } catch (error) {
      if (error instanceof Error && error.constructor === Error) {
        return { response: Response.json({ error: error.message }, { status: 409 }), target };
      }
      throw error;
    }
  });
}
