import { adminScopes } from "@/server/hermes-scopes/admin";
import { benefitsScopes } from "@/server/hermes-scopes/benefits";
import { documentsScopes } from "@/server/hermes-scopes/documents";
import { employeesScopes } from "@/server/hermes-scopes/employees";
import { payrollScopes } from "@/server/hermes-scopes/payroll";
import { requestsScopes } from "@/server/hermes-scopes/requests";
import { schedulingScopes } from "@/server/hermes-scopes/scheduling";
import { timeScopes } from "@/server/hermes-scopes/time";

// Scopes released before the per-domain files. New scopes go in src/server/hermes-scopes/<domain>.ts.
const releasedScopes = [
  "employees:lookup", "timesheets:export", "job-codes:read", "departments:read",
  "contract-workers:lookup", "contract-timesheets:export", "schedules:read", "schedule-templates:read", "schedules:create", "schedules:update", "schedules:delete", "time-entries:read",
  "employee-records:read", "employee-notes:metadata:read", "benefit-eligibility:read", "employee-work-profile:write", "benefit-plans:read", "benefit-plans:deactivate", "benefit-enrollments:read",
  "leave-requests:read", "leave-requests:cancel", "leave-balances:read", "reimbursements:read", "reimbursement-receipts:read", "reimbursement-receipts:download", "reimbursements:reopen", "employee-documents:read", "employee-documents:download", "company-documents:read", "company-documents:download", "company-documents:archive",
  "payroll-periods:read", "paystubs:read", "payroll-periods:close", "payroll-periods:reopen", "payroll-workbooks:export", "time-approvals:read", "time-approvals:approve", "time-approvals:reject", "time-corrections:read", "team-schedules:read",
  "watch-rules:read", "watch-rules:toggle",
  "approval-requests:create", "approval-requests:read",
] as const;

export const hermesScopes = [
  ...releasedScopes,
  ...employeesScopes, ...timeScopes, ...schedulingScopes, ...payrollScopes,
  ...benefitsScopes, ...requestsScopes, ...documentsScopes, ...adminScopes,
] as const;

export type HermesScope = (typeof hermesScopes)[number];
