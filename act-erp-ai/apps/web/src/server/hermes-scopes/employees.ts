// Hermes API scopes owned by the employees domain. Append new scopes here only.
export const employeesScopes = [
  "departments:create", "departments:update", "departments:delete",
  "job-codes:create", "job-codes:update", "job-codes:activate", "job-codes:deactivate", "job-codes:delete",
  "job-code-assignments:write", "job-code-assignments:remove",
  "employee-status:change", "employee-role:change", "employee-hire:approve",
  "contract-worker-status:change",
] as const;
