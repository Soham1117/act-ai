"use server";

import { revalidatePath } from "next/cache";
import { z } from "zod";
import { db } from "@/lib/db";
import { requireAdmin } from "@/lib/auth";
import { fail, failFromUnknown, ok, type ActionResult } from "@/lib/action-result";
import { ELIGIBILITY_TYPES, eligibilityDate } from "@/lib/benefit-eligibility";
import {
  endEligibilityPolicy,
  saveBenefitPlanMetadataRecord,
  saveEligibilityAssessment,
  saveEligibilityPolicy,
  type BenefitAuditEntry,
} from "@/server/benefit-policy-admin";
import type { Prisma } from "@prisma/client";

const day = z
  .string()
  .refine((v) => !!eligibilityDate(v), "Enter a valid calendar date.");
const reason = z
  .string()
  .trim()
  .min(3, "Record the HR decision or source (at least 3 characters).")
  .max(1000);
const type = z.enum(ELIGIBILITY_TYPES);
const policyInput = z.object({
  benefitType: type,
  effectiveFrom: day,
  effectiveTo: day.optional(),
  confirmed: z.boolean(),
  reason,
  expectedUpdatedAt: z.string().optional(),
});

function writeAudit(tx: Prisma.TransactionClient, admin: { id: string; email: string | null }, entry: BenefitAuditEntry) {
  return tx.auditLog.create({ data: { actorId: admin.id, actorEmail: admin.email, ...entry } });
}

function refresh() {
  revalidatePath("/admin/benefits");
  revalidatePath("/admin/benefits/eligibility");
  revalidatePath("/dashboard/benefits");
}

/** Drafts can be edited; confirmed policy versions are preserved as evidence. */
export async function saveBenefitEligibilityPolicy(
  input: z.input<typeof policyInput>,
): Promise<ActionResult<{ id: string }>> {
  const admin = await requireAdmin();
  try {
    const data = policyInput.parse(input);
    const id = await db.$transaction(async (tx) => {
      const saved = await saveEligibilityPolicy(tx, data, admin.id);
      await writeAudit(tx, admin, saved.audit);
      return saved.id;
    });
    refresh();
    return ok({ id });
  } catch (error) {
    return failFromUnknown(error);
  }
}

const endInput = z.object({
  id: z.string().min(1),
  effectiveTo: day,
  expectedUpdatedAt: z.string(),
  reason,
});
export async function endBenefitEligibilityPolicy(
  input: z.input<typeof endInput>,
): Promise<ActionResult<{ id: string }>> {
  const admin = await requireAdmin();
  try {
    const data = endInput.parse(input);
    const id = await db.$transaction(async (tx) => {
      const saved = await endEligibilityPolicy(tx, data);
      await writeAudit(tx, admin, saved.audit);
      return saved.id;
    });
    refresh();
    return ok({ id });
  } catch (error) {
    return failFromUnknown(error);
  }
}

const assessmentInput = z.object({
  employeeId: z.string().min(1),
  benefitType: type,
  classification: z.enum(["ELIGIBLE", "INELIGIBLE", "REVIEW_REQUIRED"]),
  serviceDate: day.optional(),
  notes: reason,
  expectedUpdatedAt: z.string().optional(),
});
export async function saveBenefitEligibilityAssessment(
  input: z.input<typeof assessmentInput>,
): Promise<ActionResult<{ id: string }>> {
  const admin = await requireAdmin();
  try {
    const data = assessmentInput.parse(input);
    const id = await db.$transaction(async (tx) => {
      const saved = await saveEligibilityAssessment(tx, data, admin.id);
      await writeAudit(tx, admin, saved.audit);
      return saved.id;
    });
    refresh();
    return ok({ id });
  } catch (error) {
    return failFromUnknown(error);
  }
}

const metadataInput = z.object({
  id: z.string().min(1),
  planCode: z.string().trim().max(60).optional(),
  planDesignation: z.enum(["BASE", "BUY_UP"]).optional(),
  resourceVersionId: z.string().trim().max(200).optional(),
  expectedUpdatedAt: z.string(),
});
export async function saveBenefitPlanMetadata(
  input: z.input<typeof metadataInput>,
): Promise<ActionResult<{ id: string }>> {
  const admin = await requireAdmin();
  try {
    const data = metadataInput.parse(input);
    const id = await db.$transaction(async (tx) => {
      const saved = await saveBenefitPlanMetadataRecord(tx, data);
      await writeAudit(tx, admin, saved.audit);
      return saved.id;
    });
    refresh();
    return ok({ id });
  } catch (error) {
    return failFromUnknown(error);
  }
}
