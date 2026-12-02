import { createHash } from "node:crypto";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { POST as decide } from "@/app/api/v1/watch-proposals/decide/route";
import { GET as listFindings } from "@/app/api/v1/watch-findings/route";
import { POST as act } from "@/app/api/v1/watch-findings/act/route";
import { hermesInputDigest } from "@/server/hermes-approval";

const mocks = vi.hoisted(() => ({
  dbAudit: vi.fn(), transaction: vi.fn(), decideProposal: vi.fn(), findingsFind: vi.fn(),
  approvalFind: vi.fn(), userFind: vi.fn(),
  tx: {
    hermesOperationApproval: { findUnique: vi.fn(), updateMany: vi.fn() },
    auditLog: { create: vi.fn() },
    watchFinding: { findUnique: vi.fn(), updateMany: vi.fn() },
  },
}));
vi.mock("@/lib/db", () => ({
  db: {
    auditLog: { create: mocks.dbAudit }, $transaction: mocks.transaction,
    hermesOperationApproval: { findUnique: mocks.approvalFind }, user: { findUnique: mocks.userFind },
    watchFinding: { findMany: mocks.findingsFind },
  },
}));
vi.mock("@/lib/rate-limit", () => ({ rateLimited: () => false }));
vi.mock("@/server/watch/proposals", () => ({ decideProposal: mocks.decideProposal }));

const token = "E".repeat(43);
const sha256 = createHash("sha256").update(token).digest("hex");
const approvalId = "22222222-2222-4222-8222-222222222222";
const revision = new Date("2026-11-30T10:00:00Z");
const input = { action: "APPROVE", confirmedActualEnd: true };

function credentials(scopes: string[]) {
  vi.stubEnv("PERSONA_HERMES_CREDENTIALS", JSON.stringify([{ id: "watch-credential", sha256, scopes, expiresAt: "2099-01-01T00:00:00Z" }]));
}
function call(handler: (r: Request) => Promise<Response>, body: unknown) {
  return handler(new Request("https://persona.test/api/v1/x", { method: "POST", headers: { Authorization: `Bearer ${token}` }, body: JSON.stringify(body) }));
}
function claimable(bound: unknown = input, expectedUpdatedAt: Date | null = revision) {
  mocks.tx.hermesOperationApproval.findUnique.mockResolvedValue({
    id: approvalId, operation: "watch-proposals:decide", targetId: "p1", intent: "decide", inputDigest: hermesInputDigest(bound), expectedUpdatedAt, approvedById: "admin-1",
  });
}
/** Run the decision the way decideProposal does: call the hook with the transaction, then report the result. */
function runDecision(result: unknown = { ok: true, id: "p1", status: "APPLIED" }) {
  mocks.decideProposal.mockImplementation(async (_actor, _input, options) => {
    try { await options.beforeCommit(mocks.tx, { id: "p1", status: "PENDING", updatedAt: revision }); } catch { return { ok: false, error: "hook failed" }; }
    return result;
  });
}

beforeEach(() => {
  vi.resetAllMocks();
  mocks.transaction.mockImplementation((run) => run(mocks.tx));
  mocks.tx.hermesOperationApproval.updateMany.mockResolvedValue({ count: 1 });
  mocks.approvalFind.mockResolvedValue({ approvedById: "admin-1" });
  mocks.userFind.mockResolvedValue({ id: "admin-1", email: "admin@example.test" });
});
afterEach(() => vi.unstubAllEnvs());

describe("watch-proposals:decide", () => {
  const body = { proposalId: "p1", approvalId, ...input };
  beforeEach(() => credentials(["watch-proposals:decide"]));

  it("rejects the wrong scope and invalid input", async () => {
    credentials(["watch-proposals:read"]);
    expect((await call(decide, body)).status).toBe(403);
    credentials(["watch-proposals:decide"]);
    expect((await call(decide, { ...body, confirmedActualEnd: undefined })).status).toBe(400);
    expect((await call(decide, { ...body, action: "DELETE" })).status).toBe(400);
    expect((await call(decide, { ...body, extra: 1 })).status).toBe(400);
    expect((await call(decide, { ...body, approvalId: "nope" })).status).toBe(400);
  });

  it("needs a real approval and acts as the approving admin", async () => {
    mocks.approvalFind.mockResolvedValue(null);
    expect((await call(decide, body)).status).toBe(409);
    expect(mocks.decideProposal).not.toHaveBeenCalled();
    mocks.approvalFind.mockResolvedValue({ approvedById: "admin-1" });
    claimable();
    runDecision();
    await call(decide, body);
    expect(mocks.decideProposal.mock.calls[0][0]).toEqual({ id: "admin-1", email: "admin@example.test" });
  });

  it("returns 409 for an approval bound to a different decision or a stale proposal", async () => {
    claimable({ action: "REJECT" });
    runDecision();
    expect((await call(decide, body)).status).toBe(409);
    claimable(input, new Date("2026-11-30T09:00:00Z"));
    expect((await call(decide, body)).status).toBe(409);
    expect(mocks.tx.auditLog.create).not.toHaveBeenCalled();
  });

  it("decides once approved and writes the audit row in the transaction", async () => {
    claimable();
    runDecision();
    const response = await call(decide, body);
    expect(response.status).toBe(200);
    expect(mocks.tx.auditLog.create.mock.calls[0][0].data).toMatchObject({ action: "hermes.watch-proposals:decide", actorEmail: "service:hermes" });
    expect(mocks.dbAudit).not.toHaveBeenCalled();
  });

  it("surfaces a failed decision as 409", async () => {
    claimable();
    runDecision({ ok: false, error: "This shift is already closed." });
    expect((await call(decide, body)).status).toBe(409);
  });
});

describe("watch findings", () => {
  const lastSeenAt = new Date("2026-11-30T08:00:00Z");
  const change = { id: "f1", action: "DISMISS", expectedStatus: "OPEN", expectedLastSeenAt: lastSeenAt.toISOString(), note: "Known" };
  beforeEach(() => {
    credentials(["watch-findings:act", "watch-findings:read"]);
    mocks.tx.watchFinding.findUnique.mockResolvedValue({ status: "OPEN", ruleId: "time.missing-clock-out", lastSeenAt });
    mocks.tx.watchFinding.updateMany.mockResolvedValue({ count: 1 });
  });

  it("requires scopes and bounded query input", async () => {
    credentials(["watch-findings:read"]);
    expect((await call(act, change)).status).toBe(403);
    expect((await listFindings(new Request("https://persona.test/api/v1/watch-findings?status=NOPE", { headers: { Authorization: `Bearer ${token}` } }))).status).toBe(400);
    mocks.findingsFind.mockResolvedValue([{ id: "f1" }]);
    const ok = await listFindings(new Request("https://persona.test/api/v1/watch-findings", { headers: { Authorization: `Bearer ${token}` } }));
    expect(await ok.json()).toEqual({ findings: [{ id: "f1" }], nextCursor: null });
    expect(mocks.findingsFind.mock.calls[0][0].take).toBe(51);
  });

  it("rejects invalid input, including rechecks", async () => {
    expect((await call(act, { ...change, action: "RESOLVE" })).status).toBe(400);
    expect((await call(act, { ...change, expectedStatus: undefined })).status).toBe(400);
  });

  it("returns 409 for a stale revision or an action that no longer applies", async () => {
    mocks.tx.watchFinding.findUnique.mockResolvedValue({ status: "OPEN", ruleId: "r", lastSeenAt: new Date("2026-11-30T09:00:00Z") });
    expect((await call(act, change)).status).toBe(409);
    mocks.tx.watchFinding.findUnique.mockResolvedValue({ status: "DISMISSED", ruleId: "r", lastSeenAt });
    expect((await call(act, { ...change, expectedStatus: "DISMISSED" })).status).toBe(409);
    mocks.tx.watchFinding.findUnique.mockResolvedValue({ status: "OPEN", ruleId: "r", lastSeenAt });
    mocks.tx.watchFinding.updateMany.mockResolvedValue({ count: 0 });
    expect((await call(act, change)).status).toBe(409);
  });

  it("applies the action and audits it in the transaction", async () => {
    const response = await call(act, change);
    expect(response.status).toBe(200);
    expect(await response.json()).toEqual({ id: "f1", status: "DISMISSED" });
    expect(mocks.tx.auditLog.create.mock.calls[0][0].data.diff).toMatchObject({ from: "OPEN", to: "DISMISSED" });
    expect(mocks.dbAudit).not.toHaveBeenCalled();
  });
});
