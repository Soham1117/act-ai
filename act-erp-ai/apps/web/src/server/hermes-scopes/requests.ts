// Hermes API scopes owned by the requests domain. Append new scopes here only.
export const requestsScopes = [
  "leave-requests:create", "leave-requests:approve", "leave-requests:reject", "leave-balances:adjust",
  "reimbursements:create", "reimbursements:review", "reimbursements:approve", "reimbursements:reject", "reimbursements:pay",
  "reimbursement-receipts:create",
  "requests:read", "requests:create", "requests:process", "requests:complete", "requests:reject", "requests:reopen",
] as const;
