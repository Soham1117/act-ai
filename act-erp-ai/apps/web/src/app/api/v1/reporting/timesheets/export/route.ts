import { z } from "zod";
import { readExportInput, reportingDateRange, workbookResponse } from "@/server/reporting-workbook";
import { hermesReporting } from "@/server/hermes-reporting";
import { loadIndividualEmployeeHours } from "@/server/individual-hours-export";

const schema = z.strictObject({
  employeeId: z.string().regex(/^[A-Za-z0-9_-]{1,80}$/),
  from: z.string(),
  to: z.string(),
});

export function POST(request: Request) {
  return hermesReporting(request, "timesheets:export", async () => {
    const input = schema.safeParse(await readExportInput(request));
    const dates = input.success ? reportingDateRange(input.data) : null;
    if (!input.success || !dates) {
      return { response: Response.json({ error: "Provide an employee ID and an inclusive date range of up to 31 days." }, { status: 400 }) };
    }

    const target = `Employee:${input.data.employeeId}`;
    const result = await loadIndividualEmployeeHours(input.data, dates.from, dates.to);
    if (!result) return { response: new Response(null, { status: 404 }), target };

    const { workbook, filename, inRange } = result;
    return {
      response: workbookResponse(workbook, filename),
      target,
      metadata: { from: input.data.from, to: input.data.to, entryCount: inRange, bytes: workbook?.length ?? 0 },
    };
  });
}
