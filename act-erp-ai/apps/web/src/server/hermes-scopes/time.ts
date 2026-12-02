// Hermes API scopes owned by the time domain. Append new scopes here only.
export const timeScopes = [
  "time-corrections:edit", "time-corrections:create", "time-corrections:delete",
  "time-corrections:reopen", "time-corrections:force-clock-out",
  "time-approvals:bulk-approve", "time-approvals:bulk-reject",
  "time-approvals:re-approve", "time-approvals:re-reject",
  "mass-hours:commit", "time-punch-photos:read", "hours-period-exports:generate",
] as const;
