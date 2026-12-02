import { createHash } from "node:crypto";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { POST as send, GET as listNotifications } from "@/app/api/v1/notifications/route";
import { POST as broadcast } from "@/app/api/v1/notifications/broadcast/route";
import { POST as policy, GET as readPolicy } from "@/app/api/v1/watch-rules/policy/route";
import { GET as listProposals } from "@/app/api/v1/watch-proposals/route";
import { GET as listAudit } from "@/app/api/v1/audit-events/route";
import { GET as settings } from "@/app/api/v1/settings/route";
import { hermesInputDigest } from "@/server/hermes-approval";

const mocks = vi.hoisted(() => ({
  dbAudit: vi.fn(), transaction: vi.fn(), revalidatePath: vi.fn(),
  tx: {
    $executeRaw: vi.fn(),
    auditLog: { findUnique: vi.fn(), create: vi.fn() },
    employee: { findMany: vi.fn() },
    notification: { create: vi.fn() },
    hermesOperationApproval: { findUnique: vi.fn(), updateMany: vi.fn() },
    watchRuleConfig: { findUnique: vi.fn(), updateMany: vi.fn(), create: vi.fn() },
  },
  notificationFind: vi.fn(), proposalFind: vi.fn(), auditFind: vi.fn(), policyFind: vi.fn(),
}));
vi.mock("@/lib/db", () => ({
  db: {
    auditLog: { create: mocks.dbAudit, findMany: mocks.auditFind, count: vi.fn().mockResolvedValue(3) },
    $transaction: mocks.transaction,
    notification: { findMany: mocks.notificationFind },
    watchProposal: { findMany: mocks.proposalFind },
    watchRuleConfig: { findUnique: mocks.policyFind },
    employee: { count: vi.fn().mockResolvedValue(5) },
    kioskSession: { count: vi.fn().mockResolvedValue(1) },
  },
}));
vi.mock("@/lib/rate-limit", () => ({ rateLimited: () => false }));
vi.mock("next/cache", () => ({ revalidatePath: mocks.revalidatePath }));

const token = "D".repeat(43);
const sha256 = createHash("sha256").update(token).digest("hex");
const approvalId = "11111111-1111-4111-8111-111111111111";
const note = { type: "ANNOUNCEMENT", title: "Holiday", message: "Closed Friday.", priority: "MEDIUM" };

function credentials(scopes: string[]) {
  vi.stubEnv("PERSONA_HERMES_CREDENTIALS", JSON.stringify([{ id: "admin-credential", sha256, scopes, expiresAt: "2099-01-01T00:00:00Z" }]));
}
function call(handler: (r: Request) => Promise<Response>, body: unknown, headers: Record<string, string> = {}) {
  return handler(new Request("https://persona.test/api/v1/x", {
    method: "POST", headers: { Authorization: `Bearer ${token}`, ...headers }, body: JSON.stringify(body),
  }));
}
function get(handler: (r: Request) => Promise<Response>, query = "") {
  return handler(new Request(`https://persona.test/api/v1/x${query}`, { headers: { Authorization: `Bearer ${token}` } }));
}
function approve(operation: string, targetId: string, intent: string, input: unknown, expectedUpdatedAt: Date | null = null) {
  mocks.tx.hermesOperationApproval.findUnique.mockResolvedValue({
    id: approvalId, operation, targetId, intent, inputDigest: hermesInputDigest(input), expectedUpdatedAt, approvedById: "admin-1",
  });
}

beforeEach(() => {
  vi.resetAllMocks();
  mocks.transaction.mockImplementation((run) => run(mocks.tx));
  mocks.tx.hermesOperationApproval.updateMany.mockResolvedValue({ count: 1 });
  mocks.tx.notification.create.mockResolvedValue({ id: "note-1" });
});
afterEach(() => vi.unstubAllEnvs());

describe("notifications:send", () => {
  const body = { ...note, employeeIds: ["emp-1"] };
  const key = { "Idempotency-Key": "idempotent-request-1" };
  beforeEach(() => {
    credentials(["notifications:send"]);
    mocks.tx.employee.findMany.mockResolvedValue([{ id: "emp-1" }]);
  });

  it("rejects the wrong scope, bad input and a missing key", async () => {
    credentials(["notifications:read"]);
    expect((await call(send, body, key)).status).toBe(403);
    credentials(["notifications:send"]);
    expect((await call(send, { ...body, employeeIds: [] }, key)).status).toBe(400);
    expect((await call(send, { ...body, extra: 1 }, key)).status).toBe(400);
    expect((await call(send, { ...body, link: "http://insecure.test" }, key)).status).toBe(400);
    expect((await call(send, body)).status).toBe(400);
  });

  it("creates the notification and audit row in the transaction, and rejects inactive recipients", async () => {
    mocks.tx.auditLog.findUnique.mockResolvedValue(null);
    const response = await call(send, body, key);
    expect(response.status).toBe(201);
    expect(mocks.tx.notification.create).toHaveBeenCalledOnce();
    expect(mocks.tx.auditLog.create.mock.calls[0][0].data).toMatchObject({ action: "hermes.notifications:send", actorEmail: "service:hermes" });
    expect(mocks.dbAudit).not.toHaveBeenCalled();

    mocks.tx.employee.findMany.mockResolvedValue([]);
    expect((await call(send, body, key)).status).toBe(422);
  });

  it("replays the first result and rejects a key reused with a different payload", async () => {
    mocks.tx.auditLog.findUnique.mockResolvedValue(null);
    await call(send, body, key);
    const receipt = mocks.tx.auditLog.create.mock.calls[0][0].data;
    mocks.tx.auditLog.create.mockClear();
    mocks.tx.notification.create.mockClear();
    mocks.tx.auditLog.findUnique.mockResolvedValue({ diff: receipt.diff });
    const replay = await call(send, body, key);
    expect(replay.status).toBe(200);
    expect(mocks.tx.notification.create).not.toHaveBeenCalled();
    expect((await call(send, { ...body, title: "Different" }, key)).status).toBe(409);
  });
});

describe("notifications:broadcast", () => {
  beforeEach(() => {
    credentials(["notifications:broadcast"]);
    mocks.tx.employee.findMany.mockResolvedValue([{ id: "a" }, { id: "b" }]);
  });

  it("rejects the wrong scope and invalid input", async () => {
    credentials(["notifications:send"]);
    expect((await call(broadcast, { ...note, approvalId })).status).toBe(403);
    credentials(["notifications:broadcast"]);
    expect((await call(broadcast, note)).status).toBe(400);
    expect((await call(broadcast, { ...note, approvalId, employeeIds: ["a"] })).status).toBe(400);
  });

  it("requires an approval bound to this exact input", async () => {
    approve("notifications:broadcast", "all", "broadcast", { ...note, title: "Other" });
    expect((await call(broadcast, { ...note, approvalId })).status).toBe(409);
    mocks.tx.hermesOperationApproval.findUnique.mockResolvedValue(null);
    expect((await call(broadcast, { ...note, approvalId })).status).toBe(409);
    expect(mocks.tx.notification.create).not.toHaveBeenCalled();
  });

  it("sends once approved, with the audit row in the transaction", async () => {
    approve("notifications:broadcast", "all", "broadcast", note);
    const response = await call(broadcast, { ...note, approvalId });
    expect(response.status).toBe(201);
    expect(await response.json()).toMatchObject({ recipientCount: 2 });
    expect(mocks.tx.auditLog.create.mock.calls[0][0].data.diff).toMatchObject({ approvalId, approvedById: "admin-1", recipientCount: 2 });
    expect(mocks.dbAudit).not.toHaveBeenCalled();
  });

  it("returns 409 when nobody matches", async () => {
    mocks.tx.employee.findMany.mockResolvedValue([]);
    approve("notifications:broadcast", "all", "broadcast", note);
    expect((await call(broadcast, { ...note, approvalId })).status).toBe(422);
  });
});

describe("watch-policy:update", () => {
  const input = { numbers: { weeklyOvertimeHours: 45 } };
  const revision = new Date("2026-11-01T00:00:00Z");
  beforeEach(() => {
    credentials(["watch-policy:update"]);
    mocks.tx.watchRuleConfig.findUnique.mockResolvedValue({ params: null, updatedAt: revision });
    mocks.tx.watchRuleConfig.updateMany.mockResolvedValue({ count: 1 });
  });

  it("rejects the wrong scope and invalid input", async () => {
    credentials(["watch-policy:read"]);
    expect((await call(policy, { ...input, approvalId })).status).toBe(403);
    credentials(["watch-policy:update"]);
    expect((await call(policy, { numbers: { weeklyOvertimeHours: 500 }, approvalId })).status).toBe(400);
    expect((await call(policy, { numbers: { unknownKey: 1 }, approvalId })).status).toBe(400);
    expect((await call(policy, { recipients: "not-an-email", approvalId })).status).toBe(400);
    expect((await call(policy, { approvalId })).status).toBe(400);
  });

  it("returns 409 for a stale revision or an approval bound to different input", async () => {
    approve("watch-policy:update", "policy", "update", input, revision);
    mocks.tx.watchRuleConfig.updateMany.mockResolvedValue({ count: 0 });
    expect((await call(policy, { ...input, approvalId })).status).toBe(409);
    approve("watch-policy:update", "policy", "update", { numbers: { weeklyOvertimeHours: 50 } }, revision);
    expect((await call(policy, { ...input, approvalId })).status).toBe(409);
  });

  it("applies the change and audits it in the transaction", async () => {
    approve("watch-policy:update", "policy", "update", input, revision);
    const response = await call(policy, { ...input, approvalId });
    expect(response.status).toBe(200);
    expect(mocks.tx.watchRuleConfig.updateMany.mock.calls[0][0].where).toEqual({ ruleId: "policy", updatedAt: revision });
    expect(mocks.tx.auditLog.create.mock.calls[0][0].data.diff.changes).toEqual({ weeklyOvertimeHours: { from: 40, to: 45 } });
    expect(mocks.dbAudit).not.toHaveBeenCalled();
  });
});

describe("reads", () => {
  it("require their own scopes and bound the query", async () => {
    credentials(["settings:read"]);
    expect((await get(listAudit)).status).toBe(403);
    expect((await get(settings)).status).toBe(200);

    credentials(["audit-events:read", "watch-proposals:read", "notifications:read", "watch-policy:read"]);
    expect((await get(listAudit, "?hours=500")).status).toBe(400);
    expect((await get(listAudit, "?actionPrefix=bad%20prefix")).status).toBe(400);
    expect((await get(listProposals, "?status=NOPE")).status).toBe(400);
    expect((await get(listNotifications, "?after=a&after=b")).status).toBe(400);
  });

  it("excludes Hermes events and never selects event details", async () => {
    credentials(["audit-events:read"]);
    mocks.auditFind.mockResolvedValue([]);
    expect((await get(listAudit, "?actionPrefix=leave.")).status).toBe(200);
    const query = mocks.auditFind.mock.calls[0][0];
    expect(JSON.stringify(query.where)).toContain("hermes.");
    expect(query.select.diff).toBeUndefined();
    expect(query.take).toBe(51);
  });

  it("pages proposals and notifications", async () => {
    credentials(["watch-proposals:read", "notifications:read", "watch-policy:read"]);
    mocks.proposalFind.mockResolvedValue([{ id: "p1" }]);
    mocks.notificationFind.mockResolvedValue([{ id: "n1", title: "t", _count: { recipients: 4 } }]);
    mocks.policyFind.mockResolvedValue(null);
    expect(await (await get(listProposals, "?status=PENDING")).json()).toEqual({ proposals: [{ id: "p1" }], nextCursor: null });
    expect((await (await get(listNotifications)).json()).notifications[0]).toMatchObject({ recipientCount: 4 });
    expect((await (await get(readPolicy)).json()).numbers.weeklyOvertimeHours).toBe(40);
  });
});
