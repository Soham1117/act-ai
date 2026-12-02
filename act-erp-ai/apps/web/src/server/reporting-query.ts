import { z } from "zod";
import { reportingDateRange } from "@/server/reporting-workbook";

const employeeDateQuery = z.object({
  employeeId: z.string().regex(/^[A-Za-z0-9_-]{1,80}$/),
  from: z.string(),
  to: z.string(),
});

export function readEmployeeDateQuery(request: Request) {
  const params = new URL(request.url).searchParams;
  const input = employeeDateQuery.safeParse({
    employeeId: params.get("employeeId"),
    from: params.get("from"),
    to: params.get("to"),
  });
  if (!input.success) return null;
  const dates = reportingDateRange(input.data);
  return dates ? { ...input.data, dates } : null;
}
