import { createHash } from "node:crypto";
import { afterEach, beforeEach, expect, it, vi } from "vitest";
import { POST as bulkCreate } from "@/app/api/v1/schedules/bulk/route";
import { POST as bulkDelete } from "@/app/api/v1/schedules/bulk/delete/route";
import { PATCH as templatePatch, POST as templateCreate } from "@/app/api/v1/schedules/templates/route";
import { POST as templateDelete } from "@/app/api/v1/schedules/templates/delete/route";
import { hermesInputDigest } from "@/server/hermes-approval";
import { schedulingApprovals } from "@/server/hermes-approval-registry/scheduling";

const mocks = vi.hoisted(() => ({
  transaction: vi.fn(),
  tx: {
    $executeRaw: vi.fn(),
    $queryRaw: vi.fn(),
    auditLog: { findUnique: vi.fn(), create: vi.fn() },
    employee: { findMany: vi.fn() },
    jobCode: { findUnique: vi.fn() },
    leaveRequest: { findMany: vi.fn() },
    notification: { create: vi.fn() },
    schedule: { findMany: vi.fn(), createMany: vi.fn(), deleteMany: vi.fn(), count: vi.fn() },
    scheduleTemplate: { findUnique: vi.fn(), create: vi.fn(), update: vi.fn(), deleteMany: vi.fn() },
    hermesOperationApproval: { findUnique: vi.fn(), updateMany: vi.fn() },
  },
}));
vi.mock("@/lib/db", () => ({ db: { auditLog: { create: vi.fn() }, $transaction: mocks.transaction } }));
vi.mock("@/lib/rate-limit", () => ({ rateLimited: () => false }));
vi.mock("next/cache", () => ({ revalidatePath: vi.fn() }));

const token = "D".repeat(43);
const sha256 = createHash("sha256").update(token).digest("hex");
const key = "idempotent-request-1";
const approvalId = "11111111-1111-4111-8111-111111111111";
const revision = new Date("2026-11-01T00:00:00Z");

function credentials(scopes: string[]) {
  vi.stubEnv("PERSONA_HERMES_CREDENTIALS", JSON.stringify([
    { id: "bulk-credential", sha256, scopes, expiresAt: "2099-01-01T00:00:00Z" },
  ]));
}

function call(handler: (r: Request) => Promise<Response>, body: unknown, method = "POST", idempotent = true) {
  return handler(new Request("https://persona.test/api/v1/schedules/x", {
    method,
    headers: { Authorization: `Bearer ${token}`, ...(idempotent ? { "Idempotency-Key": key } : {}) },
    body: JSON.stringify(body),
  }));
}

// 2026-11-02 is a Monday; Mon..Tue inclusive.
const bulk = { employeeIds: ["e1", "e2"], from: "2026-11-02", to: "2026-11-03", weekdays: ["mon", "tue"], jobCode: "ops", startTime: "08:00", endTime: "16:00" };
const deleteInput = { employeeIds: ["e1"], from: "2026-11-02", to: "2026-11-03", expectedCount: 2 };

beforeEach(() => {
  vi.resetAllMocks();
  mocks.transaction.mockImplementation((run) => run(mocks.tx));
  mocks.tx.jobCode.findUnique.mockResolvedValue({ isActive: true });
  mocks.tx.employee.findMany.mockResolvedValue([
    { id: "e1", employmentStatus: "ACTIVE" }, { id: "e2", employmentStatus: "ACTIVE" },
  ]);
  mocks.tx.schedule.findMany.mockResolvedValue([]);
  mocks.tx.leaveRequest.findMany.mockResolvedValue([]);
});
afterEach(() => vi.unstubAllEnvs());

it("bulk create enforces scope, key and bounds", async () => {
  credentials(["schedules:read"]);
  expect((await call(bulkCreate, bulk)).status).toBe(403);
  credentials(["schedules:bulk-create"]);
  expect((await call(bulkCreate, bulk, "POST", false)).status).toBe(400);
  expect((await call(bulkCreate, { ...bulk, to: "2026-12-31" })).status).toBe(400);
  expect((await call(bulkCreate, { ...bulk, employeeIds: Array.from({ length: 51 }, (_, i) => `e${i}`) })).status).toBe(400);
  expect((await call(bulkCreate, { ...bulk, templateId: "t1" })).status).toBe(400);
  expect(mocks.transaction).not.toHaveBeenCalled();
});

it("bulk create writes shifts, notifications and the audit receipt in one transaction, then replays", async () => {
  credentials(["schedules:bulk-create"]);
  const response = await call(bulkCreate, bulk);
  expect(response.status).toBe(201);
  const body = await response.json();
  expect(body.created).toBe(4);
  expect(mocks.tx.schedule.createMany).toHaveBeenCalledOnce();
  expect(mocks.tx.notification.create).toHaveBeenCalledTimes(2);
  expect(mocks.tx.auditLog.create).toHaveBeenCalledWith({
    data: expect.objectContaining({ actorEmail: "service:hermes", action: "hermes.schedules:bulk-create" }),
  });

  const { diff } = mocks.tx.auditLog.create.mock.calls[0][0].data;
  mocks.tx.auditLog.findUnique.mockResolvedValue({ diff });
  const replay = await call(bulkCreate, bulk);
  expect(replay.status).toBe(200);
  expect(await replay.json()).toEqual(body);
  expect((await call(bulkCreate, { ...bulk, endTime: "17:00" })).status).toBe(409);
  expect(mocks.tx.schedule.createMany).toHaveBeenCalledOnce();
});

it("bulk create reports conflicts per shift and creates nothing, unless skipping", async () => {
  credentials(["schedules:bulk-create"]);
  mocks.tx.schedule.findMany.mockResolvedValue([
    { id: "s1", employeeId: "e1", date: new Date("2026-11-02"), startTime: "09:00", endTime: "10:00" },
  ]);
  const failed = await call(bulkCreate, bulk);
  expect(failed.status).toBe(409);
  expect((await failed.json()).conflicts).toEqual([{ employeeId: "e1", date: "2026-11-02", existingShiftId: "s1" }]);
  expect(mocks.tx.schedule.createMany).not.toHaveBeenCalled();
  expect(mocks.tx.auditLog.create).not.toHaveBeenCalled();

  const skipped = await call(bulkCreate, { ...bulk, onConflict: "skip" });
  expect(skipped.status).toBe(201);
  expect(await skipped.json()).toMatchObject({ created: 3, skipped: 1 });
});

it("bulk create from a template uses its days and times", async () => {
  credentials(["schedules:bulk-create"]);
  mocks.tx.scheduleTemplate.findUnique.mockResolvedValue({
    isActive: true, jobCode: "OPS", startTime: "22:00", endTime: "06:00",
    sunday: false, monday: true, tuesday: false, wednesday: false, thursday: false, friday: false, saturday: false,
  });
  const response = await call(bulkCreate, { employeeIds: ["e1", "e2"], from: "2026-11-02", to: "2026-11-08", templateId: "t1" });
  expect(await response.json()).toMatchObject({ created: 2 });
  mocks.tx.scheduleTemplate.findUnique.mockResolvedValue({ isActive: false });
  expect((await call(bulkCreate, { employeeIds: ["e1"], from: "2026-11-02", to: "2026-11-08", templateId: "t1" })).status).toBe(422);
});

it("template create and update validate scope and input, and update checks the revision", async () => {
  credentials(["schedules:read"]);
  expect((await call(templateCreate, {})).status).toBe(403);
  credentials(["schedule-templates:create", "schedule-templates:update"]);
  expect((await call(templateCreate, { name: "" })).status).toBe(400);
  mocks.tx.scheduleTemplate.create.mockResolvedValue({ id: "t1", updatedAt: revision });
  const created = await call(templateCreate, { name: "Days", weekdays: ["mon"], startTime: "08:00", endTime: "16:00" });
  expect(created.status).toBe(201);
  expect(mocks.tx.scheduleTemplate.create).toHaveBeenCalledWith(expect.objectContaining({
    data: expect.objectContaining({ hoursPerDay: 8, monday: true, tuesday: false }),
  }));
  const { diff } = mocks.tx.auditLog.create.mock.calls[0][0].data;
  mocks.tx.auditLog.findUnique.mockResolvedValue({ diff });
  expect((await call(templateCreate, { name: "Days", weekdays: ["mon"], startTime: "08:00", endTime: "16:00" })).status).toBe(200);

  expect((await call(templatePatch, { id: "t1", expectedUpdatedAt: revision.toISOString() }, "PATCH", false)).status).toBe(400);
  mocks.tx.scheduleTemplate.findUnique.mockResolvedValue({ updatedAt: new Date("2026-11-02"), startTime: "08:00", endTime: "16:00" });
  expect((await call(templatePatch, { id: "t1", expectedUpdatedAt: revision.toISOString(), isActive: false }, "PATCH", false)).status).toBe(409);
  mocks.tx.scheduleTemplate.findUnique.mockResolvedValue({ updatedAt: revision, startTime: "08:00", endTime: "16:00" });
  mocks.tx.scheduleTemplate.update.mockResolvedValue({ updatedAt: new Date("2026-11-03") });
  expect((await call(templatePatch, { id: "t1", expectedUpdatedAt: revision.toISOString(), isActive: false }, "PATCH", false)).status).toBe(200);
  expect(mocks.tx.auditLog.create).toHaveBeenLastCalledWith({
    data: expect.objectContaining({ action: "hermes.schedule-templates:update", resource: "ScheduleTemplate:t1" }),
  });
});

function approve(operation: string, targetId: string, intent: string, input: unknown, expectedUpdatedAt: Date | null) {
  mocks.tx.hermesOperationApproval.findUnique.mockResolvedValue({
    id: approvalId, operation, targetId, intent, inputDigest: hermesInputDigest(input), expectedUpdatedAt, approvedById: "admin-1",
  });
  mocks.tx.hermesOperationApproval.updateMany.mockResolvedValue({ count: 1 });
}

it("template delete needs scope, a matching approval, and a current revision", async () => {
  const body = { templateId: "t1", approvalId };
  credentials(["schedules:read"]);
  expect((await call(templateDelete, body)).status).toBe(403);
  credentials(["schedule-templates:delete"]);
  expect((await call(templateDelete, { templateId: "t1" })).status).toBe(400);

  approve("schedule-templates:delete", "t1", "delete", { templateId: "other" }, revision);
  mocks.tx.scheduleTemplate.findUnique.mockResolvedValue({ updatedAt: revision, name: "Days" });
  expect((await call(templateDelete, body)).status).toBe(409);

  approve("schedule-templates:delete", "t1", "delete", { templateId: "t1" }, new Date("2026-10-01"));
  expect((await call(templateDelete, body)).status).toBe(409);

  approve("schedule-templates:delete", "t1", "delete", { templateId: "t1" }, revision);
  mocks.tx.scheduleTemplate.deleteMany.mockResolvedValue({ count: 1 });
  expect((await call(templateDelete, body)).status).toBe(200);
  expect(mocks.tx.auditLog.create).toHaveBeenCalledWith({
    data: expect.objectContaining({
      action: "hermes.schedule-templates:delete",
      diff: expect.objectContaining({ approvalId, approvedById: "admin-1" }),
    }),
  });
});

it("bulk delete needs scope, a bound approval and an unchanged shift count", async () => {
  const body = { ...deleteInput, approvalId };
  credentials(["schedules:read"]);
  expect((await call(bulkDelete, body)).status).toBe(403);
  credentials(["schedules:bulk-delete"]);
  expect((await call(bulkDelete, { ...deleteInput, to: "2026-12-31", approvalId })).status).toBe(400);
  expect((await call(bulkDelete, { ...body, extra: 1 })).status).toBe(400);

  approve("schedules:bulk-delete", "bulk", "bulk-delete", { ...deleteInput, expectedCount: 3 }, null);
  mocks.tx.schedule.findMany.mockResolvedValue([{ employeeId: "e1" }, { employeeId: "e1" }]);
  expect((await call(bulkDelete, body)).status).toBe(409);

  approve("schedules:bulk-delete", "bulk", "bulk-delete", deleteInput, null);
  mocks.tx.schedule.findMany.mockResolvedValue([{ employeeId: "e1" }]);
  expect((await call(bulkDelete, body)).status).toBe(409);
  expect(mocks.tx.schedule.deleteMany).not.toHaveBeenCalled();

  mocks.tx.schedule.findMany.mockResolvedValue([
    { employeeId: "e1", date: new Date("2026-11-02"), startTime: "08:00", endTime: "16:00", jobCode: "OPS" },
    { employeeId: "e1", date: new Date("2026-11-03"), startTime: "08:00", endTime: "16:00", jobCode: "OPS" },
  ]);
  mocks.tx.schedule.deleteMany.mockResolvedValue({ count: 2 });
  const ok = await call(bulkDelete, body);
  expect(ok.status).toBe(200);
  expect(await ok.json()).toEqual({ deleted: 2 });
  expect(mocks.tx.notification.create).toHaveBeenCalledOnce();
  expect(mocks.tx.auditLog.create).toHaveBeenCalledWith({
    data: expect.objectContaining({ action: "hermes.schedules:bulk-delete", diff: expect.objectContaining({ approvalId, deleted: 2 }) }),
  });
});

it("approval definitions are eligible only for matching targets", async () => {
  const bulkDef = schedulingApprovals.find((d) => d.operation === "schedules:bulk-delete")!;
  mocks.tx.schedule.count.mockResolvedValue(2);
  expect(await bulkDef.currentRevision(mocks.tx as never, "bulk", deleteInput)).toEqual({ revision: null });
  mocks.tx.schedule.count.mockResolvedValue(1);
  expect(await bulkDef.currentRevision(mocks.tx as never, "bulk", deleteInput)).toBeNull();
  const tplDef = schedulingApprovals.find((d) => d.operation === "schedule-templates:delete")!;
  mocks.tx.scheduleTemplate.findUnique.mockResolvedValue({ updatedAt: revision });
  expect(await tplDef.currentRevision(mocks.tx as never, "t1", { templateId: "t1" })).toEqual({ revision });
  expect(await tplDef.currentRevision(mocks.tx as never, "t2", { templateId: "t1" })).toBeNull();
});
