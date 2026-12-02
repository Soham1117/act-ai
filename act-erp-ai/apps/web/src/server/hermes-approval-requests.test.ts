import { createHash } from "node:crypto";
import { afterEach, beforeEach, expect, it, vi } from "vitest";
import { z } from "zod";
import { GET, POST } from "@/app/api/v1/approval-requests/route";
import { claimHermesApproval, hermesInputDigest } from "@/server/hermes-approval";

const mocks = vi.hoisted(() => ({
  audit: vi.fn(),
  transaction: vi.fn(),
  requestFindUnique: vi.fn(),
  approvalFindUnique: vi.fn(),
  currentRevision: vi.fn(),
  tx: { hermesApprovalRequest: { findFirst: vi.fn(), create: vi.fn() } },
}));
vi.mock("@/lib/db", () => ({
  db: {
    auditLog: { create: mocks.audit },
    $transaction: mocks.transaction,
    hermesApprovalRequest: { findUnique: mocks.requestFindUnique },
    hermesOperationApproval: { findUnique: mocks.approvalFindUnique },
  },
}));
vi.mock("@/lib/rate-limit", () => ({ rateLimited: () => false }));
vi.mock("@/server/hermes-approval-registry", () => ({
  hermesApprovalDefinition: (operation: string) => operation === "schedules:delete" ? {
    operation: "schedules:delete",
    resourceType: "Schedule",
    intent: "delete",
    label: "Delete a shift",
    input: z.strictObject({ scheduleId: z.string() }),
    reason: "audit",
    currentRevision: mocks.currentRevision,
  } : null,
}));

const token = "R".repeat(43);
const sha256 = createHash("sha256").update(token).digest("hex");
const revision = new Date("2026-11-30T12:00:00Z");
const requestUuid = "11111111-1111-4111-8111-111111111111";
const approvalUuid = "22222222-2222-4222-8222-222222222222";

function credentials(scopes: string[]) {
  vi.stubEnv("PERSONA_HERMES_CREDENTIALS", JSON.stringify([{ id: "approval-key", sha256, scopes, expiresAt: "2099-01-01T00:00:00Z" }]));
}

function propose(body: unknown) {
  return POST(new Request("https://persona.test/api/v1/approval-requests", {
    method: "POST",
    headers: { Authorization: `Bearer ${token}` },
    body: JSON.stringify(body),
  }));
}

const proposal = { operation: "schedules:delete", targetId: "shift-1", input: { scheduleId: "shift-1" } };

beforeEach(() => {
  vi.resetAllMocks();
  credentials(["approval-requests:create", "approval-requests:read", "schedules:delete"]);
  mocks.transaction.mockImplementation((run) => run(mocks.tx));
  mocks.currentRevision.mockResolvedValue({ revision });
  mocks.tx.hermesApprovalRequest.findFirst.mockResolvedValue(null);
  mocks.tx.hermesApprovalRequest.create.mockImplementation(({ data }) => ({ ...data, id: requestUuid, status: "PENDING" }));
});
afterEach(() => vi.unstubAllEnvs());

it("requires the proposal scope and the operation's own execution scope", async () => {
  credentials(["schedules:delete"]);
  expect((await propose(proposal)).status).toBe(403);
  credentials(["approval-requests:create"]);
  expect((await propose(proposal)).status).toBe(403);
  expect(mocks.tx.hermesApprovalRequest.create).not.toHaveBeenCalled();
});

it("rejects unknown operations, invalid input, and ineligible targets", async () => {
  expect((await propose({ ...proposal, operation: "employees:delete" })).status).toBe(404);
  expect((await propose({ ...proposal, input: { scheduleId: "shift-1", extra: true } })).status).toBe(400);
  mocks.currentRevision.mockResolvedValue(null);
  expect((await propose(proposal)).status).toBe(409);
});

it("records the exact input digest and revision, and reuses an identical pending proposal", async () => {
  const response = await propose(proposal);
  expect(response.status).toBe(201);
  expect(await response.json()).toMatchObject({ approvalRequestId: requestUuid, status: "PENDING" });
  expect(mocks.tx.hermesApprovalRequest.create).toHaveBeenCalledWith({
    data: expect.objectContaining({
      operation: "schedules:delete", targetId: "shift-1", intent: "delete",
      inputDigest: hermesInputDigest({ scheduleId: "shift-1" }), expectedUpdatedAt: revision, credentialId: "approval-key",
    }),
  });

  mocks.tx.hermesApprovalRequest.findFirst.mockResolvedValue({ id: requestUuid, status: "PENDING", expiresAt: new Date() });
  expect((await propose(proposal)).status).toBe(201);
  expect(mocks.tx.hermesApprovalRequest.create).toHaveBeenCalledTimes(1);
});

it("returns the approval id only while it is unused", async () => {
  const get = () => GET(new Request(`https://persona.test/api/v1/approval-requests?id=${requestUuid}`, { headers: { Authorization: `Bearer ${token}` } }));
  mocks.requestFindUnique.mockResolvedValue({
    id: requestUuid, operation: "schedules:delete", targetId: "shift-1", status: "APPROVED",
    approvalId: approvalUuid, expiresAt: new Date("2099-01-01"),
  });
  mocks.approvalFindUnique.mockResolvedValue({ expiresAt: new Date("2099-01-01"), consumedAt: null });
  expect(await (await get()).json()).toMatchObject({ status: "APPROVED", approvalId: approvalUuid });

  mocks.approvalFindUnique.mockResolvedValue({ expiresAt: new Date("2099-01-01"), consumedAt: new Date() });
  expect(await (await get()).json()).toMatchObject({ approvalId: null, approvalConsumed: true });
});

it("claims an input-bound approval only with the identical input", async () => {
  const approval = {
    id: approvalUuid, operation: "schedules:delete", targetId: "shift-1", intent: "delete",
    inputDigest: hermesInputDigest({ b: 2, a: 1 }),
  };
  const tx = {
    hermesOperationApproval: { findUnique: vi.fn().mockResolvedValue(approval), updateMany: vi.fn().mockResolvedValue({ count: 1 }) },
  } as never;
  const claim = (input?: unknown) => claimHermesApproval(tx, { id: approvalUuid, operation: "schedules:delete", targetId: "shift-1", intent: "delete", input });
  expect(await claim({ a: 1, b: 3 })).toBeNull();
  expect(await claim()).toBeNull();
  expect(await claim({ a: 1, b: 2 })).toEqual(approval);
});
