import { createHash } from "node:crypto";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { GET as getCompanyDocumentFile } from "@/app/api/v1/company-documents/[versionId]/file/route";
import { GET as getCompanyDocuments } from "@/app/api/v1/company-documents/route";
import { GET as getEmployeeDocuments } from "@/app/api/v1/employee-documents/route";
import { GET as getLeaveBalances } from "@/app/api/v1/leave-balances/route";
import { GET as getLeaveRequests } from "@/app/api/v1/leave-requests/route";
import { GET as getReimbursements } from "@/app/api/v1/reimbursements/route";
import { db } from "@/lib/db";
import { getObjectStream } from "@/lib/storage";

vi.mock("@/lib/db", () => ({
  db: {
    auditLog: { create: vi.fn() },
    employee: { findUnique: vi.fn(), findMany: vi.fn() },
    leavePolicy: { findMany: vi.fn() },
    leaveRequest: { findMany: vi.fn() },
    leaveAdjustment: { findMany: vi.fn() },
    companyDocumentVersion: { findMany: vi.fn(), findFirst: vi.fn() },
  },
}));
vi.mock("@/lib/storage", () => ({ getObjectStream: vi.fn() }));
vi.mock("@/lib/rate-limit", () => ({ rateLimited: () => false }));

const token = "a".repeat(43);
const client = {
  id: "test-records",
  sha256: createHash("sha256").update(token).digest("hex"),
  expiresAt: "2099-01-01T00:00:00.000Z",
};
const fixtures = [
  { route: "leave-requests", relation: "leaveRequests", handler: getLeaveRequests },
  { route: "reimbursements", relation: "reimbursements", handler: getReimbursements },
  { route: "employee-documents", relation: "documents", handler: getEmployeeDocuments },
] as const;

function auth(scope: string, expiresAt = client.expiresAt) {
  vi.stubEnv("PERSONA_HERMES_CREDENTIALS", JSON.stringify([{ ...client, expiresAt, scopes: [scope] }]));
}

function request(route: string, query = "?employeeId=employee-1", authenticate = true) {
  return new Request(`https://persona.test/api/v1/${route}${query}`, {
    headers: authenticate ? { Authorization: `Bearer ${token}` } : undefined,
  });
}

beforeEach(() => vi.resetAllMocks());
afterEach(() => vi.unstubAllEnvs());

describe.each(fixtures)("$route", ({ handler, relation, route }) => {
  it("blocks another scope and unauthenticated requests before reading records", async () => {
    auth("employees:lookup");
    expect((await handler(request(route))).status).toBe(403);
    expect((await handler(request(route, "", false))).status).toBe(401);
    expect(db.employee.findUnique).not.toHaveBeenCalled();
  });

  it("validates identifiers and requires a known employee", async () => {
    auth(`${route}:read`);
    expect((await handler(request(route, "?employeeId=employee-1&after=%00"))).status).toBe(400);
    expect((await handler(request(route, ""))).status).toBe(400);
    expect(db.employee.findUnique).not.toHaveBeenCalled();
    vi.mocked(db.employee.findUnique).mockResolvedValue(null);
    expect((await handler(request(route))).status).toBe(404);
  });

  it("scopes the page query and records the audit outcome", async () => {
    auth(`${route}:read`);
    const value = {
      id: "record-1",
      startDate: new Date("2026-11-29"),
      endDate: new Date("2026-11-29"),
      expenseDate: new Date("2026-11-29"),
      paidDate: null,
    };
    vi.mocked(db.employee.findUnique).mockResolvedValue({
      [relation]: Array.from({ length: 51 }, (_, index) => ({ ...value, id: `record-${index + 1}` })),
    } as unknown as Awaited<ReturnType<typeof db.employee.findUnique>>);
    const response = await handler(request(route, "?employeeId=employee-1&after=record-0"));
    const data = await response.json();
    expect(response.status).toBe(200);
    expect(response.headers.get("Cache-Control")).toBe("no-store");
    expect(data[relation]).toHaveLength(50);
    expect(data.nextCursor).toBe("record-50");
    expect(db.employee.findUnique).toHaveBeenCalledWith({
      where: { id: "employee-1" },
      select: {
        [relation]: expect.objectContaining({ where: { id: { gt: "record-0" } }, orderBy: { id: "asc" }, take: 51 }),
      },
    });
    const selectedFields = vi.mocked(db.employee.findUnique).mock.calls[0][0].select?.[relation];
    expect(selectedFields).not.toHaveProperty("select.description");
    expect(selectedFields).not.toHaveProperty("select.reviewNotes");
    expect(selectedFields).not.toHaveProperty("select.fileUrl");
    expect(db.auditLog.create).toHaveBeenCalledWith({
      data: expect.objectContaining({
        action: `hermes.${route}:read`,
        resource: "Employee:employee-1",
        actorEmail: "service:hermes",
        diff: expect.objectContaining({ requestId: response.headers.get("X-Request-Id"), resultCount: 50, status: 200 }),
      }),
    });
  });
});

it("lists only approved, unarchived company versions intended for onboarding or benefits", async () => {
  auth("company-documents:read");
  vi.mocked(db.companyDocumentVersion.findMany).mockResolvedValue([]);
  const response = await getCompanyDocuments(request("company-documents", ""));
  expect(response.status).toBe(200);
  expect(await response.json()).toEqual({ versions: [], nextCursor: null });
  expect(db.companyDocumentVersion.findMany).toHaveBeenCalledWith(expect.objectContaining({
    where: {
      id: undefined,
      status: "APPROVED",
      document: { isArchived: false },
      OR: [
        { purpose: "ONBOARDING_TEMPLATE", document: { category: { in: ["ONBOARDING", "HANDBOOK"] } } },
        { purpose: "BENEFIT_RESOURCE", document: { category: "BENEFITS" } },
      ],
    },
    take: 51,
  }));
});

it("uses the existing leave-balance calculation under a separate permission", async () => {
  auth("leave-requests:read");
  const path = "leave-balances";
  const query = "?employeeId=employee-1&year=2026";
  expect((await getLeaveBalances(request(path, query))).status).toBe(403);
  expect(db.employee.findMany).not.toHaveBeenCalled();

  auth("leave-balances:read");
  expect((await getLeaveBalances(request(path, "?employeeId=employee-1&year=26"))).status).toBe(400);
  expect(db.employee.findMany).not.toHaveBeenCalled();
  vi.mocked(db.employee.findMany).mockResolvedValue([{
    id: "employee-1", dateOfHire: new Date("2020-01-01"),
  }] as Awaited<ReturnType<typeof db.employee.findMany>>);
  vi.mocked(db.leavePolicy.findMany).mockResolvedValue([]);
  vi.mocked(db.leaveRequest.findMany).mockResolvedValue([]);
  vi.mocked(db.leaveAdjustment.findMany).mockResolvedValue([]);
  const response = await getLeaveBalances(request(path, query));
  expect(response.status).toBe(200);
  expect(await response.json()).toMatchObject({
    employeeId: "employee-1", year: 2026, types: { ANNUAL: { pending: 0, taken: 0 } },
  });
  expect(db.leaveRequest.findMany).toHaveBeenCalledWith(expect.objectContaining({
    where: expect.objectContaining({ employeeId: { in: ["employee-1"] }, status: { in: ["PENDING", "APPROVED"] } }),
  }));
  expect(db.auditLog.create).toHaveBeenLastCalledWith({
    data: expect.objectContaining({
      action: "hermes.leave-balances:read",
      actorEmail: "service:hermes",
      resource: "Employee:employee-1",
      diff: expect.objectContaining({ status: 200, year: 2026 }),
    }),
  });
});

describe("company document download", () => {
  const contents = new TextEncoder().encode("Synthetic onboarding document");
  const version = {
    fileName: "company-library/document-1/version-1/form.txt",
    fileType: "text/plain; charset=utf-8",
    sizeBytes: contents.byteLength,
    sha256: createHash("sha256").update(contents).digest("hex"),
    document: { title: "Orientation form" },
  };

  function download() {
    return getCompanyDocumentFile(
      request("company-documents/version-1/file", ""),
      { params: Promise.resolve({ versionId: "version-1" }) },
    );
  }

  function stage(bytes = contents, sha256 = version.sha256) {
    vi.mocked(db.companyDocumentVersion.findFirst).mockResolvedValue({
      ...version, sha256,
    } as unknown as Awaited<ReturnType<typeof db.companyDocumentVersion.findFirst>>);
    vi.mocked(getObjectStream).mockResolvedValue({
      stream: new ReadableStream({
        start(controller) {
          controller.enqueue(bytes);
          controller.close();
        },
      }),
      contentType: version.fileType,
      contentLength: undefined,
    });
  }

  it("requires the download scope and a current credential before reading version metadata", async () => {
    auth("company-documents:read");
    expect((await download()).status).toBe(403);
    auth("company-documents:download", "2001-01-01T00:00:00.000Z");
    expect((await download()).status).toBe(401);
    expect(db.companyDocumentVersion.findFirst).not.toHaveBeenCalled();
    expect(getObjectStream).not.toHaveBeenCalled();
  });

  it("applies the list's visibility conditions before opening any storage object", async () => {
    auth("company-documents:download");
    vi.mocked(db.companyDocumentVersion.findFirst).mockResolvedValue(null);
    expect((await download()).status).toBe(404);
    expect(getObjectStream).not.toHaveBeenCalled();
    expect(db.companyDocumentVersion.findFirst).toHaveBeenCalledWith(expect.objectContaining({
      where: {
        id: "version-1",
        status: "APPROVED",
        document: { isArchived: false },
        OR: [
          { purpose: "ONBOARDING_TEMPLATE", document: { category: { in: ["ONBOARDING", "HANDBOOK"] } } },
          { purpose: "BENEFIT_RESOURCE", document: { category: "BENEFITS" } },
        ],
      },
    }));
  });

  it("returns an audited, verified attachment without revealing its storage key", async () => {
    auth("company-documents:download");
    stage();
    const response = await download();
    expect(response.status).toBe(200);
    expect(await response.text()).toBe("Synthetic onboarding document");
    expect(response.headers.get("Content-Disposition")).toContain('attachment; filename="Orientation form.txt"');
    expect(response.headers.get("Cache-Control")).toBe("no-store");
    expect(response.headers.get("X-Content-Type-Options")).toBe("nosniff");
    expect(getObjectStream).toHaveBeenCalledWith(`documents/${version.fileName}`);
    expect(db.auditLog.create).toHaveBeenLastCalledWith({
      data: expect.objectContaining({
        action: "hermes.company-documents:download",
        resource: "CompanyDocumentVersion:version-1",
        actorEmail: "service:hermes",
        diff: expect.objectContaining({ requestId: response.headers.get("X-Request-Id"), status: 200, sizeBytes: version.sizeBytes }),
      }),
    });
  });

  it("withholds bytes when the digest, size, or audit persistence fails", async () => {
    auth("company-documents:download");
    stage(contents, "0".repeat(64));
    expect((await download()).status).toBe(502);
    stage(new Uint8Array(contents.byteLength + 1));
    expect((await download()).status).toBe(502);
    stage();
    vi.mocked(db.auditLog.create).mockRejectedValueOnce(new Error("audit failure"));
    const response = await download();
    expect(response.status).toBe(503);
    expect(await response.text()).toBe("");
  });
});
