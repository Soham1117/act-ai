import { resolveMedicalEmployeeCost, type AgeRateBand } from "@/lib/benefit-age-rates";
import { readEmployeePrivateDetails } from "@/server/employee-private-data";

type ConfirmRow = {
  effectiveDate: Date;
  employeeCostOverride: unknown;
  tier: string | null;
  plan: {
    type: string;
    costPeriod: string;
    ageRates: { ageFrom: number; ageTo: number; monthlyEmployeeCost: unknown; perPay26EmployeeCost: unknown }[];
  };
  employee: Parameters<typeof readEmployeePrivateDetails>[0];
};

/**
 * Age-banded medical plans lock the employee's cost when an enrollment is
 * confirmed. Returns the cost to lock (or null when none applies), or an
 * error message when the employee's age can't be resolved.
 */
export async function confirmationAgeCost(row: ConfirmRow): Promise<{ cost: number | null } | { error: string }> {
  if (!(row.plan.type === "MEDICAL" && row.plan.ageRates.length > 0 && row.employeeCostOverride == null && row.tier)) {
    return { cost: null };
  }
  const bands: AgeRateBand[] = row.plan.ageRates.map((r) => ({
    ageFrom: r.ageFrom,
    ageTo: r.ageTo,
    monthlyEmployeeCost: Number(r.monthlyEmployeeCost),
    perPay26EmployeeCost: Number(r.perPay26EmployeeCost),
  }));
  const privateDob = (await readEmployeePrivateDetails(row.employee)).dateOfBirth;
  const band = resolveMedicalEmployeeCost(bands, privateDob, row.effectiveDate);
  if (!band) {
    return {
      error: "This medical plan uses age-banded rates. Add the employee's date of birth, or enter an employee cost override before confirming.",
    };
  }
  return { cost: row.plan.costPeriod === "PER_PAYCHECK" ? band.perPay26EmployeeCost : band.monthlyEmployeeCost };
}
