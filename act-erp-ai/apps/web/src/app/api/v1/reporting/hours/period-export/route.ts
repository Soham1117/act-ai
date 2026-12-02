import { z } from "zod";
import { buildHoursExportCsv } from "@/lib/hours-export";
import { hermesReporting } from "@/server/hermes-reporting";
import { loadHoursExportEntries } from "@/server/hours-export-data";
import { readExportInput, reportingDateRange } from "@/server/reporting-workbook";

const schema = z.strictObject({
  from: z.string(),
  to: z.string(),
  departmentId: z.string().regex(/^[A-Za-z0-9_-]{1,80}$/).optional(),
  approvedOnly: z.boolean().default(true),
});

/** The admin period export as CSV. Pay rates are not included and rate splitting is not offered. */
export function POST(request: Request) {
  return hermesReporting(request, "hours-period-exports:generate", async () => {
    const input = schema.safeParse(await readExportInput(request));
    if (!input.success || !reportingDateRange(input.data)) {
      return { response: Response.json({ error: "Provide an inclusive date range of up to 31 days." }, { status: 400 }) };
    }
    const { from, to, departmentId, approvedOnly } = input.data;
    const entries = await loadHoursExportEntries(from, to, departmentId);
    const csv = buildHoursExportCsv(entries, {
      columns: ["exportCode", "employeeId", "name", "department", "date", "jobCode", "regularHours", "otHours", "totalHours"],
      splitBy: "NONE", includeHeader: true, includeSalaried: true, approvedOnly, sortOrder: "NAME", from, to,
    });
    return {
      response: new Response(csv, {
        headers: {
          "Content-Type": "text/csv; charset=utf-8",
          "Content-Disposition": `attachment; filename="hours-export-${from}_${to}.csv"`,
        },
      }),
      target: `HoursExport:${from}:${to}`,
      metadata: { from, to, entryCount: entries.length, bytes: csv.length, approvedOnly: approvedOnly ? 1 : 0 },
    };
  });
}
