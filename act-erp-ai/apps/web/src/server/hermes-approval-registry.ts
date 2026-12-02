import type { HermesApprovalDefinition } from "@/server/hermes-approval-types";
import { adminApprovals } from "@/server/hermes-approval-registry/admin";
import { benefitsApprovals } from "@/server/hermes-approval-registry/benefits";
import { documentsApprovals } from "@/server/hermes-approval-registry/documents";
import { employeesApprovals } from "@/server/hermes-approval-registry/employees";
import { payrollApprovals } from "@/server/hermes-approval-registry/payroll";
import { requestsApprovals } from "@/server/hermes-approval-registry/requests";
import { schedulingApprovals } from "@/server/hermes-approval-registry/scheduling";
import { timeApprovals } from "@/server/hermes-approval-registry/time";

// eslint-disable-next-line @typescript-eslint/no-explicit-any
const definitions: HermesApprovalDefinition<any>[] = [
  ...employeesApprovals, ...timeApprovals, ...schedulingApprovals, ...payrollApprovals,
  ...benefitsApprovals, ...requestsApprovals, ...documentsApprovals, ...adminApprovals,
];

if (new Set(definitions.map((definition) => definition.operation)).size !== definitions.length) {
  throw new Error("Duplicate Hermes approval operation");
}

export function hermesApprovalDefinition(operation: string) {
  return definitions.find((definition) => definition.operation === operation) ?? null;
}
