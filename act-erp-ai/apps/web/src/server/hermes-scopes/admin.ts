// Hermes API scopes owned by the admin domain. Append new scopes here only.
export const adminScopes = [
  "watch-proposals:read", "watch-proposals:decide",
  "watch-findings:read", "watch-findings:act",
  "watch-policy:read", "watch-policy:update",
  "notifications:read", "notifications:send", "notifications:broadcast",
  "settings:read", "audit-events:read",
] as const;
