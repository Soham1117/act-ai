import { createHash } from "node:crypto";
import { afterEach, beforeEach, expect, it, vi } from "vitest";
import { POST as createPeriod } from "@/app/api/v1/payroll/periods/create/route";
import { POST as updatePeriod } from "@/app/api/v1/payroll/periods/update/route";
import { POST as deletePeriod } from "@/app/api/v1/payroll/periods/delete/route";
import { GET as readNotes, PUT as putNote } from "@/app/api/v1/payroll/notes/route";
import { GET as downloadStub } from "@/app/api/v1/payroll/paystubs/[id]/file/route";
import { POST as deleteStub } from "@/app/api/v1/payroll/paystubs/delete/route";
import { POST as importStubs } from "@/app/api/v1/payroll/paystub-imports/import/route";
import { payrollApprovals } from "@/server/hermes-approval-registry/payroll";

const mocks = vi.hoisted(() => ({
  audit: vi.fn(),
  claim: vi.fn(),
  create: vi.fn(),
  update: vi.fn(),
  remove: vi.fn(),
  saveNote: vi.fn(),
  period: vi.fn(),
  employee: vi.fn(),
  notes: vi.fn(),
  payroll: vi.fn(),
  payrollDelete: vi.fn(),
  object: vi.fn(),
}));
vi.mock("next/cache", () => ({ revalidatePath: vi.fn() }));
vi.mock("@/lib/rate-limit", () => ({ rateLimited: () => false }));
vi.mock("@/lib/storage", () => ({ getObjectStream: mocks.object, deleteFile: vi.fn(async () => undefined) }));
vi.mock("@/lib/db", () => {
  const tx = {
    auditLog: { create: mocks.audit },
    payroll: { findFirst: mocks.payroll, delete: mocks.payrollDelete },
  };
  return {
    db: {
      auditLog: { create: mocks.audit },
      payrollCalendar: { findUnique: mocks.period },
      payrollPeriodNote: { findMany: mocks.notes },
      employee: { findUnique: mocks.employee },
      payroll: { findFirst: mocks.payroll },
      $transaction: (run: (client: typeof tx) => unknown) => run(tx),
    },
  };
});
vi.mock("@/server/hermes-approval", async (original) => ({
  ...(await original<typeof import("@/server/hermes-approval")>()),
  claimHermesApproval: mocks.claim,
}));
vi.mock("@/server/payroll-calendar", () => ({
  createPayrollPeriodInTransaction: mocks.create,
  updatePayrollPeriodInTransaction: mocks.update,
  deletePayrollPeriodInTransaction: mocks.remove,
}));
vi.mock("@/server/paystub-analysis", () => ({ analyzePayrollSource: vi.fn() }));
vi.mock("@/server/paystub-batch-import", () => ({ importReviewedPaystubBatch: vi.fn() }));
vi.mock("@/server/payroll-note-save", () => ({ savePayrollNoteInTransaction: mocks.saveNote }));

const token = "P".repeat(43);
const sha256 = createHash("sha256").update(token).digest("hex");
const approvalId = "11111111-1111-4111-8111-111111111111";
const revision = new Date("2026-11-01T00:00:00Z");

function configure(scopes: string[]) {
  vi.stubEnv("PERSONA_HERMES_CREDENTIALS", JSON.stringify([
    { id: "payroll-test", sha256, scopes, expiresAt: "2099-01-01T00:00:00Z" },
  ]));
}
function call(method: string, path: string, body?: unknown) {
  return new Request(`https://persona.test/api/v1/payroll/${path}`, {
    method,
    headers: { Authorization: `Bearer ${token}` },
    body: body === undefined ? undefined : JSON.stringify(body),
  });
}
const fields = { title: "Dec 1", payPeriodStart: "2026-12-01", payPeriodEnd: "2026-12-14", payDate: "2026-12-19" };

beforeEach(() => {
  vi.resetAllMocks();
  configure([
    "payroll-periods:create", "payroll-periods:update", "payroll-periods:delete", "payroll-notes:read", "payroll-notes:write",
    "paystubs:download", "paystubs:delete", "paystub-imports:import",
  ]);
  mocks.claim.mockResolvedValue({ approvedById: "admin-1", expectedUpdatedAt: revision });
});
afterEach(() => vi.unstubAllEnvs());

const persisted = () => mocks.audit.mock.calls.filter(([arg]) => arg.data.diff.status === 200 && arg.data.diff.credentialId);

it("registers every approval-gated operation with a scope", () => {
  expect(payrollApprovals.map((d) => d.operation).sort()).toEqual([
    "paystub-imports:import", "paystubs:delete", "payroll-periods:create", "payroll-periods:delete", "payroll-periods:update",
  ].sort());
});

it("rejects a calendar write without its scope", async () => {
  configure(["payroll-notes:read"]);
  expect((await createPeriod(call("POST", "periods/create", { ...fields, approvalId }))).status).toBe(403);
});

it("rejects invalid calendar input and unknown keys", async () => {
  expect((await createPeriod(call("POST", "periods/create", { ...fields, approvalId, extra: 1 }))).status).toBe(400);
  expect((await updatePeriod(call("POST", "periods/update", { ...fields, approvalId }))).status).toBe(400);
  expect((await deletePeriod(call("POST", "periods/delete", { periodId: "p1" }))).status).toBe(400);
  expect(mocks.claim).not.toHaveBeenCalled();
});

it("returns 409 when the approval does not match the exact input", async () => {
  mocks.claim.mockResolvedValue(null);
  const response = await updatePeriod(call("POST", "periods/update", { ...fields, periodId: "p1", approvalId }));
  expect(response.status).toBe(409);
  expect(mocks.update).not.toHaveBeenCalled();
});

it("returns 409 when the period changed after approval", async () => {
  mocks.update.mockResolvedValue({ ok: false, error: "This pay period changed after approval." });
  const response = await updatePeriod(call("POST", "periods/update", { ...fields, periodId: "p1", approvalId }));
  expect(response.status).toBe(409);
  expect(mocks.update).toHaveBeenCalledWith(expect.anything(), "p1", expect.objectContaining({ title: "Dec 1" }), revision);
  expect(persisted()).toHaveLength(0);
});

it("creates a period with the audit row in the transaction", async () => {
  mocks.claim.mockResolvedValue({ approvedById: "admin-1", expectedUpdatedAt: null });
  mocks.create.mockResolvedValue({ ok: true, id: "new1" });
  const response = await createPeriod(call("POST", "periods/create", { ...fields, approvalId }));
  expect(response.status).toBe(201);
  expect(mocks.claim).toHaveBeenCalledWith(expect.anything(), expect.objectContaining({ operation: "payroll-periods:create", targetId: "new-period", input: fields }));
  expect(mocks.audit).toHaveBeenCalledWith({ data: expect.objectContaining({ action: "hermes.payroll-periods:create", resource: "PayrollCalendar:new1", actorEmail: "service:hermes" }) });
});

it("deletes a period after approval", async () => {
  mocks.remove.mockResolvedValue({ ok: true, title: "Dec 1" });
  const response = await deletePeriod(call("POST", "periods/delete", { periodId: "p1", approvalId }));
  expect(response.status).toBe(200);
  expect(persisted()).toHaveLength(1);
});

it("validates notes input and scope", async () => {
  expect((await putNote(call("PUT", "notes", { periodId: "p1", employeeId: "e1", note: "x" }))).status).toBe(400);
  configure(["payroll-notes:read"]);
  expect((await putNote(call("PUT", "notes", { periodId: "p1", employeeId: "e1", note: "x", expectedUpdatedAt: null }))).status).toBe(403);
});

it("returns 409 for a stale note and audits a saved one", async () => {
  mocks.employee.mockResolvedValue({ id: "e1" });
  mocks.saveNote.mockResolvedValueOnce({ ok: false, error: "This note changed." });
  const body = { periodId: "p1", employeeId: "e1", note: "Bonus", expectedUpdatedAt: null };
  expect((await putNote(call("PUT", "notes", body))).status).toBe(409);
  mocks.saveNote.mockResolvedValueOnce({ ok: true, updatedAt: revision });
  expect((await putNote(call("PUT", "notes", body))).status).toBe(200);
  expect(persisted()).toHaveLength(1);
});

it("pages notes with a cursor", async () => {
  mocks.period.mockResolvedValue({ payPeriodStart: revision, payPeriodEnd: revision });
  mocks.notes.mockResolvedValue([{ employeeId: "e1", note: "n", updatedAt: revision }]);
  const response = await readNotes(call("GET", "notes?periodId=p1"));
  expect((await response.json()).nextCursor).toBeNull();
  expect((await readNotes(call("GET", "notes"))).status).toBe(400);
});

it("downloads only a paystub that belongs to the employee and audits it", async () => {
  const pdf = Buffer.from("%PDF-1.4\n%%EOF\n");
  mocks.payroll.mockResolvedValueOnce(null);
  const params = { params: Promise.resolve({ id: "s1" }) };
  expect((await downloadStub(call("GET", "paystubs/s1/file?employeeId=e1"), params)).status).toBe(404);
  expect((await downloadStub(call("GET", "paystubs/s1/file"), params)).status).toBe(400);
  mocks.payroll.mockResolvedValueOnce({ title: "Stub", fileName: "e1/2026-11-01-x-paystub.pdf", fileType: "application/pdf" });
  mocks.object.mockResolvedValue({ stream: new Blob([pdf]).stream(), contentLength: pdf.byteLength });
  const response = await downloadStub(call("GET", "paystubs/s1/file?employeeId=e1"), params);
  expect(response.status).toBe(200);
  expect(mocks.audit).toHaveBeenCalledWith({ data: expect.objectContaining({ action: "hermes.paystubs:download", resource: "Payroll:s1" }) });
});

it("deletes a paystub only with a matching approval", async () => {
  mocks.claim.mockResolvedValueOnce(null);
  expect((await deleteStub(call("POST", "paystubs/delete", { paystubId: "s1", approvalId }))).status).toBe(409);
  mocks.payroll.mockResolvedValue({ id: "s1", employeeId: "e1", fileName: "e1/x.pdf", payPeriodEnd: revision, title: "t" });
  expect((await deleteStub(call("POST", "paystubs/delete", { paystubId: "s1", approvalId }))).status).toBe(200);
  expect(mocks.payrollDelete).toHaveBeenCalledWith({ where: { id: "s1" } });
  expect(persisted()).toHaveLength(1);
});

it("rejects an import request that is not multipart", async () => {
  expect((await importStubs(call("POST", "paystub-imports/import", {}))).status).toBe(400);
});
