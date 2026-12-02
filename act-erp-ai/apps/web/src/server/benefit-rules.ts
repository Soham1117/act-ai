import type { BenefitType, Prisma } from "@prisma/client";

/** A business-rule failure with an admin-facing message. */
export class BenefitRuleError extends Error {}

export const dayKey = (d: Date) => d.toISOString().slice(0, 10);
export const parseDay = (s: string) => new Date(`${s}T00:00:00.000Z`);
export const validDay = (s: string) => /^\d{4}-\d{2}-\d{2}$/.test(s) && !Number.isNaN(parseDay(s).getTime());

const FAR_FUTURE = new Date(8640000000000000);

/**
 * "At most one current row per benefit type" is a temporal invariant no
 * `@@unique` can express — enforced here instead. Violating it double-counts
 * the cost tile and renders two medical cards. Scoped by plan *type*, not
 * plan id, since a renewal creates a new plan row of the same type.
 *
 * Throws a BenefitRuleError with a user-facing message so callers can map via
 * failFromUnknown / Error.message when aborting a transaction.
 */
export async function assertNoOverlap(
  tx: Prisma.TransactionClient,
  table: "benefitEnrollment" | "retirementElection",
  args: {
    employeeId: string;
    planType: BenefitType;
    effectiveDate: Date;
    endDate: Date | null;
    excludeId?: string;
  },
) {
  const candidates = await (tx[table] as typeof tx.benefitEnrollment).findMany({
    where: {
      employeeId: args.employeeId,
      plan: { type: args.planType },
      id: args.excludeId ? { not: args.excludeId } : undefined,
    },
    select: { effectiveDate: true, endDate: true },
  });
  const newEnd = args.endDate ?? FAR_FUTURE;
  const overlaps = candidates.some((c) => {
    const cEnd = c.endDate ?? FAR_FUTURE;
    return args.effectiveDate < cEnd && c.effectiveDate < newEnd;
  });
  if (overlaps) {
    const label = args.planType.replace(/_/g, " ").toLowerCase();
    throw new BenefitRuleError(
      `This employee already has a ${label} row covering an overlapping date range. At most one ` +
        `current row per benefit type is allowed — end the existing one first, or use "Change tier" ` +
        `for a mid-year switch.`,
    );
  }
}

/** In-app benefits notice (the shape the UI's notifyBenefits sends). */
export function benefitNotification(title: string, message: string, localization: { key: string; params: Record<string, string | number> }) {
  return {
    type: "BENEFITS" as const,
    translationKey: localization.key,
    translationParams: localization.params,
    title: title.slice(0, 200),
    message,
    link: "/dashboard/benefits",
  };
}
