"use server";

import { z } from "zod";
import { loadIndividualEmployeeHours } from "@/server/individual-hours-export";
import { requireAdmin } from "@/lib/auth";
import { audit } from "@/lib/audit";
import { fail, failFromUnknown, ok, type ActionResult } from "@/lib/action-result";
import { parseDateOnly } from "@/lib/time-rules";

const schema = z.object({
  employeeId: z.string().min(1),
  from: z.string(),
  to: z.string(),
});

export async function exportIndividualEmployeeHours(
  input: z.input<typeof schema>,
): Promise<ActionResult<{ xlsx: string | null; filename: string }>> {
  const actor = await requireAdmin();
  try {
    const data = schema.parse(input);
    const from = parseDateOnly(data.from);
    const to = parseDateOnly(data.to);
    if (!from || !to || from > to) return fail("Choose a valid date range.");
    const result = await loadIndividualEmployeeHours(data, from, to);
    if (!result) return fail("That employee no longer exists.");
    const { workbook, inRange, filename } = result;

    if (workbook)
      await audit({
        action: "hours.employee_export",
        resource: `Employee:${data.employeeId}`,
        actor,
        diff: {
          from: data.from,
          to: data.to,
          entryCount: inRange,
          bytes: workbook.length,
        },
      });
    return ok({
      xlsx: workbook?.toString("base64") ?? null,
      filename,
    });
  } catch (error) {
    return failFromUnknown(error);
  }
}
