import { createHash } from "node:crypto";
import { Prisma } from "@prisma/client";
import { afterEach, beforeEach, expect, it, vi } from "vitest";
import { GET as getEmployee, PATCH as patchWorkProfile } from "@/app/api/v1/employee-records/route";
import { GET as getEnrollment } from "@/app/api/v1/employee-records/benefits/route";
import { GET as getPlans } from "@/app/api/v1/benefit-plans/route";
import { GET as getEligibility } from "@/app/api/v1/employee-records/benefit-eligibility/route";
import { GET as getNotes } from "@/app/api/v1/employee-records/notes/route";
import { POST as deactivatePlan } from "@/app/api/v1/benefit-plans/deactivate/route";
import { db } from "@/lib/db";

vi.mock("@/lib/db", () => ({
  db: {
    $transaction: vi.fn(),
    auditLog: { create: vi.fn() },
    employee: { findUnique: vi.fn() },
    benefitPlan: { findMany: vi.fn() },
    benefitEligibilityPolicy: { findMany: vi.fn() },
  },
}));
vi.mock("@/lib/rate-limit", () => ({ rateLimited: () => false }));
vi.mock("next/cache", () => ({ revalidatePath: vi.fn() }));

const token = "P".repeat(43);

function configure(scopes: string[]) {
  vi.stubEnv("PERSONA_HERMES_CREDENTIALS", JSON.stringify([{
    id: "people-test",
    sha256: createHash("sha256").update(token).digest("hex"),
    expiresAt: "2099-01-01T00:00:00Z",
    scopes,
  }]));
}

function request(path: string) {
  return new Request(`https://persona.test/api/v1/${path}`, {
    headers: { Authorization: `Bearer ${token}` },
  });
}

beforeEach(() => vi.resetAllMocks());
afterEach(() => vi.unstubAllEnvs());

it("keeps work-record, benefit-plan and enrollment permissions separate", async () => {
  configure(["employees:lookup", "benefit-plans:read"]);
  expect((await getEmployee(request("employee-records?employeeId=e-1"))).status).toBe(403);
  expect((await getEnrollment(request("employee-records/benefits?employeeId=e-1"))).status).toBe(403);
  expect(db.employee.findUnique).not.toHaveBeenCalled();
  expect(db.auditLog.create).toHaveBeenLastCalledWith({
    data: expect.objectContaining({
      actorEmail: "service:hermes",
      action: "hermes.benefit-enrollments:read",
      diff: expect.objectContaining({ status: 403 }),
    }),
  });
});

it("limits an employee record to selected work fields and audits the target", async () => {
  configure(["employee-records:read"]);
  const record = {
    id: "e-1",
    employeeId: "EMP-1234",
    name: "Example Employee",
    departmentId: "department-1",
    position: null,
    jobTitle: "Operator",
    supervisorId: null,
    primaryJobCodeId: null,
    employmentType: "FULL_PART_TIME",
    employmentStatus: "ACTIVE",
    workLocation: null,
    updatedAt: new Date("2026-12-01T00:00:00.000Z"),
  };
  vi.mocked(db.employee.findUnique).mockResolvedValue(record as unknown as Awaited<ReturnType<typeof db.employee.findUnique>>);
  const invalid = await getEmployee(request("employee-records?employeeId=bad%20id"));
  expect(invalid.status).toBe(400);
  expect(db.employee.findUnique).not.toHaveBeenCalled();
  const response = await getEmployee(request("employee-records?employeeId=e-1"));
  expect(await response.json()).toEqual({ employee: { ...record, updatedAt: record.updatedAt.toISOString() } });
  expect(db.employee.findUnique).toHaveBeenCalledWith({
    where: { id: "e-1" },
    select: {
      id: true, employeeId: true, name: true, departmentId: true, position: true, jobTitle: true,
      supervisorId: true, primaryJobCodeId: true, employmentType: true, employmentStatus: true, workLocation: true, updatedAt: true,
    },
  });
  expect(db.auditLog.create).toHaveBeenLastCalledWith({
    data: expect.objectContaining({ action: "hermes.employee-records:read", resource: "Employee:e-1" }),
  });
});

it("returns a bounded benefit-plan catalog with date-only plan years", async () => {
  configure(["benefit-plans:read"]);
  const plans = Array.from({ length: 51 }, (_, index) => ({
    id: `plan-${index + 1}`,
    planCode: null,
    planDesignation: null,
    name: "Example Plan",
    type: "MEDICAL",
    carrierName: "Example Carrier",
    planYearStart: new Date("2026-01-01"),
    planYearEnd: new Date("2026-12-31"),
    costPeriod: "PER_PAYCHECK",
    isActive: true,
  }));
  vi.mocked(db.benefitPlan.findMany).mockResolvedValue(plans as unknown as Awaited<ReturnType<typeof db.benefitPlan.findMany>>);
  const response = await getPlans(request("benefit-plans?after=plan-0"));
  const result = await response.json();
  expect(result.benefitPlans).toHaveLength(50);
  expect(result.benefitPlans[0]).toEqual({ ...plans[0], planYearStart: "2026-01-01", planYearEnd: "2026-12-31" });
  expect(result.nextCursor).toBe("plan-50");
  expect(db.benefitPlan.findMany).toHaveBeenCalledWith(expect.objectContaining({
    where: { id: { gt: "plan-0" } }, orderBy: { id: "asc" }, take: 51,
  }));
});

it("returns employee enrollment status without selecting member IDs or overrides", async () => {
  configure(["benefit-enrollments:read"]);
  vi.mocked(db.employee.findUnique).mockResolvedValue({
    benefitEnrollments: [{
      id: "enrollment-1", planId: "plan-1", tier: null, status: "WAIVED",
      effectiveDate: new Date("2026-01-01"), endDate: null, confirmedAsOf: new Date("2026-01-02"),
    }],
  } as unknown as Awaited<ReturnType<typeof db.employee.findUnique>>);
  const response = await getEnrollment(request("employee-records/benefits?employeeId=e-1"));
  expect(await response.json()).toEqual({
    employeeId: "e-1",
    enrollments: [{
      id: "enrollment-1", planId: "plan-1", tier: null, status: "WAIVED",
      effectiveDate: "2026-01-01", endDate: null, confirmedAsOf: "2026-01-02",
    }],
    nextCursor: null,
  });
  expect(db.employee.findUnique).toHaveBeenCalledWith({
    where: { id: "e-1" },
    select: {
      benefitEnrollments: {
        where: undefined,
        orderBy: { id: "asc" },
        take: 51,
        select: { id: true, planId: true, tier: true, status: true, effectiveDate: true, endDate: true, confirmedAsOf: true },
      },
    },
  });
  expect(db.auditLog.create).toHaveBeenLastCalledWith({
    data: expect.objectContaining({ action: "hermes.benefit-enrollments:read", resource: "Employee:e-1" }),
  });
});

it("rejects privileged employee fields and requires the separate work-profile scope", async () => {
  configure(["employee-records:read"]);
  expect((await patchEmployee({ jobTitle: "Operator" })).status).toBe(403);
  configure(["employee-work-profile:write"]);
  expect((await patchEmployee({
    expectedUpdatedAt: "2026-12-01T00:00:00.000Z",
    jobTitle: "Operator",
    employmentStatus: "TERMINATED",
  })).status).toBe(400);
  expect(db.$transaction).not.toHaveBeenCalled();
});

it("updates a work field only at the requested revision and audits in the same transaction", async () => {
  configure(["employee-work-profile:write"]);
  const tx = {
    employee: { updateMany: vi.fn().mockResolvedValue({ count: 1 }), findUnique: vi.fn() },
    auditLog: { create: vi.fn().mockResolvedValue({}) },
  };
  vi.mocked(db.$transaction).mockImplementation(async (run) => run(tx as never));

  const expectedUpdatedAt = "2026-12-01T00:00:00.000Z";
  const response = await patchEmployee({ expectedUpdatedAt, jobTitle: " Operator ", position: " " });
  expect(response.status).toBe(200);
  const { updatedAt } = await response.json();
  expect(tx.employee.updateMany).toHaveBeenCalledWith({
    where: { id: "e-1", updatedAt: new Date(expectedUpdatedAt) },
    data: { jobTitle: "Operator", position: null, updatedAt: new Date(updatedAt) },
  });
  expect(tx.auditLog.create).toHaveBeenCalledWith({
    data: {
      actorEmail: "service:hermes",
      action: "hermes.employee-work-profile:write",
      resource: "Employee:e-1",
      diff: {
        requestId: response.headers.get("x-request-id"),
        credentialId: "people-test",
        status: 200,
        fields: ["jobTitle", "position"],
      },
    },
  });
  expect(db.auditLog.create).not.toHaveBeenCalled();

  tx.employee.updateMany.mockResolvedValueOnce({ count: 0 });
  tx.employee.findUnique.mockResolvedValueOnce({ id: "e-1" });
  expect((await patchEmployee({ expectedUpdatedAt, jobTitle: "Operator" })).status).toBe(409);
  expect(tx.auditLog.create).toHaveBeenCalledTimes(1);
});

function patchEmployee(data: unknown) {
  return patchWorkProfile(new Request("https://persona.test/api/v1/employee-records?employeeId=e-1", {
    method: "PATCH",
    headers: { Authorization: `Bearer ${token}`, "Content-Type": "application/json" },
    body: JSON.stringify(data),
  }));
}

it("returns a failure if the transaction's success-audit insert fails", async () => {
  configure(["employee-work-profile:write"]);
  const tx = {
    employee: { updateMany: vi.fn().mockResolvedValue({ count: 1 }) },
    auditLog: { create: vi.fn().mockRejectedValue(new Error("audit unavailable")) },
  };
  vi.mocked(db.$transaction).mockImplementation(async (run) => run(tx as never));

  expect((await patchEmployee({ expectedUpdatedAt: "2026-12-01T00:00:00.000Z", position: null })).status).toBe(500);
  expect(db.auditLog.create).toHaveBeenLastCalledWith({
    data: expect.objectContaining({ diff: expect.objectContaining({ status: 500 }) }),
  });
});

it("keeps note metadata and computed benefit eligibility behind separate permissions", async () => {
  configure(["employee-records:read", "benefit-enrollments:read"]);
  expect((await getNotes(request("employee-records/notes?employeeId=e-1"))).status).toBe(403);
  expect((await getEligibility(request("employee-records/benefit-eligibility?employeeId=e-1"))).status).toBe(403);
  expect(db.employee.findUnique).not.toHaveBeenCalled();
  expect(db.benefitEligibilityPolicy.findMany).not.toHaveBeenCalled();
});

it("selects and audits employee note metadata without selecting narrative, categories, or revisions", async () => {
  configure(["employee-notes:metadata:read"]);
  const note = {
    id: "note-1",
    noteDate: new Date("2026-11-30"),
    createdAt: new Date("2026-12-01T00:00:00Z"),
    updatedAt: new Date("2026-12-01T00:01:00Z"),
    isArchived: true,
  };
  vi.mocked(db.employee.findUnique).mockResolvedValue({
    privateNotes: [note],
  } as unknown as Awaited<ReturnType<typeof db.employee.findUnique>>);
  const response = await getNotes(request("employee-records/notes?employeeId=e-1&after=note-0"));
  expect(await response.json()).toEqual({
    employeeId: "e-1",
    notes: [{ ...note, noteDate: "2026-11-30", createdAt: note.createdAt.toISOString(), updatedAt: note.updatedAt.toISOString() }],
    nextCursor: null,
  });
  expect(db.employee.findUnique).toHaveBeenCalledWith({
    where: { id: "e-1" },
    select: {
      privateNotes: {
        where: { id: { gt: "note-0" } }, orderBy: { id: "asc" }, take: 51,
        select: { id: true, noteDate: true, createdAt: true, updatedAt: true, isArchived: true },
      },
    },
  });
  expect(db.auditLog.create).toHaveBeenLastCalledWith({
    data: expect.objectContaining({
      action: "hermes.employee-notes:metadata:read", resource: "Employee:e-1",
      diff: expect.objectContaining({ resultCount: 1, status: 200 }),
    }),
  });
});

it("uses Persona eligibility rules and treats overlapping active policies as review required", async () => {
  configure(["benefit-eligibility:read"]);
  vi.mocked(db.employee.findUnique).mockResolvedValue({
    dateOfHire: new Date("2020-01-02"),
    employmentStatus: "ACTIVE",
    eligibilityAssessments: ["MEDICAL", "DENTAL"].map((benefitType) => ({
      benefitType, classification: "ELIGIBLE", serviceDate: null, confirmedAt: new Date("2020-01-02"),
    })),
  } as unknown as Awaited<ReturnType<typeof db.employee.findUnique>>);
  const policy = { id: "policy-1", benefitType: "MEDICAL", rule: "INSURANCE_60_DAYS", effectiveFrom: new Date("2020-01-01"), effectiveTo: null, confirmed: true };
  const dental = { ...policy, id: "policy-2", benefitType: "DENTAL" };
  type PolicyRows = Awaited<ReturnType<typeof db.benefitEligibilityPolicy.findMany>>;
  const policies = vi.mocked(db.benefitEligibilityPolicy.findMany);
  policies.mockResolvedValueOnce([policy] as PolicyRows);
  policies.mockResolvedValueOnce([dental, { ...dental, id: "policy-3" }] as PolicyRows);
  policies.mockResolvedValue([]);

  const response = await getEligibility(request("employee-records/benefit-eligibility?employeeId=e-1"));
  const result = await response.json();
  expect(result.employeeId).toBe("e-1");
  expect(result.asOf).toMatch(/^\d{4}-\d{2}-\d{2}$/);
  expect(result.eligibility).toHaveLength(4);
  expect(result.eligibility[0]).toEqual(expect.objectContaining({
    benefitType: "MEDICAL", state: "ELIGIBLE_TO_APPLY", proposedDate: "2020-04-01",
  }));
  expect(result.eligibility[1]).toEqual(expect.objectContaining({
    benefitType: "DENTAL", state: "REVIEW_REQUIRED",
  }));
  expect(db.benefitEligibilityPolicy.findMany).toHaveBeenCalledWith(expect.objectContaining({ take: 2 }));
  expect(db.auditLog.create).toHaveBeenLastCalledWith({
    data: expect.objectContaining({
      action: "hermes.benefit-eligibility:read", resource: "Employee:e-1",
      diff: expect.objectContaining({ resultCount: 4, status: 200 }),
    }),
  });
});

const deactivationApprovalId = "00000000-0000-4000-8000-000000000017";
const planRevision = new Date("2026-01-01T00:00:00.000Z");

function deactivationRequest(planId = "plan-1") {
  return deactivatePlan(new Request("https://persona.test/api/v1/benefit-plans/deactivate", {
    method: "POST",
    headers: { Authorization: `Bearer ${token}`, "Content-Type": "application/json" },
    body: JSON.stringify({ planId, approvalId: deactivationApprovalId }),
  }));
}

function mockDeactivationTransaction() {
  const tx = {
    benefitPlan: { update: vi.fn().mockResolvedValue({ id: "plan-1" }) },
    hermesOperationApproval: {
      findUnique: vi.fn().mockResolvedValue({
        id: deactivationApprovalId,
        operation: "benefit-plans:deactivate",
        targetId: "plan-1",
        intent: "deactivate",
        expectedUpdatedAt: planRevision,
        approvedById: "approving-admin",
      }),
      updateMany: vi.fn().mockResolvedValue({ count: 1 }),
    },
    auditLog: { create: vi.fn().mockResolvedValue({}) },
  };
  vi.mocked(db.$transaction).mockImplementation(async (run) => run(tx as never));
  return tx;
}

it("requires both a dedicated deactivation scope and an exact one-time plan approval", async () => {
  configure(["benefit-plans:read"]);
  expect((await deactivationRequest()).status).toBe(403);
  expect(db.$transaction).not.toHaveBeenCalled();

  configure(["benefit-plans:deactivate"]);
  const tx = mockDeactivationTransaction();
  expect((await deactivationRequest("different-plan")).status).toBe(409);
  expect(tx.hermesOperationApproval.updateMany).not.toHaveBeenCalled();
  expect(tx.benefitPlan.update).not.toHaveBeenCalled();

  tx.hermesOperationApproval.updateMany.mockResolvedValueOnce({ count: 0 });
  expect((await deactivationRequest()).status).toBe(409);
  expect(tx.benefitPlan.update).not.toHaveBeenCalled();
});

it("deactivates only the approved active plan revision and audits Hermes and the approving human", async () => {
  configure(["benefit-plans:deactivate"]);
  const tx = mockDeactivationTransaction();

  const response = await deactivationRequest();
  expect(response.status).toBe(200);
  expect(await response.json()).toEqual({ planId: "plan-1", isActive: false });
  expect(tx.hermesOperationApproval.updateMany).toHaveBeenCalledWith({
    where: { id: deactivationApprovalId, consumedAt: null, expiresAt: { gt: expect.any(Date) } },
    data: { consumedAt: expect.any(Date) },
  });
  expect(tx.benefitPlan.update).toHaveBeenCalledWith({
    where: { id: "plan-1", isActive: true, updatedAt: planRevision },
    data: { isActive: false },
    select: { id: true },
  });
  expect(tx.auditLog.create).toHaveBeenCalledWith({
    data: {
      actorEmail: "service:hermes",
      action: "hermes.benefit-plans:deactivate",
      resource: "BenefitPlan:plan-1",
      diff: {
        requestId: response.headers.get("x-request-id"),
        credentialId: "people-test",
        approvalId: deactivationApprovalId,
        approvedById: "approving-admin",
        status: 200,
      },
    },
  });
  expect(db.auditLog.create).not.toHaveBeenCalled();
});

it("rejects a stale revision without committing the approval claim or a successful audit", async () => {
  configure(["benefit-plans:deactivate"]);
  const tx = mockDeactivationTransaction();
  const conflict = new Prisma.PrismaClientKnownRequestError("Changed", { clientVersion: "test", code: "P2025" });
  tx.benefitPlan.update.mockRejectedValueOnce(conflict);

  expect((await deactivationRequest()).status).toBe(409);
  await expect(vi.mocked(db.$transaction).mock.results[0].value).rejects.toThrow("The plan changed");
  expect(tx.auditLog.create).not.toHaveBeenCalled();
  expect(db.auditLog.create).toHaveBeenCalledWith({
    data: expect.objectContaining({ diff: expect.objectContaining({ status: 409 }) }),
  });
});
