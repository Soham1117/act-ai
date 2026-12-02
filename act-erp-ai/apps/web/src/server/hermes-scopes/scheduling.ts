// Hermes API scopes owned by the scheduling domain. Append new scopes here only.
export const schedulingScopes = [
  "schedule-templates:create", "schedule-templates:update", "schedule-templates:delete",
  "schedules:bulk-create", "schedules:bulk-delete",
] as const;
