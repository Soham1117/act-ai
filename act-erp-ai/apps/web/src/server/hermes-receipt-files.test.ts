import { createHash } from "node:crypto";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { GET as download } from "@/app/api/v1/reimbursements/receipts/[id]/file/route";
import { GET as list } from "@/app/api/v1/reimbursements/receipts/route";
import { db } from "@/lib/db";
import { getObjectStream } from "@/lib/storage";
import { UPLOAD_SPECS } from "@/lib/upload-validation";

vi.mock("@/lib/db", () => ({
  db: {
    auditLog: { create: vi.fn() },
    reimbursement: { findFirst: vi.fn() },
    reimbursementReceipt: { findFirst: vi.fn() },
  },
}));
vi.mock("@/lib/storage", () => ({ getObjectStream: vi.fn() }));
vi.mock("@/lib/rate-limit", () => ({ rateLimited: () => false }));

const token = "r".repeat(43);
const path = "https://persona.test/api/v1/reimbursements/receipts";
const query = "employeeId=employee-1&reimbursementId=claim-1";
const params = { params: Promise.resolve({ id: "receipt-1" }) };
const pdf = new TextEncoder().encode("%PDF-1.7\nFixture receipt");
const receipt = {
  fileName: "employee-1/123-0-receipt.pdf",
  originalName: "Receipt.pdf",
  fileSize: pdf.byteLength,
  mimeType: "application/pdf",
};

function auth(scope: string) {
  vi.stubEnv("PERSONA_HERMES_CREDENTIALS", JSON.stringify([{
    id: "receipt-test",
    sha256: createHash("sha256").update(token).digest("hex"),
    expiresAt: "2099-01-01T00:00:00Z",
    scopes: [scope],
  }]));
}

function request(downloadFile = false, params = query, authorized = true) {
  return new Request(`${path}${downloadFile ? "/receipt-1/file" : ""}?${params}`, {
    headers: authorized ? { Authorization: `Bearer ${token}` } : undefined,
  });
}

function mockReceipt(overrides: Partial<typeof receipt> = {}) {
  vi.mocked(db.reimbursementReceipt.findFirst).mockResolvedValue({
    ...receipt, ...overrides,
  } as Awaited<ReturnType<typeof db.reimbursementReceipt.findFirst>>);
}

function mockObject(bytes: Uint8Array, chunkLength = bytes.byteLength, contentLength: number | undefined = chunkLength) {
  vi.mocked(getObjectStream).mockResolvedValue({
    stream: new ReadableStream({
      start(controller) {
        for (let offset = 0; offset < bytes.byteLength; offset += chunkLength) {
          controller.enqueue(bytes.slice(offset, offset + chunkLength));
        }
        controller.close();
      },
    }),
    contentLength,
    contentType: "application/octet-stream",
  });
}

beforeEach(() => vi.resetAllMocks());
afterEach(() => vi.unstubAllEnvs());

describe("receipt metadata", () => {
  it("rejects unnamed credentials and a download-only scope before querying", async () => {
    auth("reimbursement-receipts:download");
    expect((await list(request(false, query, false))).status).toBe(401);
    expect((await list(request())).status).toBe(403);
    expect(db.reimbursement.findFirst).not.toHaveBeenCalled();
  });

  it("requires valid parent identifiers and a bounded cursor", async () => {
    auth("reimbursement-receipts:read");
    expect((await list(request(false, "employeeId=employee-1"))).status).toBe(400);
    expect((await list(request(false, `${query}&after=%00`))).status).toBe(400);
    expect(db.reimbursement.findFirst).not.toHaveBeenCalled();
  });

  it("returns 404 when the reimbursement does not belong to the employee", async () => {
    auth("reimbursement-receipts:read");
    vi.mocked(db.reimbursement.findFirst).mockResolvedValue(null);
    expect((await list(request())).status).toBe(404);
    expect(db.reimbursement.findFirst).toHaveBeenCalledWith(expect.objectContaining({
      where: { id: "claim-1", employeeId: "employee-1" },
    }));
  });

  it("returns only bounded receipt metadata and audits the result", async () => {
    auth("reimbursement-receipts:read");
    const records = Array.from({ length: 51 }, (_, i) => ({
      id: `receipt-${String(i + 1).padStart(2, "0")}`,
      fileSize: 123,
      mimeType: "application/pdf",
      uploadedAt: new Date("2026-12-01T00:00:00Z"),
    }));
    vi.mocked(db.reimbursement.findFirst).mockResolvedValue({
      receipts: records,
    } as unknown as Awaited<ReturnType<typeof db.reimbursement.findFirst>>);
    const response = await list(request(false, `${query}&after=receipt-00`));
    expect(response.status).toBe(200);
    expect(await response.json()).toEqual({
      employeeId: "employee-1",
      reimbursementId: "claim-1",
      receipts: records.slice(0, 50).map(({ uploadedAt, ...record }) => ({ ...record, uploadedAt: uploadedAt.toISOString() })),
      nextCursor: "receipt-50",
    });
    expect(db.reimbursement.findFirst).toHaveBeenCalledWith({
      where: { id: "claim-1", employeeId: "employee-1" },
      select: { receipts: {
        where: { id: { gt: "receipt-00" } },
        orderBy: { id: "asc" },
        take: 51,
        select: { id: true, fileSize: true, mimeType: true, uploadedAt: true },
      } },
    });
    expect(db.auditLog.create).toHaveBeenCalledWith(expect.objectContaining({
      data: expect.objectContaining({ action: "hermes.reimbursement-receipts:read", resource: "Reimbursement:claim-1" }),
    }));
  });
});

describe("receipt download", () => {
  it("rejects unauthenticated and metadata-only requests before reading anything", async () => {
    auth("reimbursement-receipts:read");
    expect((await download(request(true, query, false), params)).status).toBe(401);
    expect((await download(request(true), params)).status).toBe(403);
    expect(db.reimbursementReceipt.findFirst).not.toHaveBeenCalled();
    expect(getObjectStream).not.toHaveBeenCalled();
  });

  it("requires valid receipt, employee, and reimbursement IDs", async () => {
    auth("reimbursement-receipts:download");
    expect((await download(request(true, ""), params)).status).toBe(400);
    expect((await download(request(true), { params: Promise.resolve({ id: "/" }) })).status).toBe(400);
    expect(db.reimbursementReceipt.findFirst).not.toHaveBeenCalled();
  });

  it("does not read storage for missing or cross-owner receipts", async () => {
    auth("reimbursement-receipts:download");
    vi.mocked(db.reimbursementReceipt.findFirst).mockResolvedValue(null);
    expect((await download(request(true), params)).status).toBe(404);
    expect(db.reimbursementReceipt.findFirst).toHaveBeenCalledWith(expect.objectContaining({
      where: { id: "receipt-1", reimbursementId: "claim-1", reimbursement: { employeeId: "employee-1" } },
    }));
    expect(getObjectStream).not.toHaveBeenCalled();
  });

  it("refuses invalid sizes, mismatched storage namespaces, and wrong file types", async () => {
    auth("reimbursement-receipts:download");
    mockReceipt({ fileSize: UPLOAD_SPECS.receipt.maxBytes + 1 });
    expect((await download(request(true), params)).status).toBe(502);
    mockReceipt({ fileName: "employee-2/receipt.pdf" });
    expect((await download(request(true), params)).status).toBe(502);
    for (const fileName of ["employee-1/..", "employee-1/invalid\\receipt.pdf", "employee-1/invalid\nreceipt.pdf"]) {
      mockReceipt({ fileName });
      expect((await download(request(true), params)).status).toBe(502);
    }
    expect(getObjectStream).not.toHaveBeenCalled();

    mockReceipt();
    mockObject(new Uint8Array(pdf.byteLength));
    expect((await download(request(true), params)).status).toBe(502);
    mockObject(new Uint8Array(pdf.byteLength + 1), pdf.byteLength, pdf.byteLength);
    expect((await download(request(true), params)).status).toBe(502);
  });

  it("returns valid bytes as a hardened attachment after audit succeeds", async () => {
    auth("reimbursement-receipts:download");
    mockReceipt();
    mockObject(pdf, 7, pdf.byteLength);
    const response = await download(request(true), params);
    expect(response.status).toBe(200);
    expect(response.headers.get("Content-Type")).toBe("application/pdf");
    expect(response.headers.get("Content-Disposition")).toMatch(/^attachment; filename="Receipt\.pdf"/);
    expect(response.headers.get("X-Content-Type-Options")).toBe("nosniff");
    expect(response.headers.get("Cache-Control")).toBe("no-store");
    expect(response.headers.get("Content-Length")).toBe(String(pdf.byteLength));
    expect(new Uint8Array(await response.arrayBuffer())).toEqual(pdf);
    expect(getObjectStream).toHaveBeenCalledWith("reimbursement-receipts/employee-1/123-0-receipt.pdf");
    expect(db.auditLog.create).toHaveBeenCalledWith(expect.objectContaining({
      data: expect.objectContaining({
        action: "hermes.reimbursement-receipts:download",
        resource: "ReimbursementReceipt:receipt-1",
        diff: expect.objectContaining({ status: 200, sizeBytes: pdf.byteLength }),
      }),
    }));
  });

  it("withholds bytes when audit persistence fails", async () => {
    auth("reimbursement-receipts:download");
    mockReceipt();
    mockObject(pdf);
    vi.mocked(db.auditLog.create).mockRejectedValueOnce(new Error("audit offline"));
    const log = vi.spyOn(console, "error").mockImplementationOnce(() => {});
    try {
      const response = await download(request(true), params);
      expect(response.status).toBe(503);
      expect(await response.text()).toBe("");
    } finally {
      log.mockRestore();
    }
  });
});

