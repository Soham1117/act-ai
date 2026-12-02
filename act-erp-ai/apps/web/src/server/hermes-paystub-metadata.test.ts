import { createHash } from "node:crypto";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { GET } from "@/app/api/v1/payroll/paystubs/route";
import { db } from "@/lib/db";

vi.mock("@/lib/db", () => ({
  db: { auditLog: { create: vi.fn() }, employee: { findUnique: vi.fn() } },
}));
vi.mock("@/lib/rate-limit", () => ({ rateLimited: () => false }));

const token = "p".repeat(43);
const fixture = {
  id: "stub-01",
  payPeriodStart: new Date("2026-11-01T00:00:00Z"),
  payPeriodEnd: new Date("2026-11-14T00:00:00Z"),
  payDate: new Date("2026-11-20T00:00:00Z"),
  checkReference: "excluded",
  fileName: "excluded",
};

function scopes(...permissions: string[]) {
  vi.stubEnv("PERSONA_HERMES_CREDENTIALS", JSON.stringify([{
    id: "paystub-test",
    sha256: createHash("sha256").update(token).digest("hex"),
    expiresAt: "2099-01-01T00:00:00Z",
    scopes: permissions,
  }]));
}

function request(query = "employeeId=employee-1", authorized = true) {
  return new Request(`https://persona.test/api/v1/payroll/paystubs?${query}`, {
    headers: authorized ? { Authorization: `Bearer ${token}` } : undefined,
  });
}

function fixtureEmployee(payrollDocs: typeof fixture[]) {
  vi.mocked(db.employee.findUnique).mockResolvedValue(
    { payrollDocs } as unknown as Awaited<ReturnType<typeof db.employee.findUnique>>,
  );
}

beforeEach(() => vi.resetAllMocks());
afterEach(() => vi.unstubAllEnvs());

describe("employee paystub metadata", () => {
  it("requires authentication and the dedicated read scope", async () => {
    scopes("payroll-periods:read");
    expect((await GET(request(undefined, false))).status).toBe(401);
    expect((await GET(request())).status).toBe(403);
    expect(db.employee.findUnique).not.toHaveBeenCalled();
  });

  it.each(["", "employeeId=%00", "employeeId=employee-1&employeeId=employee-2", "employeeId=employee-1&after=%00", "employeeId=employee-1&after=valid&after=%21"])(
    "rejects an invalid owner or cursor before querying (%s)",
    async (query) => {
      scopes("paystubs:read");
      expect((await GET(request(query))).status).toBe(400);
      expect(db.employee.findUnique).not.toHaveBeenCalled();
    },
  );

  it("returns 404 for a missing employee", async () => {
    scopes("paystubs:read");
    vi.mocked(db.employee.findUnique).mockResolvedValue(null);
    expect((await GET(request())).status).toBe(404);
  });

  it("scopes and projects the query, returns at most 50 entries, and records access", async () => {
    scopes("paystubs:read");
    fixtureEmployee(Array.from({ length: 51 }, (_, index) => ({
      ...fixture,
      id: `stub-${String(index + 1).padStart(2, "0")}`,
    })));
    const response = await GET(request("employeeId=employee-1&after=stub-00"));
    expect(db.employee.findUnique).toHaveBeenCalledWith({
      where: { id: "employee-1" },
      select: { payrollDocs: {
        where: { id: { gt: "stub-00" }, category: { in: ["Pay Stub", "Paystub", "Pay-Stub"], mode: "insensitive" } },
        orderBy: { id: "asc" },
        take: 51,
        select: { id: true, payPeriodStart: true, payPeriodEnd: true, payDate: true },
      } },
    });
    expect(response.status).toBe(200);
    expect(response.headers.get("Cache-Control")).toBe("no-store");
    const body = await response.json();
    expect(body.employeeId).toBe("employee-1");
    expect(body.paystubs).toHaveLength(50);
    expect(body.nextCursor).toBe("stub-50");
    expect(body.paystubs[0]).toEqual({
      id: "stub-01", payPeriodStart: "2026-11-01", payPeriodEnd: "2026-11-14", payDate: "2026-11-20",
    });
    expect(db.auditLog.create).toHaveBeenCalledWith({
      data: expect.objectContaining({
        action: "hermes.paystubs:read",
        resource: "Employee:employee-1",
        actorEmail: "service:hermes",
        diff: expect.objectContaining({ resultCount: 50, status: 200, credentialId: "paystub-test", requestId: response.headers.get("X-Request-Id") }),
      }),
    });
  });

  it("does not release metadata if the audit record cannot be persisted", async () => {
    scopes("paystubs:read");
    fixtureEmployee([fixture]);
    vi.mocked(db.auditLog.create).mockRejectedValueOnce(new Error("Unavailable"));
    const response = await GET(request());
    expect(response.status).toBe(503);
    expect(await response.text()).toBe("");
  });
});
