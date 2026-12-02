import { db } from "@/lib/db";
import { hermesReporting } from "@/server/hermes-reporting";
import { createHermesScheduleTemplate, editHermesScheduleTemplate } from "@/server/hermes-schedule-template";
import { recordPage, recordPageQuery, recordPageSize } from "@/server/hermes-record-page";

export function POST(request: Request) {
  return hermesReporting(request, "schedule-templates:create", (context) => createHermesScheduleTemplate(request, context));
}

export function PATCH(request: Request) {
  return hermesReporting(request, "schedule-templates:update", (context) => editHermesScheduleTemplate(request, context));
}

export function GET(request: Request) {
  return hermesReporting(request, "schedule-templates:read", async () => {
    const query = recordPageQuery(request);
    const target = "ScheduleTemplate";
    if (!query || new URL(request.url).searchParams.getAll("after").length > 1) {
      return { response: Response.json({ error: "Invalid pagination cursor." }, { status: 400 }), target };
    }

    const rows = await db.scheduleTemplate.findMany({
      where: query.after ? { id: { gt: query.after } } : undefined,
      orderBy: { id: "asc" },
      take: recordPageSize + 1,
      select: {
        id: true,
        name: true,
        jobCode: true,
        monday: true,
        tuesday: true,
        wednesday: true,
        thursday: true,
        friday: true,
        saturday: true,
        sunday: true,
        hoursPerDay: true,
        startTime: true,
        endTime: true,
        isActive: true,
      },
    });
    const { records: templates, nextCursor } = recordPage(rows);
    return {
      response: Response.json({ templates, nextCursor }),
      target,
      metadata: { resultCount: templates.length },
    };
  });
}
