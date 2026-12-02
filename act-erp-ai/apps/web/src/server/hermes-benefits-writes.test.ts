import { createHash } from "node:crypto";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { PATCH as updatePlan, POST as createPlan } from "@/app/api/v1/benefit-plans/route";
import { POST as pricing } from "@/app/api/v1/benefit-plans/pricing/route";
import { POST as rollForward } from "@/app/api/v1/benefit-plans/roll-forward/route";
import { POST as endEnrollment } from "@/app/api/v1/benefit-enrollments/end/route";
import { POST as createEnrollment } from "@/app/api/v1/benefit-enrollments/route";
import { POST as override } from "@/app/api/v1/benefit-policies/assessments/route";
import { hermesInputDigest } from "@/server/hermes-approval";
import { benefitsApprovals } from "@/server/hermes-approval-registry/benefits";
import { benefitsScopes } from "@/server/hermes-scopes/benefits";

const mocks = vi.hoisted(() => ({
  dbAudit: vi.fn(),
  transaction: vi.fn(),
  revalidatePath: vi.fn(),
  tx: {
    $executeRaw: vi.fn(),
    auditLog: { findUnique: vi.fn(), create: vi.fn() },
    hermesOperationApproval: { findUnique: vi.fn(), updateMany: vi.fn() },
    notification: { create: vi.fn() },
    employee: { findUnique: vi.fn() },
    benefitPlan: { findUnique: vi.fn(), create: vi.fn(), updateMany: vi.fn(), findUniqueOrThrow: vi.fn(), update: vi.fn() },
    benefitPlanTier: { findMany: vi.fn(), upsert: vi.fn(), deleteMany: vi.fn(), createMany: vi.fn() },
    retirementElection: { findMany: vi.fn(), create: vi.fn(), update: vi.fn() },
    benefitEnrollment: { findUnique: vi.fn(), findMany: vi.fn(), create: vi.fn(), update: vi.fn(), groupBy: vi.fn() },
    benefitEligibilityAssessment: { findUnique: vi.fn(), upsert: vi.fn() },
  },
}));
vi.mock("@/lib/db", () => ({ db: { auditLog: { create: mocks.dbAudit }, $transaction: mocks.transaction } }));
vi.mock("@/lib/rate-limit", () => ({ rateLimited: () => false }));
vi.mock("next/cache", () => ({ revalidatePath: mocks.revalidatePath }));
vi.mock("@/server/employee-private-data", () => ({ employeePrivateSelect: {}, readEmployeePrivateDetails: vi.fn() }));

const token = "B".repeat(43);
const sha256 = createHash("sha256").update(token).digest("hex");
const approvalId = "11111111-1111-4111-8111-111111111111";
const revision = new Date("2026-11-01T12:00:00.000Z");

function credentials(scopes: string[]) {
  vi.stubEnv("PERSONA_HERMES_CREDENTIALS", JSON.stringify([
    { id: "benefits-credential", sha256, scopes, expiresAt: "2099-01-01T00:00:00Z" },
  ]));
}
function send(handler: (request: Request) => Promise<Response>, method: string, body: unknown, headers: Record<string, string> = {}) {
  return handler(new Request("https://persona.test/api/v1/x", {
    method, headers: { Authorization: `Bearer ${token}`, ...headers }, body: JSON.stringify(body),
  }));
}
/** The stored approval is bound to `input` (without targetId/approvalId) and `revisionAt`. */
function approve(operation: string, targetId: string, intent: string, input: unknown, revisionAt: Date | null = revision) {
  mocks.tx.hermesOperationApproval.findUnique.mockResolvedValue({
    id: approvalId, operation, targetId, intent, inputDigest: hermesInputDigest(input), expectedUpdatedAt: revisionAt, approvedById: "admin-1",
  });
  mocks.tx.hermesOperationApproval.updateMany.mockResolvedValue({ count: 1 });
}

beforeEach(() => {
  vi.resetAllMocks();
  mocks.transaction.mockImplementation((run) => run(mocks.tx));
});
afterEach(() => vi.unstubAllEnvs());

describe("approval-gated enrollment writes", () => {
  const input = { endDate: "2026-12-31" };
  const body = { targetId: "enr-1", ...input, approvalId };
  const existing = { id: "enr-1", employeeId: "emp-1", effectiveDate: new Date("2026-01-01"), endDate: null, updatedAt: revision, plan: { name: "Gold" } };
  beforeEach(() => {
    credentials(["benefit-enrollments:end"]);
    approve("benefit-enrollments:end", "enr-1", "end", input);
    mocks.tx.benefitEnrollment.findUnique.mockResolvedValue(existing);
  });

  it("rejects the wrong scope and invalid input before any transaction", async () => {
    credentials(["benefit-enrollments:read"]);
    expect((await send(endEnrollment, "POST", body)).status).toBe(403);
    credentials(["benefit-enrollments:end"]);
    expect((await send(endEnrollment, "POST", { ...body, endDate: "2026-02-30" })).status).toBe(400);
    expect((await send(endEnrollment, "POST", { ...body, extra: 1 })).status).toBe(400);
    expect(mocks.transaction).not.toHaveBeenCalled();
  });

  it("ends the enrollment, notifies the employee and audits in the same transaction", async () => {
    const response = await send(endEnrollment, "POST", body);
    expect(response.status).toBe(200);
    expect(mocks.tx.benefitEnrollment.update).toHaveBeenCalledWith(expect.objectContaining({ where: { id: "enr-1" } }));
    expect(mocks.tx.notification.create).toHaveBeenCalledWith({
      data: expect.objectContaining({ type: "BENEFITS", recipients: { create: [{ employeeId: "emp-1" }] } }),
    });
    expect(mocks.tx.auditLog.create).toHaveBeenCalledWith({
      data: expect.objectContaining({
        actorEmail: "service:hermes", action: "hermes.benefit-enrollments:end", resource: "BenefitEnrollment:enr-1",
        diff: expect.objectContaining({ approvalId, approvedById: "admin-1", status: 200, credentialId: "benefits-credential" }),
      }),
    });
    expect(mocks.dbAudit).not.toHaveBeenCalled();
  });

  it("returns 409 and writes nothing when the approval was granted for different input", async () => {
    approve("benefit-enrollments:end", "enr-1", "end", { endDate: "2026-11-30" });
    expect((await send(endEnrollment, "POST", body)).status).toBe(409);
    expect(mocks.tx.benefitEnrollment.update).not.toHaveBeenCalled();
    expect(mocks.tx.auditLog.create).not.toHaveBeenCalled();
  });

  it("returns 409 when the enrollment changed after approval", async () => {
    mocks.tx.benefitEnrollment.findUnique.mockResolvedValue({ ...existing, updatedAt: new Date("2026-11-02T00:00:00Z") });
    expect((await send(endEnrollment, "POST", body)).status).toBe(409);
    expect(mocks.tx.benefitEnrollment.update).not.toHaveBeenCalled();
    expect(mocks.tx.auditLog.create).not.toHaveBeenCalled();
  });

  it("returns 409 when the approval is missing or already consumed", async () => {
    mocks.tx.hermesOperationApproval.updateMany.mockResolvedValue({ count: 0 });
    expect((await send(endEnrollment, "POST", body)).status).toBe(409);
    expect(mocks.tx.benefitEnrollment.update).not.toHaveBeenCalled();
  });

  it("applies the shared overlap rule when creating an enrollment", async () => {
    const create = { planId: "plan-1", tier: "FAMILY", status: "ENROLLED", effectiveDate: "2027-01-01" };
    credentials(["benefit-enrollments:create"]);
    approve("benefit-enrollments:create", "emp-1", "create", create, null);
    mocks.tx.employee.findUnique.mockResolvedValue({ id: "emp-1" });
    mocks.tx.benefitPlan.findUnique.mockResolvedValue({ type: "MEDICAL", name: "Gold", isActive: true, tiers: [{ tier: "FAMILY" }] });
    mocks.tx.benefitEnrollment.findMany.mockResolvedValue([{ effectiveDate: new Date("2026-01-01"), endDate: null }]);
    const overlap = await send(createEnrollment, "POST", { targetId: "emp-1", ...create, approvalId });
    expect(overlap.status).toBe(409);
    expect(mocks.tx.benefitEnrollment.create).not.toHaveBeenCalled();

    mocks.tx.benefitEnrollment.findMany.mockResolvedValue([]);
    mocks.tx.benefitEnrollment.create.mockResolvedValue({ id: "enr-2", status: "ENROLLED" });
    const created = await send(createEnrollment, "POST", { targetId: "emp-1", ...create, approvalId });
    expect(created.status).toBe(200);
    expect(await created.json()).toEqual({ id: "enr-2", status: "ENROLLED" });
    expect(mocks.tx.auditLog.create).toHaveBeenCalledTimes(1);
  });
});

describe("plan pricing and eligibility override approvals", () => {
  it("replaces tier prices and bumps the plan revision only for the approved input", async () => {
    const input = { tiers: [{ tier: "FAMILY", employeeCost: 100.5, employerCost: 400 }] };
    credentials(["benefit-plan-pricing:update"]);
    approve("benefit-plan-pricing:update", "plan-1", "pricing", input);
    mocks.tx.benefitPlan.findUnique.mockResolvedValue({ type: "MEDICAL", updatedAt: revision });
    mocks.tx.benefitPlanTier.findMany.mockResolvedValue([]);
    expect((await send(pricing, "POST", { targetId: "plan-1", tiers: [{ tier: "FAMILY", employeeCost: 1, employerCost: 4 }], approvalId })).status).toBe(409);
    expect(mocks.tx.benefitPlanTier.upsert).not.toHaveBeenCalled();

    expect((await send(pricing, "POST", { targetId: "plan-1", ...input, approvalId })).status).toBe(200);
    expect(mocks.tx.benefitPlanTier.upsert).toHaveBeenCalledTimes(1);
    expect(mocks.tx.auditLog.create).toHaveBeenCalledWith({
      data: expect.objectContaining({ action: "hermes.benefit-plan-pricing:update", diff: expect.objectContaining({ approvalId }) }),
    });
    expect((await send(pricing, "POST", { targetId: "plan-1", tiers: [], approvalId })).status).toBe(400);
  });

  it("refuses a stale plan revision for pricing", async () => {
    const input = { tiers: [{ tier: "FAMILY", employeeCost: 100, employerCost: 400 }] };
    credentials(["benefit-plan-pricing:update"]);
    approve("benefit-plan-pricing:update", "plan-1", "pricing", input);
    mocks.tx.benefitPlan.findUnique.mockResolvedValue({ type: "MEDICAL", updatedAt: new Date("2026-11-05T00:00:00Z") });
    expect((await send(pricing, "POST", { targetId: "plan-1", ...input, approvalId })).status).toBe(409);
    expect(mocks.tx.benefitPlanTier.upsert).not.toHaveBeenCalled();
  });

  it("saves an eligibility override without storing the reason text in the audit", async () => {
    const input = { benefitType: "MEDICAL", classification: "ELIGIBLE", serviceDate: "2026-09-01", reason: "HR confirmed prior service" };
    credentials(["benefit-eligibility:override"]);
    approve("benefit-eligibility:override", "emp-1", "override", input, null);
    mocks.tx.employee.findUnique.mockResolvedValue({ dateOfHire: new Date("2026-09-01") });
    mocks.tx.benefitEligibilityAssessment.findUnique.mockResolvedValue(null);
    mocks.tx.benefitEligibilityAssessment.upsert.mockResolvedValue({ id: "assess-1" });
    expect((await send(override, "POST", { targetId: "emp-1", ...input, approvalId })).status).toBe(200);
    const audit = mocks.tx.auditLog.create.mock.calls[0][0].data;
    expect(audit.resource).toBe("BenefitEligibilityAssessment:assess-1");
    expect(JSON.stringify(audit.diff)).not.toContain("HR confirmed");
    expect((await send(override, "POST", { targetId: "emp-1", ...input, reason: "x", approvalId })).status).toBe(400);
  });
});

describe("plan-year roll-forward approval", () => {
  const input = { planYearStart: "2027-01-01", planYearEnd: "2027-12-31", tiers: [{ tier: "FAMILY", employeeCost: 120, employerCost: 450 }] };
  const oldPlan = {
    id: "plan-1", type: "MEDICAL", name: "Gold PPO", carrierName: "Carrier", groupNumber: null, carrierPhone: null, carrierPortalUrl: null,
    planYearStart: new Date("2026-01-01T00:00:00Z"), planYearEnd: new Date("2026-12-31T00:00:00Z"), costPeriod: "PER_PAYCHECK",
    matchDescription: null, vestingDescription: null, updatedAt: revision,
    tiers: [{ tier: "EMPLOYEE_ONLY", employeeCost: 50, employerCost: 300 }, { tier: "FAMILY", employeeCost: 100, employerCost: 400 }],
  };
  const openEnrollment = {
    id: "en-1", employeeId: "emp-1", tier: "FAMILY", status: "ACTIVE", memberId: null, effectiveDate: new Date("2026-02-01T00:00:00Z"),
  };
  /** First lookup is by id (old plan), the second by rolledFromId (already rolled?). */
  function plans(rolled: unknown = null) {
    mocks.tx.benefitPlan.findUnique.mockImplementation(({ where }: { where: { id?: string } }) =>
      Promise.resolve(where.id ? oldPlan : rolled));
  }

  it("clones the plan, moves open enrollments, notifies and audits for the approved input", async () => {
    credentials(["benefit-plans:roll-forward"]);
    approve("benefit-plans:roll-forward", "plan-1", "roll-forward", input);
    plans();
    mocks.tx.benefitEnrollment.findMany.mockResolvedValue([openEnrollment]);
    mocks.tx.benefitPlan.create.mockResolvedValue({ id: "plan-2" });

    const response = await send(rollForward, "POST", { targetId: "plan-1", ...input, approvalId });
    expect(response.status).toBe(200);
    expect(await response.json()).toEqual({ id: "plan-2", oldPlanId: "plan-1", migratedCount: 1 });
    expect(mocks.tx.benefitPlan.create).toHaveBeenCalledWith({
      data: expect.objectContaining({ rolledFromId: "plan-1", createdById: "admin-1", planYearStart: new Date("2027-01-01T00:00:00.000Z") }),
    });
    expect(mocks.tx.benefitPlanTier.createMany).toHaveBeenCalledWith({
      data: expect.arrayContaining([
        expect.objectContaining({ planId: "plan-2", tier: "FAMILY", employeeCost: 120, employerCost: 450 }),
        expect.objectContaining({ planId: "plan-2", tier: "EMPLOYEE_ONLY", employeeCost: 50, employerCost: 300 }),
      ]),
    });
    expect(mocks.tx.benefitEnrollment.update).toHaveBeenCalledWith({ where: { id: "en-1" }, data: { endDate: new Date("2027-01-01T00:00:00.000Z") } });
    expect(mocks.tx.benefitEnrollment.create).toHaveBeenCalledWith({ data: expect.objectContaining({ planId: "plan-2", employeeId: "emp-1", tier: "FAMILY" }) });
    expect(mocks.tx.benefitPlan.update).toHaveBeenCalledWith({ where: { id: "plan-1" }, data: { isActive: false } });
    expect(mocks.tx.notification.create).toHaveBeenCalledTimes(1);
    expect(mocks.tx.auditLog.create).toHaveBeenCalledWith({
      data: expect.objectContaining({ action: "hermes.benefit-plans:roll-forward", resource: "BenefitPlan:plan-2", diff: expect.objectContaining({ approvalId, migratedCount: 1 }) }),
    });
  });

  it("refuses different input, a stale revision, an already-rolled plan and an overlapping year", async () => {
    credentials(["benefit-plans:roll-forward"]);
    approve("benefit-plans:roll-forward", "plan-1", "roll-forward", input);
    plans();
    mocks.tx.benefitEnrollment.findMany.mockResolvedValue([]);
    expect((await send(rollForward, "POST", { targetId: "plan-1", ...input, planYearEnd: "2027-11-30", approvalId })).status).toBe(409);

    approve("benefit-plans:roll-forward", "plan-1", "roll-forward", input, new Date("2026-10-01T00:00:00Z"));
    expect((await send(rollForward, "POST", { targetId: "plan-1", ...input, approvalId })).status).toBe(409);

    approve("benefit-plans:roll-forward", "plan-1", "roll-forward", input);
    plans({ planYearStart: new Date("2027-01-01T00:00:00Z"), planYearEnd: new Date("2027-12-31T00:00:00Z") });
    const rolled = await send(rollForward, "POST", { targetId: "plan-1", ...input, approvalId });
    expect(rolled.status).toBe(409);
    expect((await rolled.json()).error).toMatch(/already rolled forward/);

    const early = { ...input, planYearStart: "2026-06-01" };
    approve("benefit-plans:roll-forward", "plan-1", "roll-forward", early);
    plans();
    expect((await send(rollForward, "POST", { targetId: "plan-1", ...early, approvalId })).status).toBe(409);
    expect(mocks.tx.benefitPlan.create).not.toHaveBeenCalled();

    expect((await send(rollForward, "POST", { targetId: "plan-1", planYearStart: "2027-12-31", planYearEnd: "2027-01-01", approvalId })).status).toBe(400);
  });

  it("refuses when an enrolled tier would have no price", async () => {
    const noTiers = { planYearStart: "2027-01-01", planYearEnd: "2027-12-31" };
    credentials(["benefit-plans:roll-forward"]);
    approve("benefit-plans:roll-forward", "plan-1", "roll-forward", noTiers);
    plans();
    mocks.tx.benefitEnrollment.findMany.mockResolvedValue([{ ...openEnrollment, tier: "EMPLOYEE_SPOUSE" }]);
    const response = await send(rollForward, "POST", { targetId: "plan-1", ...noTiers, approvalId });
    expect(response.status).toBe(409);
    expect((await response.json()).error).toMatch(/no price/);
    expect(mocks.tx.benefitPlan.create).not.toHaveBeenCalled();
  });
});

describe("routine plan writes", () => {
  const plan = { type: "MEDICAL", name: "Gold", carrierName: "Carrier", planYearStart: "2027-01-01", planYearEnd: "2027-12-31" };
  const key = { "Idempotency-Key": "idempotent-plan-0001" };

  it("creates an inactive plan once per Idempotency-Key and rejects reuse with a different plan", async () => {
    credentials(["benefit-plans:create"]);
    mocks.tx.benefitPlan.create.mockResolvedValue({ id: "plan-9" });
    expect((await send(createPlan, "POST", plan)).status).toBe(400);
    expect((await send(createPlan, "POST", { ...plan, planYearEnd: "2026-12-31" }, key)).status).toBe(400);
    credentials(["benefit-plans:read"]);
    expect((await send(createPlan, "POST", plan, key)).status).toBe(403);

    credentials(["benefit-plans:create"]);
    const created = await send(createPlan, "POST", plan, key);
    expect(created.status).toBe(201);
    expect(mocks.tx.benefitPlan.create).toHaveBeenCalledWith({ data: expect.objectContaining({ isActive: false }) });
    const audit = mocks.tx.auditLog.create.mock.calls[0][0].data;
    expect(audit).toEqual(expect.objectContaining({ actorEmail: "service:hermes", action: "hermes.benefit-plans:create" }));

    mocks.tx.auditLog.findUnique.mockResolvedValue({ diff: audit.diff });
    expect((await send(createPlan, "POST", plan, key)).status).toBe(200);
    expect((await send(createPlan, "POST", { ...plan, name: "Silver" }, key)).status).toBe(409);
    expect(mocks.tx.benefitPlan.create).toHaveBeenCalledTimes(1);
  });

  it("edits descriptive fields with expectedUpdatedAt and refuses a stale revision", async () => {
    credentials(["benefit-plans:update"]);
    const edit = { id: "plan-1", expectedUpdatedAt: revision.toISOString(), name: "Gold PPO" };
    expect((await send(updatePlan, "PATCH", { id: "plan-1", expectedUpdatedAt: revision.toISOString() })).status).toBe(400);
    expect((await send(updatePlan, "PATCH", { ...edit, costPeriod: "ANNUAL" })).status).toBe(400);
    mocks.tx.benefitPlan.updateMany.mockResolvedValue({ count: 0 });
    expect((await send(updatePlan, "PATCH", edit)).status).toBe(409);
    expect(mocks.tx.auditLog.create).not.toHaveBeenCalled();

    mocks.tx.benefitPlan.updateMany.mockResolvedValue({ count: 1 });
    mocks.tx.benefitPlan.findUniqueOrThrow.mockResolvedValue({ updatedAt: new Date("2026-11-03T00:00:00Z") });
    expect((await send(updatePlan, "PATCH", edit)).status).toBe(200);
    expect(mocks.tx.auditLog.create).toHaveBeenCalledWith({
      data: expect.objectContaining({ action: "hermes.benefit-plans:update", resource: "BenefitPlan:plan-1" }),
    });
  });
});

describe("registry", () => {
  it("registers every approval-gated benefit operation under a benefits scope", () => {
    for (const operation of [
      "benefit-plan-pricing:update", "benefit-plans:reactivate", "benefit-plans:roll-forward", "benefit-enrollments:create", "benefit-enrollments:confirm",
      "benefit-enrollments:change-tier", "benefit-enrollments:end", "retirement-elections:create",
      "retirement-elections:confirm", "retirement-elections:end", "benefit-policies:save", "benefit-policies:end",
      "benefit-eligibility:override",
    ]) {
      expect(benefitsApprovals.map((definition) => definition.operation)).toContain(operation);
      expect(benefitsScopes as readonly string[]).toContain(operation);
    }
  });
});
