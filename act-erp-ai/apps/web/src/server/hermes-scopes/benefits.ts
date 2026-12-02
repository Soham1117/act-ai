// Hermes API scopes owned by the benefits domain. Append new scopes here only.
export const benefitsScopes = [
  "benefit-plan-pricing:read", "benefit-plans:create", "benefit-plans:update", "benefit-plan-metadata:update",
  "benefit-plan-pricing:update", "benefit-plans:reactivate", "benefit-plans:roll-forward",
  "benefit-enrollments:create", "benefit-enrollments:confirm", "benefit-enrollments:change-tier", "benefit-enrollments:end",
  "retirement-elections:read", "retirement-elections:create", "retirement-elections:confirm", "retirement-elections:end",
  "benefit-policies:read", "benefit-policies:save", "benefit-policies:end", "benefit-eligibility:override",
] as const;
