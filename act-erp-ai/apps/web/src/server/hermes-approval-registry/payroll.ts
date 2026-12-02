import type { HermesApprovalDefinition } from "@/server/hermes-approval-types";
import { payrollCalendarApprovals } from "@/server/hermes-payroll-calendar";
import { deletePaystubApproval, paystubImportApproval } from "@/server/hermes-payroll-paystubs";

// Approval-gated Hermes operations owned by the payroll domain.
// eslint-disable-next-line @typescript-eslint/no-explicit-any
export const payrollApprovals: HermesApprovalDefinition<any>[] = [
  ...payrollCalendarApprovals, deletePaystubApproval, paystubImportApproval,
];
