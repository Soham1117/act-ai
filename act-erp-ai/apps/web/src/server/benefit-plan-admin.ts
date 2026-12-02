import { revalidatePath } from "next/cache";
import type { CoverageTier, Prisma } from "@prisma/client";
import { tierLabel } from "@/lib/benefits";
import { BenefitRuleError, dayKey } from "@/server/benefit-rules";

export function deactivateBenefitPlanRecord(
  store: Pick<Prisma.TransactionClient, "benefitPlan">,
  where: Prisma.BenefitPlanWhereUniqueInput,
) {
  return store.benefitPlan.update({ where, data: { isActive: false }, select: { id: true } });
}

export function revalidateBenefits() {
  revalidatePath("/dashboard/benefits");
  revalidatePath("/admin/benefits");
  revalidatePath("/admin/employees", "layout");
}

type TierPrice = { tier: CoverageTier; employeeCost: number; employerCost: number };

/**
 * Make `tiers` the plan's complete tier price list. A tier left out is removed,
 * unless an enrollment still uses it.
 */
export async function replacePlanTiers(tx: Prisma.TransactionClient, planId: string, tiers: TierPrice[]) {
  const keep = new Set(tiers.map((t) => t.tier));
  const existingTiers = await tx.benefitPlanTier.findMany({ where: { planId } });
  const removed = existingTiers.filter((t) => !keep.has(t.tier));
  if (removed.length > 0) {
    const inUse = await tx.benefitEnrollment.groupBy({
      by: ["tier"],
      where: { planId, tier: { in: removed.map((t) => t.tier) } },
      _count: { _all: true },
    });
    if (inUse.length > 0) {
      const names = inUse.map((u) => `${tierLabel(u.tier!)} (${u._count._all})`).join(", ");
      throw new BenefitRuleError(
        `Can't remove a tier that employees are enrolled in: ${names}. End or change those enrollments first.`,
      );
    }
    await tx.benefitPlanTier.deleteMany({ where: { planId, tier: { in: removed.map((t) => t.tier) } } });
  }
  for (const t of tiers) {
    await tx.benefitPlanTier.upsert({
      where: { planId_tier: { planId, tier: t.tier } },
      create: { planId, tier: t.tier, employeeCost: t.employeeCost, employerCost: t.employerCost },
      update: { employeeCost: t.employeeCost, employerCost: t.employerCost },
    });
  }
}

/**
 * Annual renewal, shared by the admin UI and Hermes: clone the plan (+ tiers) into a new plan-year row, end every
 * open enrollment/election on the old plan at the new start date and mirror it onto the new plan, then deactivate
 * the old plan. Tier prices default to the old plan's; `tiers` overrides them (ignored for 401(k)). The new plan
 * records `rolledFromId` (unique), so a plan can only be rolled once.
 */
export async function rollForwardPlanRecord(
  tx: Prisma.TransactionClient,
  input: { oldPlanId: string; newStart: Date; newEnd: Date; tiers?: TierPrice[]; actorId: string | null },
) {
  const { newStart, newEnd, actorId } = input;
  if (newEnd <= newStart) throw new BenefitRuleError("The new plan year must end after it starts.");
  const oldPlan = await tx.benefitPlan.findUnique({ where: { id: input.oldPlanId }, include: { tiers: true } });
  if (!oldPlan) throw new BenefitRuleError("That benefit plan no longer exists. Refresh the page and try again.");
  const already = await tx.benefitPlan.findUnique({
    where: { rolledFromId: oldPlan.id },
    select: { planYearStart: true, planYearEnd: true },
  });
  if (already) {
    throw new BenefitRuleError(
      `This plan was already rolled forward (new plan year ${dayKey(already.planYearStart)} to ${dayKey(already.planYearEnd)}). Refresh the page.`,
    );
  }
  if (newStart < oldPlan.planYearEnd) {
    throw new BenefitRuleError(`The new plan year can't start before the current one ends (${dayKey(oldPlan.planYearEnd)}).`);
  }

  const isRetirement = oldPlan.type === "RETIREMENT_401K";
  const prices = new Map(
    oldPlan.tiers.map((t) => [t.tier, { employeeCost: Number(t.employeeCost), employerCost: Number(t.employerCost) }]),
  );
  if (!isRetirement) {
    for (const t of input.tiers ?? []) prices.set(t.tier, { employeeCost: t.employeeCost, employerCost: t.employerCost });
  }

  const openEnrollments = isRetirement ? [] : await tx.benefitEnrollment.findMany({ where: { planId: oldPlan.id, endDate: null } });
  const openElections = isRetirement ? await tx.retirementElection.findMany({ where: { planId: oldPlan.id, endDate: null } }) : [];
  for (const row of [...openEnrollments, ...openElections]) {
    if (row.effectiveDate >= newStart) {
      throw new BenefitRuleError(
        "An open enrollment starts on or after the new plan year start. Pick a later start date, or end that enrollment first.",
      );
    }
  }
  for (const en of openEnrollments) {
    if (en.tier && !prices.has(en.tier)) {
      throw new BenefitRuleError(`Employees are enrolled in the ${tierLabel(en.tier)} tier but it has no price. Enter a price for it.`);
    }
  }

  const newPlan = await tx.benefitPlan.create({
    data: {
      type: oldPlan.type,
      name: oldPlan.name,
      carrierName: oldPlan.carrierName,
      groupNumber: oldPlan.groupNumber,
      carrierPhone: oldPlan.carrierPhone,
      carrierPortalUrl: oldPlan.carrierPortalUrl,
      planYearStart: newStart,
      planYearEnd: newEnd,
      costPeriod: oldPlan.costPeriod,
      matchDescription: oldPlan.matchDescription,
      vestingDescription: oldPlan.vestingDescription,
      rolledFromId: oldPlan.id,
      createdById: actorId,
    },
  });
  if (prices.size > 0) {
    await tx.benefitPlanTier.createMany({
      data: [...prices.entries()].map(([tier, p]) => ({ planId: newPlan.id, tier, employeeCost: p.employeeCost, employerCost: p.employerCost })),
    });
  }
  for (const e of openElections) {
    await tx.retirementElection.update({ where: { id: e.id }, data: { endDate: newStart } });
    await tx.retirementElection.create({
      data: {
        employeeId: e.employeeId, planId: newPlan.id, status: e.status, preTaxPercent: e.preTaxPercent,
        rothPercent: e.rothPercent, flatAmountPerPay: e.flatAmountPerPay, effectiveDate: newStart,
        confirmedAsOf: new Date(), createdById: actorId,
      },
    });
  }
  for (const en of openEnrollments) {
    await tx.benefitEnrollment.update({ where: { id: en.id }, data: { endDate: newStart } });
    await tx.benefitEnrollment.create({
      data: {
        employeeId: en.employeeId, planId: newPlan.id, tier: en.tier, status: en.status, effectiveDate: newStart,
        memberId: en.memberId, confirmedAsOf: new Date(), createdById: actorId,
      },
    });
  }
  await tx.benefitPlan.update({ where: { id: oldPlan.id }, data: { isActive: false } });

  return {
    planId: newPlan.id,
    planName: oldPlan.name,
    employeeIds: [...openEnrollments, ...openElections].map((r) => r.employeeId),
  };
}
