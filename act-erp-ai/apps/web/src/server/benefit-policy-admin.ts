import type { BenefitType, Prisma } from "@prisma/client";
import { eligibilityDate, eligibilityRuleFor } from "@/lib/benefit-eligibility";
import { BenefitRuleError } from "@/server/benefit-rules";

/** The audit row a caller writes inside the same transaction. */
export type BenefitAuditEntry = { action: string; resource: string; diff: Prisma.InputJsonObject };
type Done = { id: string; audit: BenefitAuditEntry };

export async function saveEligibilityPolicy(
  tx: Prisma.TransactionClient,
  data: { benefitType: BenefitType; effectiveFrom: string; effectiveTo?: string; confirmed: boolean; reason: string; expectedUpdatedAt?: string },
  actorId: string | null,
): Promise<Done> {
  const effectiveFrom = eligibilityDate(data.effectiveFrom)!;
  const effectiveTo = data.effectiveTo ? eligibilityDate(data.effectiveTo)! : null;
  if (effectiveTo && effectiveTo <= effectiveFrom) throw new BenefitRuleError("The end date must be after the start date.");
  await tx.$executeRaw`SELECT pg_advisory_xact_lock(hashtext(${`benefit-eligibility:${data.benefitType}`}))`;
  const previous = await tx.benefitEligibilityPolicy.findUnique({
    where: { benefitType_effectiveFrom: { benefitType: data.benefitType, effectiveFrom } },
  });
  if (previous?.confirmed)
    throw new BenefitRuleError("A confirmed policy is preserved. End it and create a new effective-dated version instead.");
  if (previous && previous.updatedAt.toISOString() !== data.expectedUpdatedAt)
    throw new BenefitRuleError("This draft changed. Refresh before saving.");
  const overlap = await tx.benefitEligibilityPolicy.findFirst({
    where: {
      benefitType: data.benefitType,
      ...(previous ? { id: { not: previous.id } } : {}),
      ...(effectiveTo ? { effectiveFrom: { lt: effectiveTo } } : {}),
      OR: [{ effectiveTo: null }, { effectiveTo: { gt: effectiveFrom } }],
    },
  });
  if (overlap)
    throw new BenefitRuleError("This range overlaps another policy. End the previous version before adding its replacement.");
  const values = {
    rule: eligibilityRuleFor(data.benefitType),
    effectiveTo,
    confirmed: data.confirmed,
    confirmedById: data.confirmed ? actorId : null,
    confirmedAt: data.confirmed ? new Date() : null,
  };
  const saved = await tx.benefitEligibilityPolicy.upsert({
    where: { benefitType_effectiveFrom: { benefitType: data.benefitType, effectiveFrom } },
    create: { benefitType: data.benefitType, effectiveFrom, ...values },
    update: values,
  });
  return {
    id: saved.id,
    audit: {
      action: "benefits.eligibility.policy.save",
      resource: `BenefitEligibilityPolicy:${saved.id}`,
      diff: {
        benefitType: data.benefitType,
        rule: values.rule,
        effectiveFrom: data.effectiveFrom,
        effectiveTo: data.effectiveTo ?? null,
        confirmed: data.confirmed,
        reason: data.reason,
      },
    },
  };
}

export async function endEligibilityPolicy(
  tx: Prisma.TransactionClient,
  data: { id: string; effectiveTo: string; expectedUpdatedAt: string; reason: string },
): Promise<Done> {
  const before = await tx.benefitEligibilityPolicy.findUnique({ where: { id: data.id } });
  if (!before) throw new BenefitRuleError("That policy no longer exists.");
  await tx.$executeRaw`SELECT pg_advisory_xact_lock(hashtext(${`benefit-eligibility:${before.benefitType}`}))`;
  const effectiveTo = eligibilityDate(data.effectiveTo)!;
  if (effectiveTo <= before.effectiveFrom) throw new BenefitRuleError("The end date must be after the policy start date.");
  if (before.effectiveTo && effectiveTo > before.effectiveTo)
    throw new BenefitRuleError("An ended policy cannot be extended. Create a new effective-dated version.");
  const saved = await tx.benefitEligibilityPolicy.updateMany({
    where: { id: before.id, updatedAt: new Date(data.expectedUpdatedAt) },
    data: { effectiveTo },
  });
  if (saved.count !== 1) throw new BenefitRuleError("This policy changed. Refresh before ending it.");
  return {
    id: before.id,
    audit: {
      action: "benefits.eligibility.policy.end",
      resource: `BenefitEligibilityPolicy:${before.id}`,
      diff: { previousEnd: before.effectiveTo?.toISOString() ?? null, effectiveTo: data.effectiveTo, reason: data.reason },
    },
  };
}

export async function saveEligibilityAssessment(
  tx: Prisma.TransactionClient,
  data: {
    employeeId: string;
    benefitType: BenefitType;
    classification: string;
    serviceDate?: string;
    notes: string;
    expectedUpdatedAt?: string;
  },
  actorId: string | null,
): Promise<Done> {
  await tx.$executeRaw`SELECT pg_advisory_xact_lock(hashtext(${`benefit-assessment:${data.employeeId}:${data.benefitType}`}))`;
  const employee = await tx.employee.findUnique({ where: { id: data.employeeId }, select: { dateOfHire: true } });
  if (!employee) throw new BenefitRuleError("That employee no longer exists.");
  const serviceDate = data.serviceDate ? eligibilityDate(data.serviceDate) : eligibilityDate(employee.dateOfHire);
  if (data.classification === "ELIGIBLE" && !serviceDate)
    throw new BenefitRuleError("Confirm the hire or credited-service date before marking the employee eligible.");
  const key = { employeeId: data.employeeId, benefitType: data.benefitType };
  const before = await tx.benefitEligibilityAssessment.findUnique({ where: { employeeId_benefitType: key } });
  if (before && before.updatedAt.toISOString() !== data.expectedUpdatedAt)
    throw new BenefitRuleError("This assessment changed. Refresh before saving.");
  const values = {
    classification: data.classification,
    serviceDate,
    notes: data.notes,
    confirmedById: actorId,
    confirmedAt: new Date(),
  };
  const saved = await tx.benefitEligibilityAssessment.upsert({
    where: { employeeId_benefitType: key },
    create: { ...key, ...values },
    update: values,
  });
  return {
    id: saved.id,
    audit: {
      action: "benefits.eligibility.assessment.save",
      resource: `BenefitEligibilityAssessment:${saved.id}`,
      diff: {
        employeeId: data.employeeId,
        benefitType: data.benefitType,
        previousClassification: before?.classification ?? null,
        classification: data.classification,
        previousServiceDate: before?.serviceDate?.toISOString() ?? null,
        serviceDate: serviceDate?.toISOString() ?? null,
      },
    },
  };
}

export async function saveBenefitPlanMetadataRecord(
  tx: Prisma.TransactionClient,
  data: { id: string; planCode?: string; planDesignation?: "BASE" | "BUY_UP"; resourceVersionId?: string; expectedUpdatedAt: string },
): Promise<Done> {
  const before = await tx.benefitPlan.findUnique({ where: { id: data.id } });
  if (!before) throw new BenefitRuleError("That plan no longer exists.");
  if (data.planDesignation && before.type !== "MEDICAL")
    throw new BenefitRuleError("Base and buy-up designations apply to medical plans only.");
  await tx.$executeRaw`SELECT pg_advisory_xact_lock(hashtext(${`benefit-plan-metadata:${before.type}:${before.planYearStart.toISOString()}`}))`;
  if (data.planDesignation === "BASE") {
    const otherBase = await tx.benefitPlan.findFirst({
      where: {
        id: { not: before.id },
        type: "MEDICAL",
        isActive: true,
        planYearStart: before.planYearStart,
        planDesignation: "BASE",
      },
    });
    if (otherBase) throw new BenefitRuleError("An active base medical plan already exists for this plan year.");
  }
  if (data.resourceVersionId) {
    const version = await tx.companyDocumentVersion.findUnique({
      where: { id: data.resourceVersionId },
      include: { document: true },
    });
    if (
      !version ||
      version.status !== "APPROVED" ||
      version.purpose !== "BENEFIT_RESOURCE" ||
      version.document.category !== "BENEFITS" ||
      version.document.isArchived
    )
      throw new BenefitRuleError("Choose an approved benefits resource from the company library.");
  }
  const fields = {
    planCode: data.planCode || null,
    planDesignation: data.planDesignation ?? null,
    resourceVersionId: data.resourceVersionId || null,
  };
  const saved = await tx.benefitPlan.updateMany({
    where: { id: before.id, updatedAt: new Date(data.expectedUpdatedAt) },
    data: fields,
  });
  if (saved.count !== 1) throw new BenefitRuleError("This plan changed. Refresh before saving its information.");
  return {
    id: before.id,
    audit: {
      action: "benefits.plan.metadata",
      resource: `BenefitPlan:${before.id}`,
      diff: {
        before: { planCode: before.planCode, planDesignation: before.planDesignation, resourceVersionId: before.resourceVersionId },
        after: fields,
      },
    },
  };
}
