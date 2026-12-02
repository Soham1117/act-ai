import { createHash } from "node:crypto";
import { afterEach, beforeEach, expect, it, vi } from "vitest";
import { POST as importStubs } from "@/app/api/v1/payroll/paystub-imports/import/route";
import { hermesInputDigest } from "@/server/hermes-approval";
import { paystubImportApproval } from "@/server/hermes-payroll-paystubs";

const sourceHash = "a".repeat(64);
const approvalId = "33333333-3333-4333-8333-333333333333";
const row = (pageNumber: number, employeeId: string) => ({
  pageNumber, employeeId, payPeriodStart: "2026-11-16", payPeriodEnd: "2026-11-22",
  reviewToken: "b".repeat(64), confirmed: true as const, duplicateMode: "KEEP" as const,
});
const approved = { sourceHash, pageCount: 2, rows: [row(1, "employee-1"), row(2, "employee-2")] };

const mocks = vi.hoisted(() => ({
  audit: vi.fn(),
  transaction: vi.fn(),
  analyze: vi.fn(),
  saveInput: vi.fn(),
  stage: vi.fn(),
  commit: vi.fn(),
  periods: vi.fn(),
  remember: vi.fn(),
  deleteFile: vi.fn(),
  validate: vi.fn(),
  tx: {
    auditLog: { create: vi.fn() },
    hermesOperationApproval: { findUnique: vi.fn(), updateMany: vi.fn() },
    employee: { count: vi.fn(), findMany: vi.fn() },
  },
}));
vi.mock("@/lib/db", () => ({ db: { auditLog: { create: mocks.audit }, $transaction: mocks.transaction } }));
vi.mock("@/lib/rate-limit", () => ({ rateLimited: () => false }));
vi.mock("next/cache", () => ({ revalidatePath: vi.fn() }));
vi.mock("@/lib/storage", () => ({ deleteFile: mocks.deleteFile }));
vi.mock("@/lib/upload-validation", () => ({ UPLOAD_SPECS: { paystub: { maxBytes: 10_000_000 } }, validateUpload: mocks.validate }));
vi.mock("pdf-lib", () => ({ PDFDocument: { load: vi.fn(async () => ({})) } }));
vi.mock("@/server/paystub-analysis", () => ({ analyzePayrollSource: mocks.analyze }));
vi.mock("@/server/paystub-batch-import", () => ({ reviewedPageSaveInput: mocks.saveInput, rememberStubName: mocks.remember }));
vi.mock("@/server/paystub-persistence", () => ({ stagePayrollDocument: mocks.stage, commitPayrollDocumentInTx: mocks.commit }));
vi.mock("@/server/paystub-periods", () => ({ ensureImportPeriods: mocks.periods }));

const token = "P".repeat(43);

async function post(input: unknown) {
  const form = new FormData();
  form.set("file", new Blob(["%PDF-1.7"], { type: "application/pdf" }), "stubs.pdf");
  form.set("input", JSON.stringify(input));
  const encoded = new Response(form);
  const bytes = await encoded.arrayBuffer();
  return importStubs(new Request("https://persona.test/api/v1/payroll/paystub-imports/import", {
    method: "POST",
    headers: { Authorization: `Bearer ${token}`, "Content-Type": encoded.headers.get("content-type")!, "Content-Length": String(bytes.byteLength) },
    body: bytes,
  }));
}

beforeEach(() => {
  vi.resetAllMocks();
  vi.stubEnv("PERSONA_HERMES_CREDENTIALS", JSON.stringify([{
    id: "import-key", sha256: createHash("sha256").update(token).digest("hex"), scopes: ["paystub-imports:import"], expiresAt: "2099-01-01T00:00:00Z",
  }]));
  mocks.transaction.mockImplementation((run) => run(mocks.tx));
  mocks.validate.mockReturnValue({ ok: true, sha256: sourceHash });
  mocks.analyze.mockResolvedValue({
    sourceHash, pageCount: 2,
    pages: [1, 2].map((pageNumber) => ({ pageNumber, parsed: { payDate: "2026-11-27", employeeName: "Stub Name" }, match: { nameOk: true } })),
  });
  mocks.saveInput.mockImplementation(async (actor, _preview, _pdf, _file, decision) => ({ actor, employeeId: decision.employeeId, provenance: { sourcePage: decision.pageNumber } }));
  mocks.stage.mockImplementation(async (input) => ({ path: `staged-${input.provenance.sourcePage}`, sha: "c".repeat(64) }));
  mocks.commit
    .mockResolvedValueOnce({ result: { pageNumber: 1, status: "SAVED", id: "stub-1" }, oldPath: "old-object" })
    .mockResolvedValueOnce({ result: { pageNumber: 2, status: "EXISTING", id: "stub-2" }, oldPath: null });
  mocks.tx.hermesOperationApproval.findUnique.mockResolvedValue({
    id: approvalId, operation: "paystub-imports:import", targetId: sourceHash, intent: "import",
    inputDigest: hermesInputDigest(approved), approvedById: "admin-1",
  });
  mocks.tx.hermesOperationApproval.updateMany.mockResolvedValue({ count: 1 });
  mocks.periods.mockResolvedValue({ created: [], existing: 1, skipped: [] });
  mocks.deleteFile.mockResolvedValue(undefined);
});
afterEach(() => vi.unstubAllEnvs());

it("claims the approval, saves every page and writes the audit in one transaction", async () => {
  const response = await post({ ...approved, approvalId });
  expect(response.status).toBe(200);
  expect((await response.json()).results.map((result: { status: string }) => result.status)).toEqual(["SAVED", "EXISTING"]);
  expect(mocks.transaction).toHaveBeenCalledTimes(1);
  expect(mocks.tx.hermesOperationApproval.updateMany).toHaveBeenCalledTimes(1);
  expect(mocks.commit).toHaveBeenCalledTimes(2);
  for (const [tx, input] of mocks.commit.mock.calls) {
    expect(tx).toBe(mocks.tx);
    expect(input.actor).toEqual({ id: "admin-1", email: "service:hermes", employeeId: null });
  }
  expect(mocks.tx.auditLog.create).toHaveBeenCalledWith({ data: expect.objectContaining({
    action: "hermes.paystub-imports:import",
    diff: expect.objectContaining({ approvalId, approvedById: "admin-1", saved: 1, existing: 1 }),
  }) });
  expect(mocks.audit).not.toHaveBeenCalled();
  // The already-saved page's staged object and the replaced object are removed after commit; the new one is kept.
  expect(mocks.deleteFile.mock.calls.map(([, path]) => path).sort()).toEqual(["old-object", "staged-2"]);
  expect(mocks.periods).toHaveBeenCalledWith("admin-1", expect.any(Array));
});

it("rejects an approval for different decisions and removes every staged object", async () => {
  const changed = { ...approved, rows: [row(1, "employee-2"), row(2, "employee-1")] };
  const response = await post({ ...changed, approvalId });
  expect(response.status).toBe(409);
  expect(mocks.commit).not.toHaveBeenCalled();
  expect(mocks.tx.hermesOperationApproval.updateMany).not.toHaveBeenCalled();
  expect(mocks.deleteFile.mock.calls.map(([, path]) => path).sort()).toEqual(["staged-1", "staged-2"]);
});

it("rolls back the whole import when one page fails to save", async () => {
  mocks.commit.mockReset();
  mocks.commit
    .mockResolvedValueOnce({ result: { pageNumber: 1, status: "SAVED", id: "stub-1" }, oldPath: null })
    .mockRejectedValueOnce(new Error("Duplicate pay document: a document already exists for this employee and period."));
  const response = await post({ ...approved, approvalId });
  expect(response.status).toBe(422);
  expect(await response.json()).toMatchObject({ pageNumber: 2, error: expect.stringMatching(/^Page 2: Duplicate pay document/) });
  expect(mocks.tx.auditLog.create).not.toHaveBeenCalled();
  expect(mocks.periods).not.toHaveBeenCalled();
  expect(mocks.deleteFile.mock.calls.map(([, path]) => path).sort()).toEqual(["staged-1", "staged-2"]);
});

it("stops before staging when a page fails the reviewer rules", async () => {
  mocks.saveInput.mockRejectedValueOnce(new Error("Enter a reason confirming this employee match before saving."));
  const response = await post({ ...approved, approvalId });
  expect(response.status).toBe(422);
  expect(mocks.stage).not.toHaveBeenCalled();
  expect(mocks.transaction).not.toHaveBeenCalled();
});

it("rejects a different file, a changed page count, and malformed input", async () => {
  mocks.validate.mockReturnValueOnce({ ok: true, sha256: "d".repeat(64) });
  expect((await post({ ...approved, approvalId })).status).toBe(409);
  mocks.analyze.mockResolvedValueOnce({ sourceHash, pageCount: 3, pages: [] });
  expect((await post({ ...approved, approvalId })).status).toBe(409);
  expect((await post({ ...approved, decisionsSha256: "e".repeat(64), approvalId })).status).toBe(400);
  expect(mocks.stage).not.toHaveBeenCalled();
});

it("shows the admin the page-to-employee mapping and refuses ineligible employees", async () => {
  mocks.tx.employee.findMany.mockResolvedValue([{ id: "employee-1", name: "Ada Lovelace" }, { id: "employee-2", name: "Grace Hopper" }]);
  const summary = await paystubImportApproval.describe!(mocks.tx as never, sourceHash, approved);
  expect(summary).toContain("Page 1 → Ada Lovelace, 2026-11-16 to 2026-11-22");
  expect(summary).toContain("Page 2 → Grace Hopper");

  mocks.tx.employee.count.mockResolvedValue(2);
  expect(await paystubImportApproval.currentRevision(mocks.tx as never, sourceHash, approved)).toEqual({ revision: null });
  mocks.tx.employee.count.mockResolvedValue(1);
  expect(await paystubImportApproval.currentRevision(mocks.tx as never, sourceHash, approved)).toBeNull();
  expect(await paystubImportApproval.currentRevision(mocks.tx as never, sourceHash, { ...approved, pageCount: 1 })).toBeNull();
});
