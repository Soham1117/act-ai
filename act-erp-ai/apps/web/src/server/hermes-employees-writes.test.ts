import { createHash } from "node:crypto";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { hermesInputDigest } from "@/server/hermes-approval";
import { employeesApprovals } from "@/server/hermes-approval-registry/employees";
import { POST as departmentCreate, PATCH as departmentUpdate } from "@/app/api/v1/departments/route";
import { POST as departmentDelete } from "@/app/api/v1/departments/delete/route";
import { POST as jobCodeCreate, PATCH as jobCodeUpdate } from "@/app/api/v1/job-codes/route";
import { POST as jobCodeActivate } from "@/app/api/v1/job-codes/activate/route";
import { POST as jobCodeDeactivate } from "@/app/api/v1/job-codes/deactivate/route";
import { POST as jobCodeDelete } from "@/app/api/v1/job-codes/delete/route";
import { POST as assign } from "@/app/api/v1/job-codes/assignments/route";
import { POST as unassign } from "@/app/api/v1/job-codes/assignments/remove/route";
import { POST as employeeStatus } from "@/app/api/v1/employees/status/route";
import { POST as employeeRole } from "@/app/api/v1/employees/role/route";
import { POST as approveHire } from "@/app/api/v1/employees/approve-hire/route";
import { POST as contractStatus } from "@/app/api/v1/contract-workers/status/route";

const m = vi.hoisted(() => {
  const model = () => ({
    findUnique: vi.fn(), findFirst: vi.fn(), findMany: vi.fn(), create: vi.fn(), update: vi.fn(),
    updateMany: vi.fn(), delete: vi.fn(), count: vi.fn(), upsert: vi.fn(),
  });
  return {
    dbAudit: vi.fn(),
    transaction: vi.fn(),
    tx: {
      $executeRaw: vi.fn(),
      auditLog: { findUnique: vi.fn(), create: vi.fn() },
      hermesOperationApproval: { findUnique: vi.fn(), updateMany: vi.fn() },
      department: model(), jobCode: model(), jobCodeAssignment: model(), employee: model(), user: model(),
      onboardingInvite: model(), contractWorker: model(), scheduleTemplate: model(), contractTimeEntry: model(),
      notification: model(), timeEntry: model(),
    },
  };
});
vi.mock("@/lib/db", () => ({ db: { auditLog: { create: m.dbAudit }, $transaction: m.transaction } }));
vi.mock("@/lib/rate-limit", () => ({ rateLimited: () => false }));
vi.mock("next/cache", () => ({ revalidatePath: vi.fn() }));
vi.mock("server-only", () => ({}));
vi.mock("@/server/time-core", () => ({ closeOpenEntry: vi.fn() }));
vi.mock("@/server/contract-time-core", () => ({ closeOpenContractEntry: vi.fn() }));
vi.mock("@/lib/auth", () => ({}));
vi.mock("@/lib/audit", () => ({ audit: vi.fn() }));

const token = "E".repeat(43);
const sha256 = createHash("sha256").update(token).digest("hex");
const rev = new Date("2026-11-01T12:00:00.000Z");
const approvedById = "7f1c1c2e-1c1c-4c1c-8c1c-1c1c1c1c1c1c";
const approvalId = "0b1c1c2e-1c1c-4c1c-8c1c-1c1c1c1c1c1c";
const key = "idempotency-key-0001";

function credentials(scopes: string[]) {
  vi.stubEnv("PERSONA_HERMES_CREDENTIALS", JSON.stringify([
    { id: "employees-credential", sha256, scopes, expiresAt: "2099-01-01T00:00:00Z" },
  ]));
}

type Handler = (request: Request) => Promise<Response>;
function call(handler: Handler, method: string, body: unknown, headers: Record<string, string> = {}) {
  return handler(new Request("https://persona.test/api/v1/x", {
    method, headers: { Authorization: `Bearer ${token}`, ...headers }, body: JSON.stringify(body),
  }));
}

beforeEach(() => {
  vi.resetAllMocks();
  m.transaction.mockImplementation((run) => run(m.tx));
});
afterEach(() => vi.unstubAllEnvs());

// ---------------------------------------------------------------------------
// Routine, idempotent / optimistic-concurrency writes
// ---------------------------------------------------------------------------
const routine = [
  {
    name: "departments:create", handler: departmentCreate, method: "POST", body: { name: "Operations", code: "ops" }, status: 201, headers: { "Idempotency-Key": key },
    setup: () => m.tx.department.create.mockResolvedValue({ id: "dept-1", updatedAt: rev }),
    written: () => m.tx.department.create, audit: "hermes.departments:create", invalid: { name: "Operations", extra: 1 },
  },
  {
    name: "departments:update", handler: departmentUpdate, method: "PATCH",
    body: { id: "dept-1", expectedUpdatedAt: rev.toISOString(), name: "Ops", code: null }, status: 200, headers: { "Idempotency-Key": key },
    setup: () => {
      m.tx.department.findUnique.mockResolvedValue({ id: "dept-1", name: "Operations", code: null, description: null, updatedAt: rev });
      m.tx.department.update.mockResolvedValue({ updatedAt: new Date() });
    },
    stale: () => m.tx.department.findUnique.mockResolvedValue({ id: "dept-1", name: "Operations", code: null, description: null, updatedAt: new Date(rev.getTime() + 1) }),
    written: () => m.tx.department.update, audit: "hermes.departments:update", invalid: { id: "dept-1", name: "Ops" },
  },
  {
    name: "job-codes:create", handler: jobCodeCreate, method: "POST", body: { code: "pack", title: "Packer" }, status: 201, headers: { "Idempotency-Key": key },
    setup: () => m.tx.jobCode.create.mockResolvedValue({ id: "jc-1", updatedAt: rev }),
    written: () => m.tx.jobCode.create, audit: "hermes.job-codes:create", invalid: { code: "pack", title: "Packer", rate: "99" },
  },
  {
    name: "job-codes:update", handler: jobCodeUpdate, method: "PATCH",
    body: { id: "jc-1", expectedUpdatedAt: rev.toISOString(), code: "pack", title: "Packer II" }, status: 200, headers: { "Idempotency-Key": key },
    setup: () => {
      m.tx.jobCode.findUnique.mockResolvedValue({ id: "jc-1", code: "PACK", title: "Packer", rate: "NA", isActive: true, isDefault: false, updatedAt: rev });
      m.tx.jobCode.update.mockResolvedValue({ updatedAt: new Date() });
    },
    stale: () => m.tx.jobCode.findUnique.mockResolvedValue({ id: "jc-1", code: "PACK", title: "Packer", rate: "NA", isActive: true, isDefault: false, updatedAt: new Date(rev.getTime() + 1) }),
    written: () => m.tx.jobCode.update, audit: "hermes.job-codes:update", invalid: { id: "jc-1", code: "pack", title: "x", isActive: false },
  },
  {
    name: "job-codes:activate", handler: jobCodeActivate, method: "POST", body: { id: "jc-1", expectedUpdatedAt: rev.toISOString() }, status: 200, headers: { "Idempotency-Key": key },
    setup: () => {
      m.tx.jobCode.findUnique.mockResolvedValue({ id: "jc-1", code: "PACK", isActive: false, isDefault: false, updatedAt: rev });
      m.tx.jobCode.update.mockResolvedValue({ updatedAt: new Date() });
    },
    stale: () => m.tx.jobCode.findUnique.mockResolvedValue({ id: "jc-1", code: "PACK", isActive: false, isDefault: false, updatedAt: new Date(rev.getTime() + 1) }),
    written: () => m.tx.jobCode.update, audit: "hermes.job-codes:activate", invalid: { id: "jc-1" },
  },
  {
    name: "job-code-assignments:write", handler: assign, method: "POST", body: { jobCodeId: "jc-1", employeeId: "emp-1", isPrimary: true }, status: 200, headers: { "Idempotency-Key": key },
    setup: () => {
      m.tx.jobCode.findUnique.mockResolvedValue({ code: "PACK" });
      m.tx.employee.findUnique.mockResolvedValue({ id: "emp-1" });
      m.tx.jobCodeAssignment.upsert.mockResolvedValue({ id: "asg-1" });
    },
    written: () => m.tx.jobCodeAssignment.upsert, audit: "hermes.job-code-assignments:write", invalid: { jobCodeId: "jc-1", employeeId: "emp-1", assignedRate: "50" },
  },
];

describe.each(routine)("$name", (op) => {
  it("rejects the wrong scope and invalid input before writing", async () => {
    credentials(["employees:lookup"]);
    expect((await call(op.handler, op.method, op.body, op.headers)).status).toBe(403);
    credentials([op.name]);
    expect((await call(op.handler, op.method, op.invalid, op.headers)).status).toBe(400);
    expect((await call(op.handler, op.method, op.body, {})).status).toBe(400);
    expect(m.transaction).not.toHaveBeenCalled();
  });

  it("writes with the audit row in the same transaction, then replays safely", async () => {
    credentials([op.name]);
    op.setup();
    const response = await call(op.handler, op.method, op.body, op.headers);
    expect(response.status).toBe(op.status);
    expect(op.written()).toHaveBeenCalledTimes(1);
    expect(m.tx.auditLog.create).toHaveBeenCalledWith({
      data: expect.objectContaining({
        actorEmail: "service:hermes", action: op.audit,
        diff: expect.objectContaining({ credentialId: "employees-credential", requestId: response.headers.get("X-Request-Id") }),
      }),
    });
    expect(m.dbAudit).not.toHaveBeenCalled();

    const { id, diff } = m.tx.auditLog.create.mock.calls[0][0].data;
    m.tx.auditLog.findUnique.mockResolvedValue({ diff, resource: "R:1" });
    expect(id).toMatch(/^hermes-/);
    const replay = await call(op.handler, op.method, op.body, op.headers);
    expect(replay.status).toBe(200);
    expect(op.written()).toHaveBeenCalledTimes(1);
    const other = await call(op.handler, op.method, { ...op.body, ...(op.method === "PATCH" ? { title: "Other", name: "Other" } : { isPrimary: false, name: "Other", title: "Other", code: "zzz" }) }, op.headers);
    expect([400, 409]).toContain(other.status);
    expect(m.tx.auditLog.create).toHaveBeenCalledTimes(1);
  });

  if (op.stale) {
    it("answers 409 on a stale revision without writing", async () => {
      credentials([op.name]);
      op.stale();
      expect((await call(op.handler, op.method, op.body, op.headers)).status).toBe(409);
      expect(op.written()).not.toHaveBeenCalled();
      expect(m.tx.auditLog.create).not.toHaveBeenCalled();
    });
  }
});

// ---------------------------------------------------------------------------
// Approval-gated writes
// ---------------------------------------------------------------------------
const baseEmployee = { id: "emp-1", name: "Test Employee", userId: "user-1", employmentStatus: "ACTIVE", terminationDate: null, updatedAt: rev, user: { role: "EMPLOYEE" } };
const gated = [
  {
    name: "departments:delete", handler: departmentDelete, input: { id: "dept-1" }, intent: "delete", target: "dept-1",
    setup: () => {
      m.tx.department.findUnique.mockResolvedValue({ name: "Operations", updatedAt: rev });
      m.tx.employee.count.mockResolvedValue(0);
      m.tx.onboardingInvite.count.mockResolvedValue(0);
    },
    written: () => m.tx.department.delete,
    blocked: () => m.tx.employee.count.mockResolvedValue(2),
  },
  {
    name: "job-codes:deactivate", handler: jobCodeDeactivate, input: { id: "jc-1" }, intent: "deactivate", target: "jc-1",
    setup: () => {
      m.tx.jobCode.findUnique.mockResolvedValue({ id: "jc-1", code: "PACK", isActive: true, isDefault: true, updatedAt: rev });
      m.tx.jobCode.update.mockResolvedValue({ updatedAt: new Date() });
    },
    written: () => m.tx.jobCode.update,
  },
  {
    name: "job-codes:delete", handler: jobCodeDelete, input: { id: "jc-1" }, intent: "delete", target: "jc-1",
    setup: () => {
      m.tx.jobCode.findUnique.mockResolvedValue({ code: "PACK", updatedAt: rev });
      for (const counter of [m.tx.jobCodeAssignment, m.tx.employee, m.tx.contractWorker, m.tx.scheduleTemplate]) counter.count.mockResolvedValue(0);
    },
    written: () => m.tx.jobCode.delete,
    blocked: () => m.tx.jobCodeAssignment.count.mockResolvedValue(1),
  },
  {
    name: "job-code-assignments:remove", handler: unassign, input: { assignmentId: "asg-1" }, intent: "remove", target: "asg-1",
    setup: () => m.tx.jobCodeAssignment.findUnique.mockResolvedValue({ jobCodeId: "jc-1", employeeId: "emp-1", jobCode: { code: "PACK" } }),
    written: () => m.tx.jobCodeAssignment.delete,
  },
  {
    name: "employee-status:change", handler: employeeStatus, input: { employeeId: "emp-1", status: "TERMINATED", terminationDate: "2026-11-01", reason: "Resigned" }, intent: "status", target: "emp-1",
    setup: () => m.tx.employee.findUnique.mockResolvedValue(baseEmployee),
    written: () => m.tx.user.update,
  },
  {
    name: "employee-role:change", handler: employeeRole, input: { employeeId: "emp-1", role: "ADMIN" }, intent: "role", target: "emp-1",
    setup: () => {
      m.tx.employee.findUnique.mockResolvedValue(baseEmployee);
      m.tx.user.findUnique.mockResolvedValue({ role: "EMPLOYEE" });
    },
    written: () => m.tx.user.update,
  },
  {
    name: "employee-hire:approve", handler: approveHire, input: { employeeId: "emp-1" }, intent: "approve-hire", target: "emp-1",
    setup: () => {
      m.tx.employee.findUnique.mockResolvedValue({ updatedAt: rev });
      m.tx.employee.updateMany.mockResolvedValue({ count: 1 });
    },
    written: () => m.tx.employee.updateMany,
  },
  {
    name: "contract-worker-status:change", handler: contractStatus, input: { workerId: "cw-1", status: "INACTIVE" }, intent: "status", target: "cw-1",
    setup: () => {
      m.tx.contractWorker.findUnique.mockResolvedValue({ id: "cw-1", workerId: "CW-0001", status: "ACTIVE", startDate: new Date("2026-01-01"), updatedAt: rev });
      m.tx.contractTimeEntry.findMany.mockResolvedValue([]);
    },
    written: () => m.tx.contractWorker.update,
  },
];

function grant(op: (typeof gated)[number], overrides: Record<string, unknown> = {}) {
  m.tx.hermesOperationApproval.findUnique.mockResolvedValue({
    id: approvalId, operation: op.name, targetId: op.target, intent: op.intent,
    inputDigest: hermesInputDigest(op.input), expectedUpdatedAt: rev, approvedById, ...overrides,
  });
  m.tx.hermesOperationApproval.updateMany.mockResolvedValue({ count: 1 });
}

describe.each(gated)("$name (approval-gated)", (op) => {
  const body = () => ({ ...op.input, approvalId });

  it("is registered with an approval definition bound to its own scope", () => {
    expect(employeesApprovals.find((d) => d.operation === op.name)?.intent).toBe(op.intent);
  });

  it("rejects the wrong scope and invalid input", async () => {
    credentials(["employees:lookup"]);
    expect((await call(op.handler, "POST", body())).status).toBe(403);
    credentials([op.name]);
    expect((await call(op.handler, "POST", op.input)).status).toBe(400);
    expect((await call(op.handler, "POST", { ...body(), unexpected: true })).status).toBe(400);
    expect(m.transaction).not.toHaveBeenCalled();
  });

  it("answers 409 when the approval is bound to a different input or already consumed", async () => {
    credentials([op.name]);
    op.setup();
    grant(op, { inputDigest: hermesInputDigest({ ...op.input, other: true }) });
    expect((await call(op.handler, "POST", body())).status).toBe(409);
    grant(op);
    m.tx.hermesOperationApproval.updateMany.mockResolvedValue({ count: 0 });
    expect((await call(op.handler, "POST", body())).status).toBe(409);
    expect(op.written()).not.toHaveBeenCalled();
    expect(m.tx.auditLog.create).not.toHaveBeenCalled();
  });

  if (op.name !== "job-code-assignments:remove") {
    it("answers 409 when the record changed after approval", async () => {
      credentials([op.name]);
      op.setup();
      grant(op, { expectedUpdatedAt: new Date(rev.getTime() - 1000) });
      expect((await call(op.handler, "POST", body())).status).toBe(409);
      expect(op.written()).not.toHaveBeenCalled();
      expect(m.tx.auditLog.create).not.toHaveBeenCalled();
    });
  }

  if (op.blocked) {
    it("keeps the business-rule blockers", async () => {
      credentials([op.name]);
      op.setup();
      op.blocked();
      grant(op);
      expect((await call(op.handler, "POST", body())).status).toBe(409);
      expect(op.written()).not.toHaveBeenCalled();
    });
  }

  it("applies the change and writes the audit row in the transaction", async () => {
    credentials([op.name]);
    op.setup();
    grant(op);
    const response = await call(op.handler, "POST", body());
    expect(response.status).toBe(200);
    expect(op.written()).toHaveBeenCalled();
    expect(m.tx.hermesOperationApproval.updateMany).toHaveBeenCalledTimes(1);
    expect(m.tx.auditLog.create).toHaveBeenCalledTimes(1);
    expect(m.tx.auditLog.create).toHaveBeenCalledWith({
      data: expect.objectContaining({
        actorEmail: "service:hermes", action: `hermes.${op.name}`,
        diff: expect.objectContaining({ approvalId, approvedById, status: 200, requestId: response.headers.get("X-Request-Id") }),
      }),
    });
    expect(m.dbAudit).not.toHaveBeenCalled();
    expect(JSON.stringify(await response.json())).not.toMatch(/rate|ssn|password/i);
  });
});

it("sends the same notifications the UI sends for terminations and role changes", async () => {
  credentials(["employee-status:change", "employee-role:change"]);
  const [status, role] = [gated[4], gated[5]];
  status.setup();
  grant(status);
  await call(status.handler, "POST", { ...status.input, approvalId });
  expect(m.tx.notification.create).toHaveBeenCalledWith({
    data: expect.objectContaining({ title: "Your employment has ended", priority: "HIGH", recipients: { create: { employeeId: "emp-1" } } }),
  });
  expect(m.tx.user.update).toHaveBeenCalledWith({ where: { id: "user-1" }, data: { tokenVersion: { increment: 1 } } });
  vi.clearAllMocks();
  m.transaction.mockImplementation((run) => run(m.tx));
  role.setup();
  grant(role);
  await call(role.handler, "POST", { ...role.input, approvalId });
  expect(m.tx.notification.create).toHaveBeenCalledWith({ data: expect.objectContaining({ title: "You are now an admin" }) });
});
