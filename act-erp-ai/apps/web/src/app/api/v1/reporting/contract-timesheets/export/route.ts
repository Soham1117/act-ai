import { z } from "zod";
import { db } from "@/lib/db";
import { exportFilenameName } from "@/lib/export-filename";
import { hermesReporting } from "@/server/hermes-reporting";
import { contractHoursWorkbook } from "@/server/queries/contract-workers";
import { readExportInput, reportingDateRange, workbookResponse } from "@/server/reporting-workbook";

const schema = z.strictObject({
  workerId: z.string().regex(/^[A-Za-z0-9_-]{1,80}$/),
  from: z.string(),
  to: z.string(),
});

export function POST(request: Request) {
  return hermesReporting(request, "contract-timesheets:export", async () => {
    const input = schema.safeParse(await readExportInput(request));
    const dates = input.success ? reportingDateRange(input.data) : null;
    if (!input.success || !dates) {
      return { response: Response.json({ error: "Provide a worker ID and an inclusive date range of up to 31 days." }, { status: 400 }) };
    }

    const { workerId, from, to } = input.data;
    const target = `ContractWorker:${workerId}`;
    const worker = await db.contractWorker.findUnique({
      where: { id: workerId },
      select: { name: true, workerId: true },
    });
    if (!worker) return { response: new Response(null, { status: 404 }), target };

    const workbook = await contractHoursWorkbook({ ...dates, workerId });
    const filename = `contract-hours-${exportFilenameName(worker.name, worker.workerId)}-${from}-to-${to}.xlsx`;
    return {
      response: workbookResponse(workbook, filename),
      target,
      metadata: { from, to, bytes: workbook?.length ?? 0 },
    };
  });
}
