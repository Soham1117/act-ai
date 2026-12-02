import { z } from "zod";
import { tierLabel, utcToday } from "@/lib/benefits";
import { employeePrivateSelect } from "@/server/employee-private-data";
import { confirmationAgeCost } from "@/server/benefit-confirmation";
import { assertNoOverlap, BenefitRuleError, dayKey, parseDay } from "@/server/benefit-rules";
import {
  assertApprovedRevision, hermesDay, hermesId, revisionOf, type ApprovedBenefitOperation,
} from "@/server/hermes-benefits-approved";
import type { HermesApprovalDefinition } from "@/server/hermes-approval-types";

const tier = z.enum(["EMPLOYEE_ONLY", "EMPLOYEE_SPOUSE", "EMPLOYEE_CHILDREN", "EMPLOYEE_PLUS_ONE", "FAMILY", "OTHER"]);
const status = z.enum(["PENDING", "ENROLLED", "WAIVED"]);
const percent = z.number().min(0).max(100).multipleOf(0.01);
const gone = (what: string) => new BenefitRuleError(`That ${what} no longer exists. Refresh the page and try again.`);

type Def<I> = HermesApprovalDefinition<I>;

// ── Medical / dental / vision enrollments ───────────────────────────────

const enrollmentInput = z.strictObject({
  planId: hermesId, tier: tier.nullable(), status, effectiveDate: hermesDay, notes: z.string().trim().max(200).optional(),
}).refine((d) => (d.status === "WAIVED" ? d.tier === null : d.tier !== null), "Select a tier unless the employee waived this benefit");
type EnrollmentInput = z.infer<typeof enrollmentInput>;

export const createEnrollmentDefinition: Def<EnrollmentInput> = {
  operation: "benefit-enrollments:create",
  resourceType: "BenefitEnrollment",
  intent: "create",
  label: "Create a benefit enrollment or waiver",
  input: enrollmentInput,
  reason: "audit",
  async currentRevision(tx, employeeId, input) {
    const [employee, plan] = await Promise.all([
      tx.employee.findUnique({ where: { id: employeeId }, select: { id: true } }),
      tx.benefitPlan.findUnique({ where: { id: input.planId }, select: { isActive: true, type: true } }),
    ]);
    return employee && plan?.isActive && plan.type !== "RETIREMENT_401K" ? { revision: null } : null;
  },
  async describe(tx, employeeId, input) {
    const [employee, plan] = await Promise.all([
      tx.employee.findUnique({ where: { id: employeeId }, select: { name: true } }),
      tx.benefitPlan.findUnique({ where: { id: input.planId }, select: { name: true } }),
    ]);
    return `${input.status} ${employee?.name ?? employeeId} in ${plan?.name ?? input.planId}${input.tier ? ` (${tierLabel(input.tier)})` : ""} from ${input.effectiveDate}`;
  },
};

export const createEnrollment: ApprovedBenefitOperation<EnrollmentInput> = {
  definition: createEnrollmentDefinition,
  async apply(tx, employeeId, data) {
    const [employee, plan] = await Promise.all([
      tx.employee.findUnique({ where: { id: employeeId }, select: { id: true } }),
      tx.benefitPlan.findUnique({
        where: { id: data.planId },
        select: { type: true, name: true, isActive: true, tiers: { select: { tier: true } } },
      }),
    ]);
    if (!employee) throw gone("employee");
    if (!plan?.isActive) throw gone("benefit plan");
    if (plan.type === "RETIREMENT_401K") throw new BenefitRuleError("Use the 401(k) election operation for retirement plans.");
    if (data.tier && plan.tiers.length > 0 && !plan.tiers.some((t) => t.tier === data.tier)) {
      throw new BenefitRuleError(`${plan.name} has no price for the ${tierLabel(data.tier)} tier. Add it to the plan first.`);
    }
    const effectiveDate = parseDay(data.effectiveDate);
    await assertNoOverlap(tx, "benefitEnrollment", { employeeId, planType: plan.type, effectiveDate, endDate: null });
    const row = await tx.benefitEnrollment.create({
      data: {
        employeeId, planId: data.planId, tier: data.tier, status: data.status, effectiveDate,
        notes: data.notes || null, confirmedAsOf: new Date(),
      },
    });
    return {
      resource: `BenefitEnrollment:${row.id}`,
      body: { id: row.id, status: row.status },
      diff: { employeeId, planId: data.planId, status: data.status, tier: data.tier, effectiveDate: data.effectiveDate },
      notify: {
        employeeIds: [employeeId],
        title: "Benefits updated",
        message: data.status === "WAIVED"
          ? `Your waiver of ${plan.name} was recorded.`
          : `Your ${plan.name} enrollment was entered (${data.status === "PENDING" ? "pending confirmation" : "enrolled"}).`,
        key: data.status === "WAIVED" ? "notificationTemplates.benefitsWaived" : "notificationTemplates.benefitsEnrollment",
        params: { plan: plan.name, change: "entered", status: data.status },
      },
    };
  },
};

const emptyInput = z.strictObject({});
type Empty = z.infer<typeof emptyInput>;

export const confirmEnrollmentDefinition: Def<Empty> = {
  operation: "benefit-enrollments:confirm",
  resourceType: "BenefitEnrollment",
  intent: "confirm",
  label: "Confirm a pending benefit enrollment",
  input: emptyInput,
  reason: "audit",
  async currentRevision(tx, id) {
    const row = await tx.benefitEnrollment.findUnique({ where: { id }, select: { status: true, endDate: true, updatedAt: true } });
    return revisionOf(row?.status === "PENDING" && !(row.endDate && row.endDate <= utcToday()) ? row : null);
  },
};

export const confirmEnrollment: ApprovedBenefitOperation<Empty> = {
  definition: confirmEnrollmentDefinition,
  async apply(tx, id, _input, approval) {
    const row = await tx.benefitEnrollment.findUnique({
      where: { id },
      include: {
        plan: { select: { name: true, type: true, costPeriod: true, ageRates: { select: { ageFrom: true, ageTo: true, monthlyEmployeeCost: true, perPay26EmployeeCost: true } } } },
        employee: { select: employeePrivateSelect },
      },
    });
    if (!row) throw gone("enrollment");
    assertApprovedRevision(row.updatedAt, approval);
    if (row.status !== "PENDING") throw new BenefitRuleError("Only a pending enrollment can be confirmed. Refresh the page.");
    if (row.endDate && row.endDate <= utcToday()) throw new BenefitRuleError("That enrollment has already ended; there is nothing to confirm.");
    const lock = await confirmationAgeCost(row);
    if ("error" in lock) throw new BenefitRuleError(lock.error);
    await tx.benefitEnrollment.update({
      where: { id },
      data: { status: "ENROLLED", confirmedAsOf: new Date(), ...(lock.cost != null ? { employeeCostOverride: lock.cost } : {}) },
    });
    return {
      resource: `BenefitEnrollment:${id}`,
      body: { id, status: "ENROLLED" },
      diff: { employeeId: row.employeeId, from: "PENDING", to: "ENROLLED" },
      notify: {
        employeeIds: [row.employeeId], title: "Enrollment confirmed",
        message: `Your ${row.plan.name} enrollment is confirmed, effective ${dayKey(row.effectiveDate)}.`,
        key: "notificationTemplates.benefitsConfirmed", params: { plan: row.plan.name, effectiveDate: dayKey(row.effectiveDate) },
      },
    };
  },
};

const changeTierInput = z.strictObject({ newTier: tier, effectiveDate: hermesDay });
type ChangeTierInput = z.infer<typeof changeTierInput>;

export const changeTierDefinition: Def<ChangeTierInput> = {
  operation: "benefit-enrollments:change-tier",
  resourceType: "BenefitEnrollment",
  intent: "change-tier",
  label: "Change a benefit enrollment's coverage tier",
  input: changeTierInput,
  reason: "audit",
  async currentRevision(tx, id) {
    const row = await tx.benefitEnrollment.findUnique({ where: { id }, select: { status: true, endDate: true, updatedAt: true } });
    return revisionOf(row && !row.endDate && row.status !== "WAIVED" ? row : null);
  },
  async describe(tx, id, input) {
    const row = await tx.benefitEnrollment.findUnique({ where: { id }, select: { employee: { select: { name: true } }, plan: { select: { name: true } } } });
    return `Change ${row?.employee.name ?? "employee"}'s ${row?.plan.name ?? "plan"} to ${tierLabel(input.newTier)} from ${input.effectiveDate}`;
  },
};

export const changeEnrollmentTier: ApprovedBenefitOperation<ChangeTierInput> = {
  definition: changeTierDefinition,
  async apply(tx, id, data, approval) {
    const newEffectiveDate = parseDay(data.effectiveDate);
    const old = await tx.benefitEnrollment.findUnique({
      where: { id },
      include: { plan: { select: { type: true, name: true, tiers: { select: { tier: true } } } } },
    });
    if (!old) throw gone("enrollment");
    assertApprovedRevision(old.updatedAt, approval);
    if (old.endDate) throw new BenefitRuleError("That enrollment has already ended, so its tier can't be changed. Enroll the employee again instead.");
    if (old.status === "WAIVED") throw new BenefitRuleError("A waived benefit has no tier to change. Create a new enrollment instead.");
    if (newEffectiveDate <= old.effectiveDate) {
      throw new BenefitRuleError("The new tier's effective date must be after the current enrollment's effective date. Pick a later date and try again.");
    }
    if (old.plan.tiers.length > 0 && !old.plan.tiers.some((t) => t.tier === data.newTier)) {
      throw new BenefitRuleError(`${old.plan.name} has no price for the ${tierLabel(data.newTier)} tier. Add it to the plan first.`);
    }
    await tx.benefitEnrollment.update({ where: { id }, data: { endDate: newEffectiveDate } });
    await assertNoOverlap(tx, "benefitEnrollment", {
      employeeId: old.employeeId, planType: old.plan.type, effectiveDate: newEffectiveDate, endDate: null, excludeId: old.id,
    });
    const created = await tx.benefitEnrollment.create({
      data: {
        employeeId: old.employeeId, planId: old.planId, tier: data.newTier, status: "ENROLLED",
        effectiveDate: newEffectiveDate, memberId: old.memberId, confirmedAsOf: new Date(),
      },
    });
    return {
      resource: `BenefitEnrollment:${created.id}`,
      body: { id: created.id, previousEnrollmentId: id },
      diff: { employeeId: old.employeeId, previousEnrollmentId: id, newTier: data.newTier, effectiveDate: data.effectiveDate },
      notify: {
        employeeIds: [old.employeeId], title: "Benefits tier changed",
        message: `Your ${old.plan.name} coverage changes to ${tierLabel(data.newTier)} effective ${data.effectiveDate}.`,
        key: "notificationTemplates.benefitsTier", params: { plan: old.plan.name, tier: data.newTier, effectiveDate: data.effectiveDate },
      },
    };
  },
};

const endInput = z.strictObject({ endDate: hermesDay });
type EndInput = z.infer<typeof endInput>;

export const endEnrollmentDefinition: Def<EndInput> = {
  operation: "benefit-enrollments:end",
  resourceType: "BenefitEnrollment",
  intent: "end",
  label: "End (terminate) a benefit enrollment",
  input: endInput,
  reason: "audit",
  async currentRevision(tx, id) {
    const row = await tx.benefitEnrollment.findUnique({ where: { id }, select: { endDate: true, updatedAt: true } });
    return revisionOf(row && !row.endDate ? row : null);
  },
  async describe(tx, id, input) {
    const row = await tx.benefitEnrollment.findUnique({ where: { id }, select: { employee: { select: { name: true } }, plan: { select: { name: true } } } });
    return `End ${row?.employee.name ?? "employee"}'s ${row?.plan.name ?? "plan"} coverage on ${input.endDate}`;
  },
};

export const endEnrollment: ApprovedBenefitOperation<EndInput> = {
  definition: endEnrollmentDefinition,
  async apply(tx, id, data, approval) {
    const endDate = parseDay(data.endDate);
    const existing = await tx.benefitEnrollment.findUnique({ where: { id }, include: { plan: { select: { name: true } } } });
    if (!existing) throw gone("enrollment");
    assertApprovedRevision(existing.updatedAt, approval);
    if (existing.endDate) throw new BenefitRuleError(`That enrollment already ended on ${dayKey(existing.endDate)}. Refresh the page.`);
    if (endDate < existing.effectiveDate) {
      throw new BenefitRuleError(`The end date can't be before the effective date (${dayKey(existing.effectiveDate)}).`);
    }
    await tx.benefitEnrollment.update({ where: { id }, data: { endDate, confirmedAsOf: new Date() } });
    return {
      resource: `BenefitEnrollment:${id}`,
      body: { id, endDate: data.endDate },
      diff: { employeeId: existing.employeeId, endDate: data.endDate },
      notify: {
        employeeIds: [existing.employeeId], title: "Benefits coverage ending",
        message: `Your ${existing.plan.name} coverage ends ${data.endDate}.`,
        key: "notificationTemplates.benefitsEnding", params: { plan: existing.plan.name, endDate: data.endDate },
      },
    };
  },
};

// ── 401(k) elections ────────────────────────────────────────────────────

const electionInput = z.strictObject({
  planId: hermesId, status, effectiveDate: hermesDay,
  preTaxPercent: percent.nullable().optional(), rothPercent: percent.nullable().optional(),
  flatAmountPerPay: z.number().min(0).max(100000).multipleOf(0.01).nullable().optional(),
})
  .refine((d) => !((d.preTaxPercent != null || d.rothPercent != null) && d.flatAmountPerPay != null),
    "Enter either a percentage deferral or a flat amount per paycheck, not both")
  .refine((d) => (d.preTaxPercent ?? 0) + (d.rothPercent ?? 0) <= 100, "Pre-tax and Roth deferral percentages can't add up to more than 100%");
type ElectionInput = z.infer<typeof electionInput>;

export const createElectionDefinition: Def<ElectionInput> = {
  operation: "retirement-elections:create",
  resourceType: "RetirementElection",
  intent: "create",
  label: "Create a 401(k) election",
  input: electionInput,
  reason: "audit",
  async currentRevision(tx, employeeId, input) {
    const [employee, plan] = await Promise.all([
      tx.employee.findUnique({ where: { id: employeeId }, select: { id: true } }),
      tx.benefitPlan.findUnique({ where: { id: input.planId }, select: { isActive: true, type: true } }),
    ]);
    return employee && plan?.isActive && plan.type === "RETIREMENT_401K" ? { revision: null } : null;
  },
  async describe(tx, employeeId, input) {
    const employee = await tx.employee.findUnique({ where: { id: employeeId }, select: { name: true } });
    return `${input.status} 401(k) election for ${employee?.name ?? employeeId} from ${input.effectiveDate}`;
  },
};

export const createElection: ApprovedBenefitOperation<ElectionInput> = {
  definition: createElectionDefinition,
  async apply(tx, employeeId, data) {
    const [employee, plan] = await Promise.all([
      tx.employee.findUnique({ where: { id: employeeId }, select: { id: true } }),
      tx.benefitPlan.findUnique({ where: { id: data.planId }, select: { type: true, name: true, isActive: true } }),
    ]);
    if (!employee) throw gone("employee");
    if (!plan?.isActive || plan.type !== "RETIREMENT_401K") throw new BenefitRuleError("Pick a 401(k) plan for a retirement election.");
    const effectiveDate = parseDay(data.effectiveDate);
    await assertNoOverlap(tx, "retirementElection", { employeeId, planType: "RETIREMENT_401K", effectiveDate, endDate: null });
    const row = await tx.retirementElection.create({
      data: {
        employeeId, planId: data.planId, status: data.status, effectiveDate, confirmedAsOf: new Date(),
        preTaxPercent: data.preTaxPercent ?? null, rothPercent: data.rothPercent ?? null, flatAmountPerPay: data.flatAmountPerPay ?? null,
      },
    });
    return {
      resource: `RetirementElection:${row.id}`,
      body: { id: row.id, status: row.status },
      diff: { employeeId, planId: data.planId, status: data.status, effectiveDate: data.effectiveDate },
      notify: {
        employeeIds: [employeeId], title: "Benefits updated",
        message: `Your ${plan.name} 401(k) election was entered.`,
        key: "notificationTemplates.retirementChanged", params: { plan: plan.name, change: "entered" },
      },
    };
  },
};

export const confirmElectionDefinition: Def<Empty> = {
  operation: "retirement-elections:confirm",
  resourceType: "RetirementElection",
  intent: "confirm",
  label: "Confirm a pending 401(k) election",
  input: emptyInput,
  reason: "audit",
  async currentRevision(tx, id) {
    const row = await tx.retirementElection.findUnique({ where: { id }, select: { status: true, endDate: true, updatedAt: true } });
    return revisionOf(row?.status === "PENDING" && !(row.endDate && row.endDate <= utcToday()) ? row : null);
  },
};

export const confirmElection: ApprovedBenefitOperation<Empty> = {
  definition: confirmElectionDefinition,
  async apply(tx, id, _input, approval) {
    const row = await tx.retirementElection.findUnique({ where: { id }, include: { plan: { select: { name: true } } } });
    if (!row) throw gone("election");
    assertApprovedRevision(row.updatedAt, approval);
    if (row.status !== "PENDING") throw new BenefitRuleError("Only a pending election can be confirmed. Refresh the page.");
    if (row.endDate && row.endDate <= utcToday()) throw new BenefitRuleError("That election has already ended; there is nothing to confirm.");
    await tx.retirementElection.update({ where: { id }, data: { status: "ENROLLED", confirmedAsOf: new Date() } });
    return {
      resource: `RetirementElection:${id}`,
      body: { id, status: "ENROLLED" },
      diff: { employeeId: row.employeeId, from: "PENDING", to: "ENROLLED" },
      notify: {
        employeeIds: [row.employeeId], title: "401(k) election confirmed",
        message: `Your ${row.plan.name} 401(k) election is confirmed.`,
        key: "notificationTemplates.retirementConfirmed", params: { plan: row.plan.name, effectiveDate: dayKey(row.effectiveDate) },
      },
    };
  },
};

export const endElectionDefinition: Def<EndInput> = {
  operation: "retirement-elections:end",
  resourceType: "RetirementElection",
  intent: "end",
  label: "End a 401(k) election",
  input: endInput,
  reason: "audit",
  async currentRevision(tx, id) {
    const row = await tx.retirementElection.findUnique({ where: { id }, select: { endDate: true, updatedAt: true } });
    return revisionOf(row && !row.endDate ? row : null);
  },
  async describe(tx, id, input) {
    const row = await tx.retirementElection.findUnique({ where: { id }, select: { employee: { select: { name: true } } } });
    return `End ${row?.employee.name ?? "employee"}'s 401(k) deferral on ${input.endDate}`;
  },
};

export const endElection: ApprovedBenefitOperation<EndInput> = {
  definition: endElectionDefinition,
  async apply(tx, id, data, approval) {
    const endDate = parseDay(data.endDate);
    const existing = await tx.retirementElection.findUnique({ where: { id }, include: { plan: { select: { name: true } } } });
    if (!existing) throw gone("election");
    assertApprovedRevision(existing.updatedAt, approval);
    if (existing.endDate) throw new BenefitRuleError(`That election already ended on ${dayKey(existing.endDate)}. Refresh the page.`);
    if (endDate < existing.effectiveDate) {
      throw new BenefitRuleError(`The end date can't be before the effective date (${dayKey(existing.effectiveDate)}).`);
    }
    await tx.retirementElection.update({ where: { id }, data: { endDate, confirmedAsOf: new Date() } });
    return {
      resource: `RetirementElection:${id}`,
      body: { id, endDate: data.endDate },
      diff: { employeeId: existing.employeeId, endDate: data.endDate },
      notify: {
        employeeIds: [existing.employeeId], title: "401(k) election ended",
        message: `Your ${existing.plan.name} 401(k) deferral stops ${data.endDate}.`,
        key: "notificationTemplates.retirementEnding", params: { plan: existing.plan.name, endDate: data.endDate },
      },
    };
  },
};
