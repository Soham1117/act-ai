import { createHash } from "node:crypto";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { POST as deleteDoc } from "@/app/api/v1/employee-documents/delete/route";
import { POST as uploadEmployee } from "@/app/api/v1/employee-documents/route";
import { POST as approveVersion } from "@/app/api/v1/company-documents/versions/approve/route";
import { POST as reviewItem } from "@/app/api/v1/onboarding-checklists/review/route";
import { POST as setGrants } from "@/app/api/v1/knowledge/grants/route";
import { hermesInputDigest } from "@/server/hermes-approval";

const mocks = vi.hoisted(() => ({
  dbAudit: vi.fn(), transaction: vi.fn(), upload: vi.fn(), remove: vi.fn(),
  tx: {
    $executeRaw: vi.fn(),
    auditLog: { create: vi.fn(), findUnique: vi.fn() },
    hermesOperationApproval: { findUnique: vi.fn(), updateMany: vi.fn() },
    document: { findFirst: vi.fn(), create: vi.fn(), delete: vi.fn(), count: vi.fn() },
    onboardingChecklistItem: { count: vi.fn(), findUnique: vi.fn(), update: vi.fn() },
    handbookAcknowledgment: { count: vi.fn() },
    companyDocumentVersion: { findUnique: vi.fn(), updateMany: vi.fn() },
    knowledgeDocument: { findUnique: vi.fn() },
    documentGrant: { deleteMany: vi.fn(), createMany: vi.fn() },
    user: { count: vi.fn() },
    notification: { create: vi.fn() },
  },
  dbDirect: { auditLog: { findUnique: vi.fn() }, employee: { findUnique: vi.fn() } },
}));
vi.mock("@/lib/db", () => ({
  db: { auditLog: { create: mocks.dbAudit, findUnique: mocks.dbDirect.auditLog.findUnique }, employee: mocks.dbDirect.employee, $transaction: mocks.transaction },
}));
vi.mock("@/lib/storage", () => ({ uploadFile: mocks.upload, deleteFile: mocks.remove }));
vi.mock("@/server/hermes-approval-registry", async () => {
  const { documentsApprovals } = await import("@/server/hermes-approval-registry/documents");
  return { hermesApprovalDefinition: (operation: string) => documentsApprovals.find((definition) => definition.operation === operation) ?? null };
});
vi.mock("@/lib/queue", () => ({ enqueueIngestion: vi.fn() }));
vi.mock("@/lib/rate-limit", () => ({ rateLimited: () => false }));
vi.mock("next/cache", () => ({ revalidatePath: vi.fn() }));

const token = "F".repeat(43);
const approvalId = "33333333-3333-4333-8333-333333333333";
const revision = new Date("2026-11-30T12:00:00Z");
const sha = "a".repeat(64);

function grant(scopes: string[]) {
  vi.stubEnv("PERSONA_HERMES_CREDENTIALS", JSON.stringify([
    { id: "documents-test", sha256: createHash("sha256").update(token).digest("hex"), scopes, expiresAt: "2099-01-01T00:00:00Z" },
  ]));
}

function post(handler: (request: Request) => Promise<Response>, body: unknown) {
  return handler(new Request("https://persona.test/api/v1/x", { method: "POST", headers: { Authorization: `Bearer ${token}` }, body: JSON.stringify(body) }));
}

function approve(operation: string, targetId: string, input: unknown, expectedUpdatedAt: Date | null = null, intent = "x") {
  mocks.tx.hermesOperationApproval.findUnique.mockResolvedValue({
    id: approvalId, operation, targetId, intent, inputDigest: hermesInputDigest(input), expectedUpdatedAt, approvedById: "admin-1",
  });
  mocks.tx.hermesOperationApproval.updateMany.mockResolvedValue({ count: 1 });
}

beforeEach(() => {
  vi.resetAllMocks();
  mocks.transaction.mockImplementation((run) => run(mocks.tx));
  mocks.remove.mockResolvedValue(undefined);
});
afterEach(() => vi.unstubAllEnvs());

describe("approval-gated document writes", () => {
  const cases = [
    { name: "delete", scope: "employee-documents:delete", handler: deleteDoc, intent: "delete", target: "doc-1", input: { documentId: "doc-1", employeeId: "emp-1" } },
    { name: "version approve", scope: "company-documents:approve", handler: approveVersion, intent: "approve", target: "ver-1", input: { versionId: "ver-1", purpose: "HR_ONLY", sha256: sha } },
    { name: "grants", scope: "knowledge-documents:set-grants", handler: setGrants, intent: "set-grants", target: "kd-1", input: { documentId: "kd-1", userIds: ["44444444-4444-4444-8444-444444444444"] } },
    { name: "checklist review", scope: "onboarding-checklists:review", handler: reviewItem, intent: "review", target: "item-1", input: { itemId: "item-1", decision: "NOT_APPLICABLE", reason: "Not needed" } },
  ];

  describe.each(cases)("$name", ({ scope, handler, intent, target, input }) => {
    it("needs its own scope and a valid body", async () => {
      grant(["employee-documents:read"]);
      expect((await post(handler, { ...input, approvalId })).status).toBe(403);
      grant([scope]);
      expect((await post(handler, { ...input, approvalId: "not-a-uuid" })).status).toBe(400);
      expect((await post(handler, { ...input, approvalId, extra: true })).status).toBe(400);
      expect(mocks.transaction).not.toHaveBeenCalled();
    });

    it("rejects an approval bound to a different input without consuming it", async () => {
      grant([scope]);
      approve(scope, target, { ...input, bound: "other" }, null, intent);
      const response = await post(handler, { ...input, approvalId });
      expect(response.status).toBe(409);
      expect(mocks.tx.hermesOperationApproval.updateMany).not.toHaveBeenCalled();
      expect(mocks.tx.auditLog.create).not.toHaveBeenCalled();
    });
  });

  it("deletes a document with an approval and audits it in the transaction", async () => {
    grant(["employee-documents:delete"]);
    const input = { documentId: "doc-1", employeeId: "emp-1" };
    approve("employee-documents:delete", "doc-1", input, null, "delete");
    mocks.tx.document.findFirst.mockResolvedValue({ id: "doc-1", employeeId: "emp-1", fileName: "emp-1/1-a.pdf", documentType: "COMPANY", title: "T" });
    mocks.tx.onboardingChecklistItem.count.mockResolvedValue(0);
    mocks.tx.handbookAcknowledgment.count.mockResolvedValue(0);
    mocks.tx.document.count.mockResolvedValue(0);
    const response = await post(deleteDoc, { ...input, approvalId });
    expect(response.status).toBe(200);
    expect(mocks.tx.document.delete).toHaveBeenCalledWith({ where: { id: "doc-1" } });
    expect(mocks.tx.auditLog.create).toHaveBeenCalledWith({ data: expect.objectContaining({ actorEmail: "service:hermes", action: "hermes.employee-documents:delete" }) });
    expect(mocks.remove).toHaveBeenCalledWith("documents", "emp-1/1-a.pdf");
    expect(mocks.dbAudit).not.toHaveBeenCalled();
  });

  it("refuses to delete retained onboarding evidence and rolls back", async () => {
    grant(["employee-documents:delete"]);
    const input = { documentId: "doc-1", employeeId: "emp-1" };
    approve("employee-documents:delete", "doc-1", input, null, "delete");
    mocks.tx.document.findFirst.mockResolvedValue({ id: "doc-1", fileName: "f" });
    mocks.tx.onboardingChecklistItem.count.mockResolvedValue(1);
    mocks.tx.handbookAcknowledgment.count.mockResolvedValue(0);
    expect((await post(deleteDoc, { ...input, approvalId })).status).toBe(409);
    expect(mocks.tx.document.delete).not.toHaveBeenCalled();
    expect(mocks.remove).not.toHaveBeenCalled();
  });

  it("publishes a draft only when the file hash still matches", async () => {
    grant(["company-documents:approve"]);
    const input = { versionId: "ver-1", purpose: "HR_ONLY", sha256: sha };
    approve("company-documents:approve", "ver-1", input, null, "approve");
    mocks.tx.companyDocumentVersion.findUnique.mockResolvedValue({ sha256: "b".repeat(64), status: "DRAFT", document: { category: "HANDBOOK", isArchived: false } });
    expect((await post(approveVersion, { ...input, approvalId })).status).toBe(409);
    expect(mocks.tx.companyDocumentVersion.updateMany).not.toHaveBeenCalled();

    mocks.tx.companyDocumentVersion.findUnique.mockResolvedValue({ sha256: sha, status: "DRAFT", document: { category: "HANDBOOK", isArchived: false } });
    mocks.tx.companyDocumentVersion.updateMany.mockResolvedValue({ count: 1 });
    expect((await post(approveVersion, { ...input, approvalId })).status).toBe(200);
    expect(mocks.tx.companyDocumentVersion.updateMany).toHaveBeenCalledWith(expect.objectContaining({ data: expect.objectContaining({ status: "APPROVED", approvedById: "admin-1" }) }));
    expect(mocks.tx.auditLog.create).toHaveBeenCalledWith({ data: expect.objectContaining({ action: "hermes.company-documents:approve" }) });
  });

  it("rejects a stale knowledge document revision", async () => {
    grant(["knowledge-documents:set-grants"]);
    const input = { documentId: "kd-1", userIds: ["44444444-4444-4444-8444-444444444444"] };
    approve("knowledge-documents:set-grants", "kd-1", input, revision, "set-grants");
    mocks.tx.knowledgeDocument.findUnique.mockResolvedValue({ updatedAt: new Date("2026-12-01T00:00:00Z") });
    expect((await post(setGrants, { ...input, approvalId })).status).toBe(409);
    expect(mocks.tx.documentGrant.deleteMany).not.toHaveBeenCalled();

    mocks.tx.knowledgeDocument.findUnique.mockResolvedValue({ updatedAt: revision });
    mocks.tx.user.count.mockResolvedValue(1);
    expect((await post(setGrants, { ...input, approvalId })).status).toBe(200);
    expect(mocks.tx.documentGrant.createMany).toHaveBeenCalled();
  });

  it("rejects a stale checklist item revision", async () => {
    grant(["onboarding-checklists:review"]);
    const input = { itemId: "item-1", decision: "NOT_APPLICABLE", reason: "Not needed" };
    approve("onboarding-checklists:review", "item-1", input, revision, "review");
    mocks.tx.onboardingChecklistItem.findUnique.mockResolvedValue({ id: "item-1", employeeId: "emp-1", status: "NOT_STARTED", versionId: "v", updatedAt: new Date("2026-12-01T00:00:00Z"), acknowledgment: null });
    expect((await post(reviewItem, { ...input, approvalId })).status).toBe(409);
    expect(mocks.tx.onboardingChecklistItem.update).not.toHaveBeenCalled();

    mocks.tx.onboardingChecklistItem.findUnique.mockResolvedValue({ id: "item-1", employeeId: "emp-1", status: "NOT_STARTED", versionId: "v", updatedAt: revision, acknowledgment: null });
    expect((await post(reviewItem, { ...input, approvalId })).status).toBe(200);
    expect(mocks.tx.onboardingChecklistItem.update).toHaveBeenCalled();
  });
});

describe("employee document upload", () => {
  const pdf = new TextEncoder().encode("%PDF-1.7\nsynthetic fixture\n%%EOF");
  function upload(key = "idempotent-upload-1", meta: unknown = { employeeId: "emp-1", title: "Safety card", documentType: "TRAINING" }) {
    const form = new FormData();
    form.set("meta", JSON.stringify(meta));
    form.set("file", new File([pdf], "card.pdf", { type: "application/pdf" }));
    return uploadEmployee(new Request("https://persona.test/api/v1/employee-documents", {
      method: "POST", body: form, headers: { Authorization: `Bearer ${token}`, "Idempotency-Key": key, "content-length": "4096" },
    }));
  }

  beforeEach(() => {
    mocks.dbDirect.auditLog.findUnique.mockResolvedValue(null);
    mocks.dbDirect.employee.findUnique.mockResolvedValue({ id: "emp-1" });
    mocks.tx.auditLog.findUnique.mockResolvedValue(null);
    mocks.tx.document.create.mockResolvedValue({ id: "doc-9" });
  });

  it("needs the upload scope, an idempotency key and valid metadata", async () => {
    grant(["employee-documents:read"]);
    expect((await upload()).status).toBe(403);
    grant(["employee-documents:upload"]);
    expect((await upload("short")).status).toBe(400);
    expect((await upload("idempotent-upload-1", { employeeId: "emp-1", title: "x", documentType: "TRAINING" })).status).toBe(400);
    expect(mocks.upload).not.toHaveBeenCalled();
  });

  it("stores the file, records sha256 and writes the audit row in the transaction", async () => {
    grant(["employee-documents:upload"]);
    mocks.upload.mockResolvedValue({ key: "documents/emp-1/1-card.pdf" });
    const response = await upload();
    expect(response.status).toBe(201);
    expect(await response.json()).toEqual({ id: "doc-9", sha256: createHash("sha256").update(pdf).digest("hex") });
    expect(mocks.tx.notification.create).toHaveBeenCalled();
    expect(mocks.tx.auditLog.create).toHaveBeenCalledWith({ data: expect.objectContaining({ action: "hermes.employee-documents:upload", diff: expect.objectContaining({ documentType: "TRAINING" }) }) });
    expect(mocks.dbAudit).not.toHaveBeenCalled();
  });

  it("replays an identical retry and rejects a reused key with different content", async () => {
    grant(["employee-documents:upload"]);
    const sha256 = createHash("sha256").update(pdf).digest("hex");
    const meta = { employeeId: "emp-1", title: "Safety card", documentType: "TRAINING" };
    mocks.dbDirect.auditLog.findUnique.mockResolvedValue({ diff: { documentId: "doc-9", payloadHash: hermesInputDigest({ meta, sha256 }) } });
    const replay = await upload();
    expect(replay.status).toBe(200);
    expect(mocks.upload).not.toHaveBeenCalled();
    mocks.dbDirect.auditLog.findUnique.mockResolvedValue({ diff: { documentId: "doc-9", payloadHash: "different" } });
    expect((await upload()).status).toBe(409);
  });
});
