import type { HermesApprovalDefinition } from "@/server/hermes-approval-types";
import {
  changeTierDefinition, confirmElectionDefinition, confirmEnrollmentDefinition, createElectionDefinition,
  createEnrollmentDefinition, endElectionDefinition, endEnrollmentDefinition,
} from "@/server/hermes-benefits-enrollments";
import { pricingDefinition, reactivateDefinition, rollForwardDefinition } from "@/server/hermes-benefits-plans";
import { endPolicyDefinition, overrideEligibilityDefinition, savePolicyDefinition } from "@/server/hermes-benefits-policies";

// Approval-gated Hermes operations owned by the benefits domain.
// eslint-disable-next-line @typescript-eslint/no-explicit-any
export const benefitsApprovals: HermesApprovalDefinition<any>[] = [
  pricingDefinition, reactivateDefinition, rollForwardDefinition,
  createEnrollmentDefinition, confirmEnrollmentDefinition, changeTierDefinition, endEnrollmentDefinition,
  createElectionDefinition, confirmElectionDefinition, endElectionDefinition,
  savePolicyDefinition, endPolicyDefinition, overrideEligibilityDefinition,
];
