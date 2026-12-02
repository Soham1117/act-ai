import { createHash } from "node:crypto";
import { afterEach, beforeEach, expect, it, vi } from "vitest";
import { POST } from "@/app/api/v1/schedules/route";

const mocks = vi.hoisted(() => ({
  dbAudit: vi.fn(),
  transaction: vi.fn(),
  revalidatePath: vi.fn(),
  tx: {
    $executeRaw: vi.fn(),
    $queryRaw: vi.fn(),
    auditLog: { findUnique: vi.fn(), create: vi.fn() },
    employee: { findUnique: vi.fn() },
    jobCode: { findUnique: vi.fn() },
    leaveRequest: { findMany: vi.fn() },
    notification: { create: vi.fn() },
    schedule: { findMany: vi.fn(), create: vi.fn() },
  },
}));
vi.mock("@/lib/db", () => ({
  db: { auditLog: { create: mocks.dbAudit }, $transaction: mocks.transaction },
}));
vi.mock("@/lib/rate-limit", () => ({ rateLimited: () => false }));
vi.mock("next/cache", () => ({ revalidatePath: mocks.revalidatePath }));

const token = "C".repeat(43);
const sha256 = createHash("sha256").update(token).digest("hex");
const shift = { employeeId: "employee-1", date: "2026-11-27", jobCode: "OPS", startTime: "22:00", endTime: "06:00" };

function credentials(scopes: string[]) {
  vi.stubEnv("PERSONA_HERMES_CREDENTIALS", JSON.stringify([
    { id: "schedule-credential", sha256, scopes, expiresAt: "2099-01-01T00:00:00Z" },
  ]));
}

function post(data: Record<string, unknown> = shift, key = "idempotent-request-1") {
  return POST(new Request("https://persona.test/api/v1/schedules", {
    method: "POST",
    headers: { Authorization: `Bearer ${token}`, "Idempotency-Key": key },
    body: JSON.stringify(data),
  }));
}

beforeEach(() => {
  vi.resetAllMocks();
  credentials(["schedules:create"]);
  mocks.transaction.mockImplementation((run) => run(mocks.tx));
  mocks.tx.jobCode.findUnique.mockResolvedValue({ isActive: true });
  mocks.tx.employee.findUnique.mockResolvedValue({ id: "employee-1", name: "Test Employee", employmentStatus: "ACTIVE" });
  mocks.tx.schedule.findMany.mockResolvedValue([]);
  mocks.tx.leaveRequest.findMany.mockResolvedValue([]);
  mocks.tx.schedule.create.mockResolvedValue({ ...shift, id: "shift-1", date: new Date(shift.date) });
});
afterEach(() => vi.unstubAllEnvs());

it("requires a separate write scope and a valid idempotency key", async () => {
  expect((await post(shift, "")).status).toBe(400);
  expect((await post({ ...shift, notes: "Free text isn't accepted" })).status).toBe(400);
  credentials(["schedules:read"]);
  expect((await post()).status).toBe(403);
  expect(mocks.transaction).not.toHaveBeenCalled();
});

it("creates a shift, in-app notification and attributed audit in one transaction, then replays safely", async () => {
  const response = await post({ ...shift, jobCode: "ops" });
  expect(response.status).toBe(201);
  expect(await response.json()).toEqual({ id: "shift-1", approvedLeaveOverlap: false });
  expect(mocks.tx.$executeRaw).toHaveBeenCalledTimes(1);
  expect(mocks.tx.$queryRaw).toHaveBeenCalledTimes(1);
  expect(mocks.tx.schedule.create).toHaveBeenCalledTimes(1);
  expect(mocks.tx.notification.create).toHaveBeenCalledWith({
    data: expect.objectContaining({
      title: "New shift scheduled", type: "SCHEDULE", recipients: { create: { employeeId: "employee-1" } },
    }),
  });
  expect(mocks.tx.auditLog.create).toHaveBeenCalledWith({
    data: expect.objectContaining({
      actorEmail: "service:hermes", action: "hermes.schedules:create", resource: "Schedule:shift-1",
      diff: expect.objectContaining({
        employeeId: "employee-1", jobCode: "OPS", credentialId: "schedule-credential",
        requestId: response.headers.get("X-Request-Id"), status: 201,
      }),
    }),
  });
  expect(mocks.dbAudit).not.toHaveBeenCalled();
  expect(mocks.revalidatePath).toHaveBeenCalledTimes(2);

  const { diff } = mocks.tx.auditLog.create.mock.calls[0][0].data;
  mocks.tx.auditLog.findUnique.mockResolvedValue({ diff });
  const replay = await post();
  expect(replay.status).toBe(200);
  expect(await replay.json()).toEqual({ id: "shift-1", approvedLeaveOverlap: false });
  expect((await post({ ...shift, startTime: "21:00" })).status).toBe(409);
  expect(mocks.tx.schedule.create).toHaveBeenCalledTimes(1);
  expect(mocks.tx.notification.create).toHaveBeenCalledTimes(1);
  expect(mocks.tx.auditLog.create).toHaveBeenCalledTimes(1);
});

it("shares cross-midnight overlap validation and leaves the entry unchanged on conflict", async () => {
  mocks.tx.schedule.findMany.mockResolvedValue([{
    id: "existing", employeeId: shift.employeeId, date: new Date("2026-11-28"),
    startTime: "05:00", endTime: "07:00",
  }]);
  expect((await post()).status).toBe(409);
  expect(mocks.tx.schedule.create).not.toHaveBeenCalled();
  expect(mocks.tx.notification.create).not.toHaveBeenCalled();
  expect(mocks.tx.auditLog.create).not.toHaveBeenCalled();
});

it("does not return success if the transactional notification fails", async () => {
  mocks.tx.notification.create.mockRejectedValue(new Error("notification write failed"));
  expect((await post()).status).toBe(500);
  expect(mocks.transaction).toHaveBeenCalledOnce();
  expect(mocks.tx.auditLog.create).not.toHaveBeenCalled();
  expect(mocks.revalidatePath).not.toHaveBeenCalled();
});
