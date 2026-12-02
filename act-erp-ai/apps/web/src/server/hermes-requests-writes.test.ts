import { createHash } from "node:crypto";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { POST as adjust } from "@/app/api/v1/leave-balances/adjust/route";
import { POST as approveLeave } from "@/app/api/v1/leave-requests/approve/route";
import { POST as rejectLeave } from "@/app/api/v1/leave-requests/reject/route";
import { POST as createLeave } from "@/app/api/v1/leave-requests/route";
import { POST as payClaim } from "@/app/api/v1/reimbursements/pay/route";
import { POST as uploadReceipt } from "@/app/api/v1/reimbursements/receipts/route";
import { POST as createClaim } from "@/app/api/v1/reimbursements/route";
import { POST as underReview } from "@/app/api/v1/reimbursements/under-review/route";
import { POST as completeRequest } from "@/app/api/v1/requests/complete/route";
import { POST as processRequest } from "@/app/api/v1/requests/process/route";
import { POST as createRequest } from "@/app/api/v1/requests/route";
import { hermesInputDigest } from "@/server/hermes-approval";
import { requestsApprovals } from "@/server/hermes-approval-registry/requests";

const mocks = vi.hoisted(() => ({
  dbAudit: vi.fn(),
  dbClaim: vi.fn(),
  dbAuditFind: vi.fn(),
  transaction: vi.fn(),
  upload: vi.fn(),
  remove: vi.fn(),
  tx: {
    $executeRaw: vi.fn(),
    auditLog: { findUnique: vi.fn(), create: vi.fn() },
    hermesOperationApproval: { findUnique: vi.fn(), updateMany: vi.fn() },
    employee: { findUnique: vi.fn(), findMany: vi.fn() },
    notification: { create: vi.fn() },
    leaveRequest: { findUnique: vi.fn(), findFirst: vi.fn(), findMany: vi.fn(), updateMany: vi.fn(), create: vi.fn() },
    leaveAdjustment: { create: vi.fn() },
    reimbursement: { findUnique: vi.fn(), findFirst: vi.fn(), updateMany: vi.fn(), create: vi.fn() },
    reimbursementStatusHistory: { create: vi.fn() },
    reimbursementReceipt: { create: vi.fn() },
    request: { findUnique: vi.fn(), findFirst: vi.fn(), updateMany: vi.fn(), create: vi.fn() },
    requestStatusHistory: { create: vi.fn() },
  },
}));
vi.mock("@/lib/db", () => ({
  db: {
    auditLog: { create: mocks.dbAudit, findUnique: mocks.dbAuditFind },
    reimbursement: { findUnique: mocks.dbClaim },
    $transaction: mocks.transaction,
  },
}));
vi.mock("@/lib/rate-limit", () => ({ rateLimited: () => false }));
vi.mock("next/cache", () => ({ revalidatePath: vi.fn() }));
vi.mock("@/lib/leave-balance-db", () => ({ loadBalanceInput: vi.fn().mockResolvedValue(null) }));
vi.mock("@/lib/storage", () => ({ uploadFile: mocks.upload, deleteFile: mocks.remove }));

const token = "Q".repeat(43);
const sha256 = createHash("sha256").update(token).digest("hex");
const revision = new Date("2026-11-30T12:00:00Z");
const approvalId = "33333333-3333-4333-8333-333333333333";
const adminUserId = "44444444-4444-4444-8444-444444444444";
const key = "idempotent-key-0001";

function credentials(scopes: string[]) {
  vi.stubEnv("PERSONA_HERMES_CREDENTIALS", JSON.stringify([
    { id: "requests-credential", sha256, scopes, expiresAt: "2099-01-01T00:00:00Z" },
  ]));
}

function call(handler: (request: Request) => Promise<Response>, body: unknown, headers: Record<string, string> = {}, url = "https://persona.test/api/v1/x") {
  return handler(new Request(url, {
    method: "POST",
    headers: { Authorization: `Bearer ${token}`, ...headers },
    body: typeof body === "string" || body instanceof Uint8Array ? (body as BodyInit) : JSON.stringify(body),
  }));
}

function approve(input: unknown, operation: string, targetId: string, extra: Record<string, unknown> = {}) {
  mocks.tx.hermesOperationApproval.findUnique.mockResolvedValue({
    id: approvalId, operation, targetId, intent: operation.split(":")[1], inputDigest: hermesInputDigest(input),
    expectedUpdatedAt: revision, approvedById: adminUserId, reason: "Checked with the employee", ...extra,
  });
  mocks.tx.hermesOperationApproval.updateMany.mockResolvedValue({ count: 1 });
}

beforeEach(() => {
  vi.resetAllMocks();
  mocks.transaction.mockImplementation((run) => run(mocks.tx));
  mocks.tx.employee.findUnique.mockResolvedValue({ id: "reviewer-1" });
  mocks.tx.employee.findMany.mockResolvedValue([{ id: "admin-1" }]);
});
afterEach(() => vi.unstubAllEnvs());

describe("approval definitions", () => {
  it("binds every operation to its own strict input and target", async () => {
    const claim = requestsApprovals.find((definition) => definition.operation === "reimbursements:pay")!;
    expect(claim.input.safeParse({ reimbursementId: "c1", paidAmount: 12.5 }).success).toBe(true);
    expect(claim.input.safeParse({ reimbursementId: "c1", extra: 1 }).success).toBe(false);
    mocks.tx.reimbursement.findFirst.mockResolvedValue({ updatedAt: revision });
    expect(await claim.currentRevision(mocks.tx as never, "c1", { reimbursementId: "c1" })).toEqual({ revision });
    expect(await claim.currentRevision(mocks.tx as never, "c2", { reimbursementId: "c1" })).toBeNull();
    mocks.tx.reimbursement.findFirst.mockResolvedValue(null);
    expect(await claim.currentRevision(mocks.tx as never, "c1", { reimbursementId: "c1" })).toBeNull();
  });
});

describe("approval-gated writes", () => {
  const pending = {
    id: "leave-1", employeeId: "employee-1", status: "PENDING", leaveType: "VACATION", totalDays: 2,
    startDate: new Date("2026-12-07"), endDate: new Date("2026-12-08"), updatedAt: revision,
  };

  it("rejects the wrong scope, invalid input, and an unknown field without opening a transaction", async () => {
    credentials(["leave-requests:read"]);
    expect((await call(approveLeave, { leaveRequestId: "leave-1", approvalId })).status).toBe(403);
    credentials(["leave-requests:approve"]);
    expect((await call(approveLeave, { leaveRequestId: "leave-1" })).status).toBe(400);
    expect((await call(approveLeave, { leaveRequestId: "leave-1", approvalId, overrideBalance: true })).status).toBe(400);
    expect((await call(approveLeave, { leaveRequestId: "bad id!", approvalId })).status).toBe(400);
    expect(mocks.transaction).not.toHaveBeenCalled();
  });

  it("approves a leave request with the notification and audit in one transaction", async () => {
    credentials(["leave-requests:approve"]);
    approve({ leaveRequestId: "leave-1" }, "leave-requests:approve", "leave-1", { reason: null });
    mocks.tx.leaveRequest.findUnique.mockResolvedValue(pending);
    mocks.tx.leaveRequest.findMany.mockResolvedValue([]);
    mocks.tx.leaveRequest.updateMany.mockResolvedValue({ count: 1 });
    const response = await call(approveLeave, { leaveRequestId: "leave-1", approvalId });
    expect(response.status).toBe(200);
    expect(await response.json()).toEqual({ leaveRequestId: "leave-1", status: "APPROVED" });
    expect(mocks.tx.leaveRequest.updateMany).toHaveBeenCalledWith(expect.objectContaining({
      where: { id: "leave-1", status: "PENDING", updatedAt: revision },
    }));
    expect(mocks.tx.notification.create).toHaveBeenCalledOnce();
    expect(mocks.tx.auditLog.create).toHaveBeenCalledWith({
      data: expect.objectContaining({
        actorEmail: "service:hermes", action: "hermes.leave-requests:approve", resource: "LeaveRequest:leave-1",
        diff: expect.objectContaining({ approvalId, approvedById: adminUserId, employeeId: "employee-1", status: 200 }),
      }),
    });
    expect(mocks.dbAudit).not.toHaveBeenCalled();
  });

  it("answers 409 for a stale revision and leaves no audit or notification", async () => {
    credentials(["leave-requests:approve"]);
    approve({ leaveRequestId: "leave-1" }, "leave-requests:approve", "leave-1");
    mocks.tx.leaveRequest.findUnique.mockResolvedValue(pending);
    mocks.tx.leaveRequest.findMany.mockResolvedValue([]);
    mocks.tx.leaveRequest.updateMany.mockResolvedValue({ count: 0 });
    expect((await call(approveLeave, { leaveRequestId: "leave-1", approvalId })).status).toBe(409);
    expect(mocks.tx.notification.create).not.toHaveBeenCalled();
    expect(mocks.tx.auditLog.create).not.toHaveBeenCalled();
  });

  it("answers 409 when the approval was granted for different input or never consumed", async () => {
    credentials(["leave-requests:approve"]);
    approve({ leaveRequestId: "leave-2" }, "leave-requests:approve", "leave-1");
    expect((await call(approveLeave, { leaveRequestId: "leave-1", approvalId })).status).toBe(409);
    approve({ leaveRequestId: "leave-1" }, "leave-requests:approve", "leave-1");
    mocks.tx.hermesOperationApproval.updateMany.mockResolvedValue({ count: 0 });
    expect((await call(approveLeave, { leaveRequestId: "leave-1", approvalId })).status).toBe(409);
    expect(mocks.tx.leaveRequest.updateMany).not.toHaveBeenCalled();
  });

  it("uses the admin's reason as the employee-facing rejection note", async () => {
    credentials(["leave-requests:reject"]);
    approve({ leaveRequestId: "leave-1" }, "leave-requests:reject", "leave-1");
    mocks.tx.leaveRequest.findUnique.mockResolvedValue(pending);
    mocks.tx.leaveRequest.updateMany.mockResolvedValue({ count: 1 });
    expect((await call(rejectLeave, { leaveRequestId: "leave-1", approvalId })).status).toBe(200);
    expect(mocks.tx.leaveRequest.updateMany).toHaveBeenCalledWith(expect.objectContaining({
      data: expect.objectContaining({ status: "REJECTED", reviewNotes: "Checked with the employee", reviewerId: "reviewer-1" }),
    }));
    approve({ leaveRequestId: "leave-1" }, "leave-requests:reject", "leave-1", { reason: " " });
    expect((await call(rejectLeave, { leaveRequestId: "leave-1", approvalId })).status).toBe(409);
  });

  it("adjusts a balance only with the approved input and records the approver", async () => {
    credentials(["leave-balances:adjust"]);
    const input = { employeeId: "employee-1", leaveType: "VACATION", year: 2026, days: -1.5 };
    expect((await call(adjust, { ...input, days: 9999, approvalId })).status).toBe(400);
    approve(input, "leave-balances:adjust", "employee-1");
    mocks.tx.leaveAdjustment.create.mockResolvedValue({ id: "adjustment-1" });
    const response = await call(adjust, { ...input, approvalId });
    expect(response.status).toBe(200);
    expect(mocks.tx.leaveAdjustment.create).toHaveBeenCalledWith({
      data: expect.objectContaining({ days: -1.5, createdById: adminUserId, reason: "Checked with the employee" }),
    });
    approve({ ...input, days: 1 }, "leave-balances:adjust", "employee-1");
    expect((await call(adjust, { ...input, approvalId })).status).toBe(409);
  });

  it("pays an approved claim for the approved amount and refuses a changed claim", async () => {
    credentials(["reimbursements:pay"]);
    const input = { reimbursementId: "claim-1", paidAmount: 40 };
    approve(input, "reimbursements:pay", "claim-1");
    mocks.tx.reimbursement.findUnique.mockResolvedValue({
      id: "claim-1", employeeId: "employee-1", title: "Fuel", status: "APPROVED", amount: 50, currency: "USD",
    });
    mocks.tx.reimbursement.updateMany.mockResolvedValue({ count: 1 });
    const response = await call(payClaim, { ...input, approvalId });
    expect(response.status).toBe(200);
    expect(mocks.tx.reimbursement.updateMany).toHaveBeenCalledWith(expect.objectContaining({
      where: { id: "claim-1", status: "APPROVED", updatedAt: revision },
      data: expect.objectContaining({ status: "PAID", paidAmount: 40 }),
    }));
    expect(mocks.tx.auditLog.create).toHaveBeenCalledOnce();

    approve(input, "reimbursements:pay", "claim-1");
    mocks.tx.reimbursement.updateMany.mockResolvedValue({ count: 0 });
    expect((await call(payClaim, { ...input, approvalId })).status).toBe(409);
  });

  it("completes a request only from an open status", async () => {
    credentials(["requests:complete"]);
    approve({ requestId: "request-1" }, "requests:complete", "request-1", { reason: null });
    mocks.tx.request.findUnique.mockResolvedValue({ id: "request-1", employeeId: "employee-1", title: "Badge", status: "COMPLETED" });
    expect((await call(completeRequest, { requestId: "request-1", approvalId })).status).toBe(409);
    expect(mocks.tx.request.updateMany).not.toHaveBeenCalled();
  });
});

describe("routine writes", () => {
  const leave = { employeeId: "employee-1", leaveType: "VACATION", startDate: "2099-03-02", endDate: "2099-03-03" };

  beforeEach(() => {
    mocks.tx.employee.findUnique.mockResolvedValue({ id: "employee-1", name: "Test Employee", employmentStatus: "ACTIVE" });
    mocks.tx.leaveRequest.findMany.mockResolvedValue([]);
    mocks.tx.leaveRequest.create.mockResolvedValue({ id: "leave-9" });
  });

  it("submits leave once per idempotency key and never auto-approves", async () => {
    credentials(["leave-requests:read"]);
    expect((await call(createLeave, leave, { "Idempotency-Key": key })).status).toBe(403);
    credentials(["leave-requests:create"]);
    expect((await call(createLeave, leave, {})).status).toBe(400);
    expect((await call(createLeave, { ...leave, approvalId }, { "Idempotency-Key": key })).status).toBe(400);

    mocks.dbAudit.mockClear();
    const response = await call(createLeave, leave, { "Idempotency-Key": key });
    expect(response.status).toBe(201);
    expect(await response.json()).toEqual({ id: "leave-9", status: "PENDING", totalDays: 2 });
    expect(mocks.tx.leaveRequest.create).toHaveBeenCalledWith({
      data: expect.not.objectContaining({ status: "APPROVED" }),
    });
    expect(mocks.tx.notification.create).toHaveBeenCalledOnce();
    const { data } = mocks.tx.auditLog.create.mock.calls[0][0];
    expect(data).toMatchObject({ actorEmail: "service:hermes", action: "hermes.leave-requests:create", resource: "LeaveRequest:leave-9" });
    expect(mocks.dbAudit).not.toHaveBeenCalled();

    mocks.tx.auditLog.findUnique.mockResolvedValue({ diff: data.diff });
    const replay = await call(createLeave, leave, { "Idempotency-Key": key });
    expect(replay.status).toBe(200);
    expect(await replay.json()).toEqual({ id: "leave-9", status: "PENDING", totalDays: 2 });
    expect((await call(createLeave, { ...leave, endDate: "2099-03-04" }, { "Idempotency-Key": key })).status).toBe(409);
    expect(mocks.tx.leaveRequest.create).toHaveBeenCalledOnce();
  });

  it("refuses leave that starts in the past, leaving nothing behind", async () => {
    credentials(["leave-requests:create"]);
    const response = await call(createLeave, { ...leave, startDate: "2020-03-02", endDate: "2020-03-03" }, { "Idempotency-Key": key });
    expect(response.status).toBe(422);
    expect(mocks.tx.leaveRequest.create).not.toHaveBeenCalled();
    expect(mocks.tx.auditLog.create).not.toHaveBeenCalled();
  });

  it("creates a claim and a general request, and rejects invalid or leave-type input", async () => {
    credentials(["reimbursements:create", "requests:create"]);
    const claim = { employeeId: "employee-1", title: "Fuel", category: "FUEL", amount: 40, description: "Trip", expenseDate: "2026-11-01" };
    expect((await call(createClaim, { ...claim, amount: 99999 }, { "Idempotency-Key": key })).status).toBe(422);
    expect((await call(createClaim, { ...claim, status: "PAID" }, { "Idempotency-Key": key })).status).toBe(400);
    mocks.tx.reimbursement.create.mockResolvedValue({ id: "claim-9", status: "PENDING" });
    const created = await call(createClaim, claim, { "Idempotency-Key": key });
    expect(created.status).toBe(201);
    expect(mocks.tx.reimbursementStatusHistory.create).toHaveBeenCalledOnce();

    expect((await call(createRequest, { employeeId: "employee-1", type: "LEAVE_REQUEST", title: "Time", description: "Off" }, { "Idempotency-Key": key })).status).toBe(400);
    mocks.tx.request.create.mockResolvedValue({ id: "request-9" });
    const request = await call(createRequest, { employeeId: "employee-1", type: "OTHER", title: "Badge", description: "Lost it" }, { "Idempotency-Key": key });
    expect(request.status).toBe(201);
    expect(mocks.tx.requestStatusHistory.create).toHaveBeenCalledOnce();
  });

  it("changes status only from the revision the caller read", async () => {
    credentials(["requests:process", "reimbursements:review"]);
    expect((await call(processRequest, { requestId: "request-1" })).status).toBe(400);
    mocks.tx.request.findUnique.mockResolvedValue({ id: "request-1", employeeId: "employee-1", title: "Badge", status: "PENDING" });
    mocks.tx.request.updateMany.mockResolvedValue({ count: 0 });
    expect((await call(processRequest, { requestId: "request-1", expectedUpdatedAt: revision.toISOString() })).status).toBe(409);
    expect(mocks.tx.auditLog.create).not.toHaveBeenCalled();
    mocks.tx.request.updateMany.mockResolvedValue({ count: 1 });
    expect((await call(processRequest, { requestId: "request-1", expectedUpdatedAt: revision.toISOString() })).status).toBe(200);
    expect(mocks.tx.request.updateMany).toHaveBeenLastCalledWith(expect.objectContaining({
      where: { id: "request-1", status: "PENDING", updatedAt: revision },
    }));

    mocks.tx.reimbursement.findUnique.mockResolvedValue({ id: "claim-1", employeeId: "employee-1", title: "Fuel", status: "PENDING", amount: 5, currency: "USD" });
    mocks.tx.reimbursement.updateMany.mockResolvedValue({ count: 1 });
    expect((await call(underReview, { reimbursementId: "claim-1", expectedUpdatedAt: revision.toISOString() })).status).toBe(200);
  });
});

describe("receipt upload", () => {
  const pdf = new TextEncoder().encode("%PDF-1.7\nReceipt");
  const url = (name = "receipt.pdf") => `https://persona.test/api/v1/reimbursements/receipts?reimbursementId=claim-1&fileName=${name}`;

  beforeEach(() => {
    mocks.dbClaim.mockResolvedValue({ employeeId: "employee-1" });
    mocks.upload.mockResolvedValue({ key: "reimbursement-receipts/employee-1/x.pdf" });
    mocks.remove.mockResolvedValue(undefined);
    mocks.tx.reimbursement.findUnique.mockResolvedValue({ status: "PENDING", _count: { receipts: 0 } });
    mocks.tx.reimbursementReceipt.create.mockResolvedValue({ id: "receipt-1" });
  });

  it("needs its own scope, a key, and a valid file", async () => {
    credentials(["reimbursements:read"]);
    expect((await call(uploadReceipt, pdf, { "Idempotency-Key": key }, url())).status).toBe(403);
    credentials(["reimbursement-receipts:create"]);
    expect((await call(uploadReceipt, pdf, {}, url())).status).toBe(400);
    expect((await call(uploadReceipt, new Uint8Array(0), { "Idempotency-Key": key }, url())).status).toBe(400);
    expect((await call(uploadReceipt, pdf, { "Idempotency-Key": key }, url("receipt.exe"))).status).toBe(422);
    expect((await call(uploadReceipt, new TextEncoder().encode("not a pdf"), { "Idempotency-Key": key }, url())).status).toBe(422);
    expect((await call(uploadReceipt, new Uint8Array(8 * 1024 * 1024 + 1), { "Idempotency-Key": key }, url())).status).toBe(400);
    expect(mocks.upload).not.toHaveBeenCalled();
  });

  it("stores the file, the receipt row and the audit together", async () => {
    credentials(["reimbursement-receipts:create"]);
    const response = await call(uploadReceipt, pdf, { "Idempotency-Key": key }, url());
    expect(response.status).toBe(201);
    expect(mocks.upload).toHaveBeenCalledWith("reimbursement-receipts", expect.stringMatching(/^employee-1\/hermes-/), expect.anything(), { contentType: "application/pdf" });
    expect(mocks.tx.reimbursementReceipt.create).toHaveBeenCalledOnce();
    expect(mocks.tx.auditLog.create).toHaveBeenCalledWith({
      data: expect.objectContaining({ action: "hermes.reimbursement-receipts:create", resource: "ReimbursementReceipt:receipt-1" }),
    });
  });

  it("removes the stored object when the claim is not pending, and skips upload on replay", async () => {
    credentials(["reimbursement-receipts:create"]);
    mocks.tx.reimbursement.findUnique.mockResolvedValue({ status: "PAID", _count: { receipts: 0 } });
    expect((await call(uploadReceipt, pdf, { "Idempotency-Key": key }, url())).status).toBe(409);
    expect(mocks.remove).toHaveBeenCalledOnce();

    mocks.upload.mockClear();
    mocks.dbAuditFind.mockResolvedValue({ id: "prior" });
    mocks.tx.auditLog.findUnique.mockResolvedValue({
      diff: {
        payloadHash: hermesInputDigest({ reimbursementId: "claim-1", fileName: "receipt.pdf", sha256: createHash("sha256").update(pdf).digest("hex") }),
        body: { id: "receipt-1", reimbursementId: "claim-1" }, resource: "ReimbursementReceipt:receipt-1",
      },
    });
    const replay = await call(uploadReceipt, pdf, { "Idempotency-Key": key }, url());
    expect(replay.status).toBe(200);
    expect(mocks.upload).not.toHaveBeenCalled();
  });
});
