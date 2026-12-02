import type { Prisma } from "@prisma/client";

export const hermesCompanyDocumentVersions = {
  status: "APPROVED",
  document: { isArchived: false },
  OR: [
    { purpose: "ONBOARDING_TEMPLATE", document: { category: { in: ["ONBOARDING", "HANDBOOK"] } } },
    { purpose: "BENEFIT_RESOURCE", document: { category: "BENEFITS" } },
  ],
} satisfies Prisma.CompanyDocumentVersionWhereInput;
