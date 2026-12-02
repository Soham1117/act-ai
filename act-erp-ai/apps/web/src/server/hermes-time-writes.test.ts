import { createHash } from "node:crypto";
import { afterEach, beforeEach, expect, it, vi } from "vitest";
import { POST as edit } from "@/app/api/v1/time-entries/corrections/edit/route";
import { POST as create } from "@/app/api/v1/time-entries/corrections/create/route";
import { POST as remove } from "@/app/api/v1/time-entries/corrections/delete/route";
import { POST as reopen } from "@/app/api/v1/time-entries/corrections/reopen/route";
import { POST as force } from "@/app/api/v1/time-entries/corrections/force-clock-out/route";
import { POST as bulkApprove } from "@/app/api/v1/time-entries/approvals/bulk-approve/route";
import { POST as bulkReject } from "@/app/api/v1/time-entries/approvals/bulk-reject/route";
import { POST as reApprove } from "@/app/api/v1/time-entries/approvals/re-approve/route";
import { POST as reReject } from "@/app/api/v1/time-entries/approvals/re-reject/route";
import { POST as massHours } from "@/app/api/v1/time-entries/mass-hours/commit/route";
import { hermesInputDigest } from "@/server/hermes-approval";
import { timeApprovals } from "@/server/hermes-approval-registry/time";

const hermesApprovalDefinition = (operation: string) => timeApprovals.find((d) => d.operation === operation);

const mocks = vi.hoisted(() => ({
  dbAudit: vi.fn(),
  transaction: vi.fn(),
  revalidatePath: vi.fn(),
  tx: {
    $executeRaw: vi.fn(),
    $queryRaw: vi.fn(),
    auditLog: { create: vi.fn() },
    notification: { create: vi.fn() },
    hermesOperationApproval: { findUnique: vi.fn(), updateMany: vi.fn() },
    user: { findUnique: vi.fn() },
    payrollCalendar: { findFirst: vi.fn() },
    timeEntry: { findUnique: vi.fn(), findMany: vi.fn(), delete: vi.fn(), updateManyAndReturn: vi.fn() },
    employee: { findUnique: vi.fn(), findMany: vi.fn(), count: vi.fn() },
    jobCode: { findFirst: vi.fn(), findUnique: vi.fn() },
  },
}));
vi.mock("@/lib/db", () => ({
  db: { auditLog: { create: mocks.dbAudit }, $transaction: mocks.transaction },
}));
vi.mock("@/lib/rate-limit", () => ({ rateLimited: () => false }));
vi.mock("next/cache", () => ({ revalidatePath: mocks.revalidatePath }));
vi.mock("@/lib/audit", () => ({ audit: vi.fn() }));
vi.mock("@/lib/notify", () => ({ notifyEmployees: vi.fn(), notifyAdmins: vi.fn() }));
vi.mock("@/server/lunch", () => ({ applyDailyLunch: vi.fn() }));

const token = "D".repeat(43);
const sha256 = createHash("sha256").update(token).digest("hex");
const approvalId = "8b3c2f0e-6f5a-4a67-9d3e-2f0f3a6a4c11";
const approverId = "5d5b6f9c-1e6a-4c2c-8d51-0c5a8a1c1111";
const updatedAt = new Date("2026-11-25T18:00:00Z");
const entryRow = { id: "t1", employeeId: "e1", date: new Date("2026-11-25"), jobCode: "OPS", updatedAt };

const local = { clockIn: "2026-11-25T08:00", clockOut: "2026-11-25T16:00" };
const cases: Array<{ name: string; scope: string; route: (r: Request) => Promise<Response>; body: Record<string, unknown>; target: string; intent: string }> = [
  { name: "edit", scope: "time-corrections:edit", route: edit, intent: "edit", target: "t1", body: { timeEntryId: "t1", ...local, jobCode: "OPS", reason: "Fix times" } },
  { name: "create", scope: "time-corrections:create", route: create, intent: "create", target: "e1", body: { employeeId: "e1", ...local, jobCode: "OPS", reason: "Missed shift" } },
  { name: "delete", scope: "time-corrections:delete", route: remove, intent: "delete", target: "t1", body: { timeEntryId: "t1", reason: "Duplicate" } },
  { name: "reopen", scope: "time-corrections:reopen", route: reopen, intent: "reopen", target: "t1", body: { timeEntryId: "t1", reason: "Clocked out early" } },
  { name: "force clock-out", scope: "time-corrections:force-clock-out", route: force, intent: "force-clock-out", target: "t1", body: { timeEntryId: "t1", clockOut: "2026-11-25T16:00", reason: "Forgot" } },
  { name: "bulk approve", scope: "time-approvals:bulk-approve", route: bulkApprove, intent: "bulk-approve", target: "t1", body: { entries: [{ id: "t1", rev: updatedAt.getTime() }] } },
  { name: "bulk reject", scope: "time-approvals:bulk-reject", route: bulkReject, intent: "bulk-reject", target: "t1", body: { entries: [{ id: "t1", rev: updatedAt.getTime() }], notes: "Wrong job" } },
  { name: "re-approve", scope: "time-approvals:re-approve", route: reApprove, intent: "re-approve", target: "t1", body: { timeEntryId: "t1" } },
  { name: "re-reject", scope: "time-approvals:re-reject", route: reReject, intent: "re-reject", target: "t1", body: { timeEntryId: "t1", notes: "Not worked" } },
  { name: "mass hours", scope: "mass-hours:commit", route: massHours, intent: "commit", target: "e1", body: { employeeIds: ["e1"], date: "2026-11-25", clockInTime: "08:00", clockOutTime: "16:00", jobCode: "OPS", breakMin: 0, reason: "Event" } },
];

function credentials(scopes: string[]) {
  vi.stubEnv("PERSONA_HERMES_CREDENTIALS", JSON.stringify([
    { id: "time-credential", sha256, scopes, expiresAt: "2099-01-01T00:00:00Z" },
  ]));
}

function call(route: (r: Request) => Promise<Response>, body: unknown) {
  return route(new Request("https://persona.test/api/v1/x", {
    method: "POST", headers: { Authorization: `Bearer ${token}` }, body: JSON.stringify(body),
  }));
}

function approve(c: { scope: string; intent: string; target: string; body: Record<string, unknown> }, over: Record<string, unknown> = {}) {
  mocks.tx.hermesOperationApproval.findUnique.mockResolvedValue({
    id: approvalId, operation: c.scope, targetId: c.target, intent: c.intent,
    inputDigest: hermesInputDigest(c.body), approvedById: approverId, expectedUpdatedAt: updatedAt, reason: null, ...over,
  });
}

beforeEach(() => {
  vi.resetAllMocks();
  credentials(cases.map((c) => c.scope));
  mocks.transaction.mockImplementation((run) => run(mocks.tx));
  mocks.tx.hermesOperationApproval.updateMany.mockResolvedValue({ count: 1 });
  mocks.tx.user.findUnique.mockResolvedValue({ id: approverId, role: "ADMIN", employee: { id: "admin-emp", employmentStatus: "ACTIVE" } });
  mocks.tx.payrollCalendar.findFirst.mockResolvedValue(null);
  mocks.tx.timeEntry.findUnique.mockResolvedValue(entryRow);
  mocks.tx.timeEntry.findMany.mockResolvedValue([{ ...entryRow }]);
  mocks.tx.jobCode.findFirst.mockResolvedValue({ code: "OPS" });
  mocks.tx.employee.findMany.mockResolvedValue([{ id: "e1", employmentStatus: "ACTIVE" }]);
  mocks.tx.employee.findUnique.mockResolvedValue({ id: "e1" });
});
afterEach(() => vi.unstubAllEnvs());

for (const c of cases) {
  it(`${c.name}: wrong scope is 403, invalid input is 400, and no transaction runs`, async () => {
    credentials(["time-entries:read"]);
    expect((await call(c.route, { ...c.body, approvalId })).status).toBe(403);
    credentials([c.scope]);
    expect((await call(c.route, { ...c.body, approvalId, extra: 1 })).status).toBe(400);
    expect((await call(c.route, { ...c.body, approvalId: "nope" })).status).toBe(400);
    expect(mocks.transaction).not.toHaveBeenCalled();
  });

  it(`${c.name}: an approval for a different input is refused with 409 and nothing is consumed`, async () => {
    approve(c, { inputDigest: hermesInputDigest({ ...c.body, reason: "different" }) });
    const response = await call(c.route, { ...c.body, approvalId });
    expect(response.status).toBe(409);
    expect(mocks.tx.hermesOperationApproval.updateMany).not.toHaveBeenCalled();
    expect(mocks.tx.auditLog.create).not.toHaveBeenCalled();
  });
}

for (const c of cases.filter((x) => !["create", "mass hours", "bulk approve", "bulk reject"].includes(x.name))) {
  it(`${c.name}: a stale entry revision is a 409 with no audit`, async () => {
    approve(c, { expectedUpdatedAt: new Date("2026-11-25T17:00:00Z") });
    expect((await call(c.route, { ...c.body, approvalId })).status).toBe(409);
    expect(mocks.tx.auditLog.create).not.toHaveBeenCalled();
  });

  it(`${c.name}: a closed pay period is a 409`, async () => {
    approve(c);
    mocks.tx.payrollCalendar.findFirst.mockResolvedValue({ title: "Payroll", payPeriodStart: new Date("2026-11-16"), payPeriodEnd: new Date("2026-11-29") });
    const response = await call(c.route, { ...c.body, approvalId });
    expect(response.status).toBe(409);
    expect((await response.json()).error).toContain("closed pay period");
  });
}

it("delete: removes the entry, notifies the employee and writes the audit row in the transaction", async () => {
  const c = cases.find((x) => x.name === "delete")!;
  approve(c);
  mocks.tx.timeEntry.findUnique.mockResolvedValue({ ...entryRow, source: "MANUAL", breaks: [], clockIn: new Date(), clockOut: null, timesheetNotes: null, status: "COMPLETED", approvalStatus: "PENDING", totalBreakMin: 0, totalWorkMin: 0, autoClosed: false });
  const response = await call(c.route, { ...c.body, approvalId });
  expect(response.status).toBe(200);
  expect(await response.json()).toEqual({ timeEntryId: "t1", deleted: true });
  expect(mocks.tx.timeEntry.delete).toHaveBeenCalledWith({ where: { id: "t1" } });
  expect(mocks.tx.notification.create).toHaveBeenCalledWith({ data: expect.objectContaining({ title: "An admin removed a time entry", recipients: { create: { employeeId: "e1" } } }) });
  expect(mocks.tx.auditLog.create).toHaveBeenCalledWith({
    data: expect.objectContaining({
      actorEmail: "service:hermes", action: "hermes.time-corrections:delete", resource: "TimeEntry:t1",
      diff: expect.objectContaining({ approvalId, approvedById: approverId, credentialId: "time-credential", status: 200, reason: "Duplicate" }),
    }),
  });
  expect(mocks.dbAudit).not.toHaveBeenCalled();
});

it("bulk approve: decides every listed entry at its approved revision, with one audit row", async () => {
  const c = cases.find((x) => x.name === "bulk approve")!;
  approve(c);
  mocks.tx.timeEntry.updateManyAndReturn.mockResolvedValue([{ id: "t1", employeeId: "e1", date: entryRow.date, totalWorkMin: 480 }]);
  const response = await call(c.route, { ...c.body, approvalId });
  expect(response.status).toBe(200);
  expect(mocks.tx.timeEntry.updateManyAndReturn).toHaveBeenCalledWith(expect.objectContaining({
    where: expect.objectContaining({ id: "t1", updatedAt, approvalStatus: "PENDING" }),
  }));
  expect(mocks.tx.auditLog.create).toHaveBeenCalledTimes(1);
  expect(mocks.tx.auditLog.create.mock.calls[0][0].data).toMatchObject({ action: "hermes.time-approvals:bulk-approve", resource: "TimeEntry:bulk" });
});

it("bulk approve: a changed entry revision refuses the whole batch", async () => {
  const c = cases.find((x) => x.name === "bulk approve")!;
  const body = { entries: [{ id: "t1", rev: updatedAt.getTime() - 1 }] };
  approve({ ...c, body });
  expect((await call(c.route, { ...body, approvalId })).status).toBe(409);
  expect(mocks.tx.timeEntry.updateManyAndReturn).not.toHaveBeenCalled();
});

it("re-reject: swaps the opposite decision and notifies the employee", async () => {
  const c = cases.find((x) => x.name === "re-reject")!;
  approve(c);
  mocks.tx.timeEntry.updateManyAndReturn.mockResolvedValue([{ id: "t1", employeeId: "e1", date: entryRow.date, totalWorkMin: 480, approvalStatus: "REJECTED" }]);
  const response = await call(c.route, { ...c.body, approvalId });
  expect(response.status).toBe(200);
  expect(mocks.tx.timeEntry.updateManyAndReturn).toHaveBeenCalledWith(expect.objectContaining({
    where: expect.objectContaining({ approvalStatus: "APPROVED", status: "APPROVED" }),
  }));
  expect(mocks.tx.notification.create).toHaveBeenCalled();
  expect(mocks.tx.auditLog.create).toHaveBeenCalledTimes(1);
});

it("approval requests: bulk eligibility binds to listed IDs, revisions and the first-entry target", async () => {
  const definition = hermesApprovalDefinition("time-approvals:bulk-approve")!;
  const pending = { ...entryRow, status: "COMPLETED", approvalStatus: "PENDING", clockOut: new Date() };
  mocks.tx.timeEntry.findMany.mockResolvedValue([pending]);
  const input = { entries: [{ id: "t1", rev: updatedAt.getTime() }] };
  expect(await definition.currentRevision(mocks.tx as never, "t1", input)).toEqual({ revision: null });
  expect(await definition.currentRevision(mocks.tx as never, "other", input)).toBeNull();
  expect(await definition.currentRevision(mocks.tx as never, "t1", { entries: [{ id: "t1", rev: 1 }] })).toBeNull();
  mocks.tx.payrollCalendar.findFirst.mockResolvedValue({ id: "closed" });
  expect(await definition.currentRevision(mocks.tx as never, "t1", input)).toBeNull();
});

it("approval requests: an edit is eligible only for an existing entry outside a closed period", async () => {
  const definition = hermesApprovalDefinition("time-corrections:edit")!;
  const input = { timeEntryId: "t1", ...local, jobCode: "OPS", reason: "Fix times" };
  mocks.tx.timeEntry.findUnique.mockResolvedValue({ ...entryRow, status: "COMPLETED", approvalStatus: "PENDING", clockOut: new Date() });
  expect(await definition.currentRevision(mocks.tx as never, "t1", input)).toEqual({ revision: updatedAt });
  mocks.tx.payrollCalendar.findFirst.mockResolvedValue({ id: "closed" });
  expect(await definition.currentRevision(mocks.tx as never, "t1", input)).toBeNull();
});
