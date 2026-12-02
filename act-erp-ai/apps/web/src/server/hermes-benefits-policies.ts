import { z } from "zod";
import { ELIGIBILITY_TYPES, eligibilityDate } from "@/lib/benefit-eligibility";
import type { HermesApprovalDefinition } from "@/server/hermes-approval-types";
import {
  endEligibilityPolicy, saveEligibilityAssessment, saveEligibilityPolicy,
} from "@/server/benefit-policy-admin";
import { BenefitRuleError } from "@/server/benefit-rules";
import { type ApprovedBenefitOperation, hermesDay, revisionOf } from "@/server/hermes-benefits-approved";

const benefitType = z.enum(ELIGIBILITY_TYPES);
const reason = z.string().trim().min(3).max(300);
const validDay = hermesDay.refine((day) => eligibilityDate(day) !== null);

/** The approval target for a policy draft: `<TYPE>-<effectiveFrom>`. */
export const policyTargetId = (type: string, effectiveFrom: string) => `${type}-${effectiveFrom}`;

const saveInput = z.strictObject({
  benefitType, effectiveFrom: validDay, effectiveTo: validDay.optional(), confirmed: z.boolean(), reason,
});
type SaveInput = z.infer<typeof saveInput>;

export const savePolicyDefinition: HermesApprovalDefinition<SaveInput> = {
  operation: "benefit-policies:save",
  resourceType: "BenefitEligibilityPolicy",
  intent: "save",
  label: "Save a benefit eligibility policy version",
  input: saveInput,
  reason: "audit",
  async currentRevision(tx, targetId, input) {
    if (targetId !== policyTargetId(input.benefitType, input.effectiveFrom)) return null;
    const previous = await tx.benefitEligibilityPolicy.findUnique({
      where: { benefitType_effectiveFrom: { benefitType: input.benefitType, effectiveFrom: eligibilityDate(input.effectiveFrom)! } },
      select: { confirmed: true, updatedAt: true },
    });
    if (!previous) return { revision: null };
    return previous.confirmed ? null : revisionOf(previous);
  },
  async describe(_tx, _targetId, input) {
    return `${input.confirmed ? "Confirm" : "Draft"} ${input.benefitType} eligibility policy from ${input.effectiveFrom}${input.effectiveTo ? ` to ${input.effectiveTo}` : ""}`;
  },
};

export const savePolicy: ApprovedBenefitOperation<SaveInput> = {
  definition: savePolicyDefinition,
  async apply(tx, targetId, input, approval) {
    if (targetId !== policyTargetId(input.benefitType, input.effectiveFrom)) {
      throw new BenefitRuleError("The target does not match the policy type and start date.");
    }
    const saved = await saveEligibilityPolicy(tx, {
      ...input, expectedUpdatedAt: approval.expectedUpdatedAt?.toISOString(),
    }, null);
    const { reason: _reason, ...diff } = saved.audit.diff as Record<string, unknown>;
    return { resource: saved.audit.resource, body: { id: saved.id }, diff: { policyAction: saved.audit.action, ...diff } };
  },
};

const endInput = z.strictObject({ effectiveTo: validDay, reason });
type EndInput = z.infer<typeof endInput>;

export const endPolicyDefinition: HermesApprovalDefinition<EndInput> = {
  operation: "benefit-policies:end",
  resourceType: "BenefitEligibilityPolicy",
  intent: "end",
  label: "End a benefit eligibility policy version",
  input: endInput,
  reason: "audit",
  async currentRevision(tx, id) {
    return revisionOf(await tx.benefitEligibilityPolicy.findUnique({ where: { id }, select: { updatedAt: true } }));
  },
  async describe(tx, id, input) {
    const policy = await tx.benefitEligibilityPolicy.findUnique({ where: { id }, select: { benefitType: true } });
    return `End ${policy?.benefitType ?? ""} eligibility policy on ${input.effectiveTo}`;
  },
};

export const endPolicy: ApprovedBenefitOperation<EndInput> = {
  definition: endPolicyDefinition,
  async apply(tx, id, input, approval) {
    const expectedUpdatedAt = approval.expectedUpdatedAt?.toISOString() ?? "";
    const saved = await endEligibilityPolicy(tx, { id, ...input, expectedUpdatedAt });
    const { reason: _reason, ...diff } = saved.audit.diff as Record<string, unknown>;
    return { resource: saved.audit.resource, body: { id: saved.id, effectiveTo: input.effectiveTo }, diff };
  },
};

const overrideInput = z.strictObject({
  benefitType, classification: z.enum(["ELIGIBLE", "INELIGIBLE", "REVIEW_REQUIRED"]), serviceDate: validDay.optional(), reason,
});
type OverrideInput = z.infer<typeof overrideInput>;

export const overrideEligibilityDefinition: HermesApprovalDefinition<OverrideInput> = {
  operation: "benefit-eligibility:override",
  resourceType: "BenefitEligibilityAssessment",
  intent: "override",
  label: "Override an employee's benefit eligibility",
  input: overrideInput,
  reason: "audit",
  async currentRevision(tx, employeeId, input) {
    const employee = await tx.employee.findUnique({ where: { id: employeeId }, select: { id: true } });
    if (!employee) return null;
    const before = await tx.benefitEligibilityAssessment.findUnique({
      where: { employeeId_benefitType: { employeeId, benefitType: input.benefitType } },
      select: { updatedAt: true },
    });
    return before ? { revision: before.updatedAt } : { revision: null };
  },
  async describe(tx, employeeId, input) {
    const employee = await tx.employee.findUnique({ where: { id: employeeId }, select: { name: true } });
    return `Mark ${employee?.name ?? employeeId} ${input.classification} for ${input.benefitType}`;
  },
};

export const overrideEligibility: ApprovedBenefitOperation<OverrideInput> = {
  definition: overrideEligibilityDefinition,
  async apply(tx, employeeId, input, approval) {
    const saved = await saveEligibilityAssessment(tx, {
      employeeId, benefitType: input.benefitType, classification: input.classification,
      serviceDate: input.serviceDate, notes: input.reason, expectedUpdatedAt: approval.expectedUpdatedAt?.toISOString(),
    }, null);
    return { resource: saved.audit.resource, body: { id: saved.id }, diff: saved.audit.diff as Record<string, unknown> };
  },
};
