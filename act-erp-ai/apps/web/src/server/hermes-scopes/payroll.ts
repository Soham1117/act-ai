// Hermes API scopes owned by the payroll domain. Append new scopes here only.
export const payrollScopes = [
  "payroll-periods:create", "payroll-periods:update", "payroll-periods:delete",
  "payroll-notes:read", "payroll-notes:write",
  "paystubs:download", "paystubs:delete",
  "paystub-imports:preview", "paystub-imports:import",
] as const;
