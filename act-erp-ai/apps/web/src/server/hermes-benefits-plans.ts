import { createHash } from "node:crypto";
import { Prisma } from "@prisma/client";
import { z } from "zod";
import { db } from "@/lib/db";
import { dateOnlyToString } from "@/lib/time-rules";
import { replacePlanTiers, revalidateBenefits, rollForwardPlanRecord } from "@/server/benefit-plan-admin";
import { saveBenefitPlanMetadataRecord } from "@/server/benefit-policy-admin";
import { BenefitRuleError, parseDay } from "@/server/benefit-rules";
import type { HermesApprovalDefinition } from "@/server/hermes-approval-types";
import {
  assertApprovedRevision, hermesDay, hermesId, revisionOf, type ApprovedBenefitOperation,
} from "@/server/hermes-benefits-approved";
import { readExportInput } from "@/server/reporting-workbook";

type Context = { requestId: string; credentialId: string };
const planType = z.enum(["MEDICAL", "DENTAL", "VISION", "RETIREMENT_401K", "LIFE", "DISABILITY_STD", "DISABILITY_LTD", "HSA", "FSA", "OTHER"]);
const text = (max: number) => z.string().trim().min(1).max(max);
const revision = z.iso.datetime();
const digest = (value: string) => createHash("sha256").update(value).digest("hex");
const planFields = {
  groupNumber: text(60).nullable().optional(),
  carrierPhone: text(40).nullable().optional(),
  carrierPortalUrl: z.url().max(200).nullable().optional(),
  notes: text(300).nullable().optional(),
};

function revalidate(context: Context) {
  try {
    revalidateBenefits();
  } catch {
    console.error("[hermes] benefits cache invalidation failed", { requestId: context.requestId });
  }
}

const conflict = (message: string, target: string) => ({ response: Response.json({ error: message }, { status: 409 }), target });

/** Run a routine plan write; business-rule and uniqueness failures become 409. */
async function routine(target: string, context: Context, run: () => Promise<Response>, audited: () => boolean = () => true) {
  try {
    const response = await run();
    if (response.ok && audited()) revalidate(context);
    return response.ok && audited() ? { response, target, auditPersisted: true as const } : { response, target, metadata: { replay: "true" } };
  } catch (error) {
    if (error instanceof BenefitRuleError) return conflict(error.message, target);
    if (error instanceof Prisma.PrismaClientKnownRequestError && error.code === "P2002") {
      return conflict("A plan with that type, name and plan year already exists.", target);
    }
    throw error;
  }
}

// ── Reads ───────────────────────────────────────────────────────────────

export async function readPlanDetail(id: string) {
  const plan = await db.benefitPlan.findUnique({
    where: { id },
    select: {
      id: true, planCode: true, planDesignation: true, name: true, type: true, carrierName: true, groupNumber: true,
      carrierPhone: true, carrierPortalUrl: true, planYearStart: true, planYearEnd: true, costPeriod: true, isActive: true,
      notes: true, updatedAt: true, tiers: { select: { tier: true, employeeCost: true, employerCost: true }, orderBy: { tier: "asc" } },
      _count: { select: { ageRates: true } },
    },
  });
  if (!plan) return null;
  const { tiers, _count, ...rest } = plan;
  return {
    ...rest,
    planYearStart: dateOnlyToString(plan.planYearStart),
    planYearEnd: dateOnlyToString(plan.planYearEnd),
    tiers: tiers.map((t) => ({ tier: t.tier, employeeCost: Number(t.employeeCost), employerCost: Number(t.employerCost) })),
    ageRateCount: _count.ageRates,
  };
}

// ── Routine writes ──────────────────────────────────────────────────────

const createSchema = z.strictObject({
  type: planType, name: text(120), carrierName: text(120), planYearStart: hermesDay, planYearEnd: hermesDay,
  costPeriod: z.enum(["PER_PAYCHECK", "MONTHLY", "ANNUAL"]).default("PER_PAYCHECK"), ...planFields,
}).refine((plan) => plan.planYearEnd > plan.planYearStart, "The plan year must end after it starts.");
const receiptSchema = z.object({ planId: z.string(), payloadHash: z.string() });

/** Create an inactive, unpriced plan. Pricing and activation are separate approval-gated operations. */
export async function createHermesPlan(request: Request, context: Context) {
  const key = request.headers.get("Idempotency-Key") ?? "";
  const input = createSchema.safeParse(await readExportInput(request, 4096).catch(() => null));
  if (!/^[A-Za-z0-9_-]{16,80}$/.test(key) || !input.success) {
    return { response: Response.json({ error: "Provide a valid Idempotency-Key and plan payload." }, { status: 400 }), target: "BenefitPlan" };
  }
  const data = input.data;
  const receiptId = `hermes-benefit-plan-${digest(key)}`;
  const payloadHash = digest(JSON.stringify(data));
  let replayed = false;
  return routine("BenefitPlan", context, async () => {
    const outcome = await db.$transaction(async (tx) => {
      await tx.$executeRaw`SELECT pg_advisory_xact_lock(1373149518, hashtext(${receiptId}))`;
      const prior = await tx.auditLog.findUnique({ where: { id: receiptId }, select: { diff: true } });
      if (prior) {
        const parsed = receiptSchema.parse(prior.diff);
        if (parsed.payloadHash !== payloadHash) throw new BenefitRuleError("That Idempotency-Key was already used with a different plan.");
        replayed = true;
        return { planId: parsed.planId };
      }
      const plan = await tx.benefitPlan.create({
        data: {
          type: data.type, name: data.name, carrierName: data.carrierName, groupNumber: data.groupNumber ?? null,
          carrierPhone: data.carrierPhone ?? null, carrierPortalUrl: data.carrierPortalUrl ?? null,
          planYearStart: parseDay(data.planYearStart), planYearEnd: parseDay(data.planYearEnd), costPeriod: data.costPeriod,
          notes: data.notes ?? null, isActive: false,
        },
      });
      await tx.auditLog.create({
        data: {
          id: receiptId, actorEmail: "service:hermes", action: "hermes.benefit-plans:create", resource: `BenefitPlan:${plan.id}`,
          diff: { ...context, status: 201, planId: plan.id, payloadHash, type: data.type, name: data.name },
        },
      });
      return { planId: plan.id };
    });
    return Response.json({ id: outcome.planId, isActive: false }, { status: replayed ? 200 : 201 });
  }, () => !replayed);
}

const updateSchema = z.strictObject({
  id: hermesId, expectedUpdatedAt: revision, name: text(120).optional(), carrierName: text(120).optional(), ...planFields,
}).refine((input) => Object.keys(input).some((key) => key !== "id" && key !== "expectedUpdatedAt"));

/** Descriptive plan edits. Type, plan year, cost period, pricing and employer-contribution text are not editable here. */
export async function updateHermesPlan(request: Request, context: Context) {
  const input = updateSchema.safeParse(await readExportInput(request, 4096).catch(() => null));
  if (!input.success) {
    return { response: Response.json({ error: "Provide a plan ID, its current revision and at least one change." }, { status: 400 }), target: "BenefitPlan" };
  }
  const { id, expectedUpdatedAt, ...changes } = input.data;
  const target = `BenefitPlan:${id}`;
  return routine(target, context, () => db.$transaction(async (tx) => {
    const saved = await tx.benefitPlan.updateMany({ where: { id, updatedAt: new Date(expectedUpdatedAt) }, data: changes });
    if (saved.count !== 1) throw new BenefitRuleError("That plan changed or no longer exists. Refresh and try again.");
    const plan = await tx.benefitPlan.findUniqueOrThrow({ where: { id }, select: { updatedAt: true } });
    await tx.auditLog.create({
      data: {
        actorEmail: "service:hermes", action: "hermes.benefit-plans:update", resource: target,
        diff: { ...context, status: 200, fields: Object.keys(changes), previousRevision: expectedUpdatedAt, revision: plan.updatedAt.toISOString() },
      },
    });
    return Response.json({ id, updatedAt: plan.updatedAt });
  }));
}

const metadataSchema = z.strictObject({
  id: hermesId, expectedUpdatedAt: revision, planCode: z.string().trim().max(60).optional(),
  planDesignation: z.enum(["BASE", "BUY_UP"]).optional(), resourceVersionId: z.string().trim().max(200).optional(),
});

export async function updateHermesPlanMetadata(request: Request, context: Context) {
  const input = metadataSchema.safeParse(await readExportInput(request, 4096).catch(() => null));
  if (!input.success) {
    return { response: Response.json({ error: "Provide a plan ID and its current revision." }, { status: 400 }), target: "BenefitPlan" };
  }
  const target = `BenefitPlan:${input.data.id}`;
  return routine(target, context, () => db.$transaction(async (tx) => {
    const saved = await saveBenefitPlanMetadataRecord(tx, input.data);
    await tx.auditLog.create({
      data: {
        actorEmail: "service:hermes", action: "hermes.benefit-plan-metadata:update", resource: target,
        diff: { ...context, status: 200, ...saved.audit.diff } as Prisma.InputJsonObject,
      },
    });
    return Response.json({ id: saved.id });
  }));
}

// ── Approval-gated writes ───────────────────────────────────────────────

const money = z.number().min(0).max(100000).multipleOf(0.01);
const tierPrices = z.array(z.strictObject({
  tier: z.enum(["EMPLOYEE_ONLY", "EMPLOYEE_SPOUSE", "EMPLOYEE_CHILDREN", "EMPLOYEE_PLUS_ONE", "FAMILY", "OTHER"]),
  employeeCost: money, employerCost: money,
})).min(1).max(6).refine((tiers) => new Set(tiers.map((t) => t.tier)).size === tiers.length, "A tier is listed twice.");
const pricingInput = z.strictObject({ tiers: tierPrices });
type PricingInput = z.infer<typeof pricingInput>;

export const pricingDefinition: HermesApprovalDefinition<PricingInput> = {
  operation: "benefit-plan-pricing:update",
  resourceType: "BenefitPlan",
  intent: "pricing",
  label: "Replace a benefit plan's tier prices",
  input: pricingInput,
  reason: "audit",
  async currentRevision(tx, id) {
    const plan = await tx.benefitPlan.findUnique({ where: { id }, select: { type: true, updatedAt: true } });
    return revisionOf(plan && plan.type !== "RETIREMENT_401K" ? plan : null);
  },
  async describe(tx, id, input) {
    const plan = await tx.benefitPlan.findUnique({ where: { id }, select: { name: true } });
    return `Set ${input.tiers.length} tier price(s) on ${plan?.name ?? id}`;
  },
};

export const updatePricing: ApprovedBenefitOperation<PricingInput> = {
  definition: pricingDefinition,
  async apply(tx, id, input, approval) {
    const plan = await tx.benefitPlan.findUnique({ where: { id }, select: { type: true, updatedAt: true } });
    if (!plan) throw new BenefitRuleError("That benefit plan no longer exists.");
    assertApprovedRevision(plan.updatedAt, approval);
    if (plan.type === "RETIREMENT_401K") throw new BenefitRuleError("A 401(k) plan has no tier prices.");
    await replacePlanTiers(tx, id, input.tiers);
    // Bump the plan revision so older approvals for this plan go stale.
    await tx.benefitPlan.update({ where: { id }, data: { updatedAt: new Date() } });
    return { resource: `BenefitPlan:${id}`, body: { id, tierCount: input.tiers.length }, diff: { tiers: input.tiers.map((t) => t.tier) } };
  },
};

const reactivateInput = z.strictObject({});
type Empty = z.infer<typeof reactivateInput>;

export const reactivateDefinition: HermesApprovalDefinition<Empty> = {
  operation: "benefit-plans:reactivate",
  resourceType: "BenefitPlan",
  intent: "reactivate",
  label: "Reactivate a benefit plan",
  input: reactivateInput,
  reason: "audit",
  async currentRevision(tx, id) {
    const plan = await tx.benefitPlan.findUnique({ where: { id }, select: { isActive: true, updatedAt: true } });
    return revisionOf(plan && !plan.isActive ? plan : null);
  },
  async describe(tx, id) {
    const plan = await tx.benefitPlan.findUnique({ where: { id }, select: { name: true } });
    return `Reactivate ${plan?.name ?? id}`;
  },
};

export const reactivatePlan: ApprovedBenefitOperation<Empty> = {
  definition: reactivateDefinition,
  async apply(tx, id, _input, approval) {
    const plan = await tx.benefitPlan.findUnique({ where: { id }, select: { isActive: true, updatedAt: true } });
    if (!plan) throw new BenefitRuleError("That benefit plan no longer exists.");
    assertApprovedRevision(plan.updatedAt, approval);
    if (plan.isActive) throw new BenefitRuleError("That plan is already active.");
    await tx.benefitPlan.update({ where: { id }, data: { isActive: true } });
    return { resource: `BenefitPlan:${id}`, body: { id, isActive: true }, diff: {} };
  },
};

const rollForwardInput = z.strictObject({ planYearStart: hermesDay, planYearEnd: hermesDay, tiers: tierPrices.optional() })
  .refine((input) => input.planYearEnd > input.planYearStart, "The new plan year must end after it starts.");
type RollForwardInput = z.infer<typeof rollForwardInput>;

export const rollForwardDefinition: HermesApprovalDefinition<RollForwardInput> = {
  operation: "benefit-plans:roll-forward",
  resourceType: "BenefitPlan",
  intent: "roll-forward",
  label: "Roll a benefit plan into a new plan year",
  input: rollForwardInput,
  reason: "audit",
  async currentRevision(tx, id) {
    const [plan, next] = await Promise.all([
      tx.benefitPlan.findUnique({ where: { id }, select: { updatedAt: true } }),
      tx.benefitPlan.findUnique({ where: { rolledFromId: id }, select: { id: true } }),
    ]);
    return revisionOf(next ? null : plan);
  },
  async describe(tx, id, input) {
    const plan = await tx.benefitPlan.findUnique({ where: { id }, select: { name: true } });
    const prices = input.tiers ? `, with ${input.tiers.length} new tier price(s)` : ", keeping current tier prices";
    return `Renew ${plan?.name ?? id} for ${input.planYearStart} to ${input.planYearEnd}${prices}; open enrollments move to the new plan`;
  },
};

export const rollForwardPlan: ApprovedBenefitOperation<RollForwardInput> = {
  definition: rollForwardDefinition,
  async apply(tx, id, input, approval) {
    const plan = await tx.benefitPlan.findUnique({ where: { id }, select: { updatedAt: true } });
    if (!plan) throw new BenefitRuleError("That benefit plan no longer exists.");
    assertApprovedRevision(plan.updatedAt, approval);
    const result = await rollForwardPlanRecord(tx, {
      oldPlanId: id, newStart: parseDay(input.planYearStart), newEnd: parseDay(input.planYearEnd),
      tiers: input.tiers, actorId: approval.approvedById,
    });
    const migratedCount = result.employeeIds.length;
    return {
      resource: `BenefitPlan:${result.planId}`,
      body: { id: result.planId, oldPlanId: id, migratedCount },
      diff: { oldPlanId: id, planYearStart: input.planYearStart, planYearEnd: input.planYearEnd, migratedCount },
      notify: migratedCount > 0 ? {
        employeeIds: result.employeeIds,
        title: "Benefits renewed",
        message: `Your ${result.planName} coverage was renewed for the plan year starting ${input.planYearStart}.`,
        key: "notificationTemplates.benefitsRenewed",
        params: { plan: result.planName, startDate: input.planYearStart },
      } : undefined,
    };
  },
};
