// Hermes API scopes owned by the documents domain. Append new scopes here only.
export const documentsScopes = [
  "employee-documents:upload", "employee-documents:delete", "employee-documents:download-restricted",
  "employee-handbook:download",
  "company-document-versions:read", "company-documents:upload", "company-documents:approve",
  "knowledge-documents:read", "knowledge-documents:retry", "knowledge-documents:set-grants",
  "onboarding-checklists:read", "onboarding-checklists:assign", "onboarding-checklists:review",
] as const;
