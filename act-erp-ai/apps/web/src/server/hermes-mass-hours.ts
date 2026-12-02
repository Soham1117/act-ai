import type { z } from "zod";
import { businessDateOnly } from "@/lib/format";
import { BUSINESS_TZ } from "@/lib/time-rules";
import { TimeConflict, assertPeriodsOpen, hermesApprovedTimeWrite } from "@/server/hermes-time-core";
import { massHoursInput, withApproval } from "@/server/hermes-time-inputs";
import { createMassHoursEntryInTx, planMassHours } from "@/server/mass-hours-core";

/**
 * Commit mass hours for employees as one all-or-nothing transaction. Entries stay pending
 * (approval of the hours is a separate decision) and people with an overlapping entry are skipped,
 * as in the admin tool. The approval target is the first employee ID.
 */
export function commitMassHours(request: Request) {
  return hermesApprovedTimeWrite<z.infer<typeof massHoursInput>>(request, {
    scope: "mass-hours:commit", intent: "commit", resourceType: "MassHours",
    schema: withApproval(massHoursInput), targetId: (i) => i.employeeIds[0]!,
    async execute(tx, { input, approver }) {
      if (new Set(input.employeeIds).size !== input.employeeIds.length) {
        throw new TimeConflict("Each person can appear only once.");
      }
      const plan = (() => {
        try {
          return planMassHours(input);
        } catch (error) {
          throw new TimeConflict(error instanceof Error ? error.message : "Invalid shift.");
        }
      })();
      if (plan.timeErr || !plan.totals) throw new TimeConflict(plan.timeErr ?? "Invalid shift.");
      await assertPeriodsOpen(tx, businessDateOnly(plan.clockIn));
      const jobCode = await tx.jobCode.findFirst({ where: { code: input.jobCode, isActive: true }, select: { code: true } });
      if (!jobCode) throw new TimeConflict("That job code is not active.");

      const people = await tx.employee.findMany({
        where: { id: { in: input.employeeIds } }, select: { id: true, employmentStatus: true },
      });
      if (people.length !== input.employeeIds.length) throw new TimeConflict("A selected person no longer exists.");
      if (people.some((p) => p.employmentStatus !== "ACTIVE")) throw new TimeConflict("A selected person is not active.");

      let created = 0;
      let skipped = 0;
      for (const employeeId of [...input.employeeIds].sort()) {
        await tx.$executeRaw`SELECT pg_advisory_xact_lock(hashtext(${employeeId}))`;
        const result = await createMassHoursEntryInTx(tx, employeeId, { ...input, approve: false }, plan, approver.userId, null);
        if (result.skipped) skipped += 1;
        else created += 1;
      }
      return {
        resource: `MassHours:${input.date}`,
        response: { created, skipped },
        diff: {
          date: input.date, employeeCount: input.employeeIds.length, created, skipped,
          jobCode: input.jobCode, breakMin: input.breakMin, reason: input.reason, tz: BUSINESS_TZ,
        },
      };
    },
  });
}
