import { createHash } from "node:crypto";
import { afterEach, beforeEach, expect, it, vi } from "vitest";
import { GET } from "@/app/api/v1/reporting/employees/route";
import { GET as getDepartments } from "@/app/api/v1/departments/route";
import { GET as getJobCodes } from "@/app/api/v1/job-codes/route";
import { POST } from "@/app/api/v1/reporting/timesheets/export/route";
import { GET as getContractWorkers } from "@/app/api/v1/reporting/contract-workers/route";
import { POST as postContractTimesheet } from "@/app/api/v1/reporting/contract-timesheets/export/route";
import { readSheetRows } from "@/test-utils/read-xlsx";
import { GET as getSchedules } from "@/app/api/v1/schedules/route";
import { GET as getTimeEntries } from "@/app/api/v1/time-entries/route";
import { db } from "@/lib/db";
import { rateLimited } from "@/lib/rate-limit";

vi.mock("@/lib/db", () => ({
  db: {
    auditLog: { create: vi.fn() },
    jobCode: { findMany: vi.fn() },
    department: { findMany: vi.fn() },
    employee: { findMany: vi.fn(), findUnique: vi.fn() },
    timeEntry: { findMany: vi.fn() },
    contractWorker: { findMany: vi.fn(), findUnique: vi.fn() },
    contractTimeEntry: { findMany: vi.fn() },
  },
}));
vi.mock("@/lib/rate-limit", () => ({ rateLimited: vi.fn(() => false) }));

const token = "A".repeat(43);
function configure(scopes: string[], expiresAt = "2099-01-01T00:00:00Z") {
  vi.stubEnv("PERSONA_HERMES_CREDENTIALS", JSON.stringify([{
    id: "test-key",
    sha256: createHash("sha256").update(token).digest("hex"),
    expiresAt,
    scopes,
  }]));
}

function lookup(query = "Ada", authenticated = true) {
  return GET(new Request(`https://persona.test/api/v1/reporting/employees?q=${query}`, {
    headers: authenticated ? { Authorization: `Bearer ${token}` } : {},
  }));
}

function download(from: string, to: string) {
  return POST(new Request("https://persona.test/api/v1/reporting/timesheets/export", {
    method: "POST",
    headers: { Authorization: `Bearer ${token}` },
    body: JSON.stringify({ employeeId: "employee-1", from, to }),
  }));
}

beforeEach(() => {
  vi.resetAllMocks();
  configure(["employees:lookup", "timesheets:export"]);
});
afterEach(() => vi.unstubAllEnvs());

it("denies missing, expired and wrong-scope credentials before querying employees", async () => {
  expect((await lookup("Ada", false)).status).toBe(401);
  configure(["employees:lookup"], "2000-01-01T00:00:00Z");
  expect((await lookup()).status).toBe(401);
  configure(["timesheets:export"]);
  expect((await lookup()).status).toBe(403);
  expect(db.employee.findMany).not.toHaveBeenCalled();
  expect(db.auditLog.create).toHaveBeenCalledTimes(3);
});

it("audits a bounded lookup under the Hermes identity", async () => {
  vi.mocked(db.employee.findMany).mockResolvedValue([
    { id: "employee-1", name: "Ada Example", employeeId: "EMP-1" },
  ] as Awaited<ReturnType<typeof db.employee.findMany>>);
  expect((await lookup("%25%25%25")).status).toBe(400);
  const response = await lookup();
  expect(await response.json()).toEqual({
    employees: [{ employeeId: "employee-1", name: "Ada Example" }],
    hasMore: false,
  });
  expect(response.headers.get("cache-control")).toBe("no-store");
  expect(db.auditLog.create).toHaveBeenLastCalledWith({
    data: expect.objectContaining({
      actorEmail: "service:hermes",
      resource: "Employee:employee-1",
      diff: expect.objectContaining({ credentialId: "test-key", requestId: response.headers.get("x-request-id"), status: 200 }),
    }),
  });
});

it("rejects invalid and oversized dates and keeps the Monday overtime lookback for a valid request", async () => {
  expect((await download("2026-02-30", "2026-03-01")).status).toBe(400);
  expect((await download("2026-11-01", "2026-12-02")).status).toBe(400);
  expect((await download("2026-11-05", "2026-11-04")).status).toBe(400);
  expect(db.employee.findUnique).not.toHaveBeenCalled();
  vi.mocked(db.employee.findUnique).mockResolvedValue({
    name: "Ada Example", employeeId: "EMP-1", compensationType: "HOURLY_RATE",
  } as Awaited<ReturnType<typeof db.employee.findUnique>>);
  vi.mocked(db.timeEntry.findMany).mockResolvedValue([]);
  expect((await download("2026-11-04", "2026-11-07")).status).toBe(204);
  expect(db.timeEntry.findMany).toHaveBeenCalledWith(expect.objectContaining({
    where: { employeeId: "employee-1", date: { gte: new Date("2026-11-02"), lte: new Date("2026-11-07") } },
  }));
});

it("withholds data when the required audit record cannot be persisted", async () => {
  vi.mocked(db.employee.findMany).mockResolvedValue([]);
  vi.mocked(db.auditLog.create).mockRejectedValueOnce(new Error("Unavailable"));
  expect((await lookup()).status).toBe(503);
});

it("returns a readable workbook with the official filename and audits the export", async () => {
  vi.mocked(db.employee.findUnique).mockResolvedValue({
    name: "Ada Example", employeeId: "EMP-1", compensationType: "HOURLY_RATE",
  } as Awaited<ReturnType<typeof db.employee.findUnique>>);
  vi.mocked(db.timeEntry.findMany).mockResolvedValue([{
    id: "entry-1",
    date: new Date("2026-11-04"),
    clockIn: new Date("2026-11-04T14:00:00Z"),
    clockOut: new Date("2026-11-04T22:00:00Z"),
    totalWorkMin: 480,
    jobCode: "SHOP",
    approvalStatus: "APPROVED",
  }] as Awaited<ReturnType<typeof db.timeEntry.findMany>>);
  const response = await download("2026-11-04", "2026-11-07");
  expect(response.status).toBe(200);
  expect(response.headers.get("content-disposition")).toContain("employee-hours-Ada-Example-2026-11-04-to-2026-11-07.xlsx");
  const Zip = (await import("adm-zip")).default;
  const workbook = new Zip(Buffer.from(await response.arrayBuffer()));
  expect(workbook.readAsText("xl/worksheets/sheet1.xml")).toContain("Ada Example");
  expect(db.auditLog.create).toHaveBeenLastCalledWith({
    data: expect.objectContaining({
      actorEmail: "service:hermes",
      resource: "Employee:employee-1",
      diff: expect.objectContaining({ status: 200, entryCount: 1 }),
    }),
  });
});

it("throttles rejected traffic without writing another audit row", async () => {
  vi.mocked(rateLimited).mockImplementation((key) => key === "hermes:unauthenticated");
  expect((await lookup("Ada", false)).status).toBe(429);
  expect(db.auditLog.create).not.toHaveBeenCalled();
  vi.mocked(db.employee.findMany).mockResolvedValue([]);
  expect((await lookup()).status).toBe(200);
});

it("requires the job-code scope before querying the catalog", async () => {
  const response = await listJobCodes();
  expect(response.status).toBe(403);
  expect(db.jobCode.findMany).not.toHaveBeenCalled();
});

it("returns a bounded job-code page and attributes the catalog read to Hermes", async () => {
  configure(["job-codes:read"]);
  vi.mocked(db.jobCode.findMany).mockResolvedValue(Array.from({ length: 51 }, (_, index) => ({
    id: `job-${index}`,
    code: `CODE-${String(index + 1).padStart(2, "0")}`,
    title: `Job ${index}`,
    isActive: true,
    isDefault: false,
    departmentId: null,
  })) as Awaited<ReturnType<typeof db.jobCode.findMany>>);

  expect((await listJobCodes("?after=")).status).toBe(400);
  const response = await listJobCodes("?after=CODE-00");
  const result = await response.json();
  expect(result.jobCodes).toHaveLength(50);
  expect(result.nextCursor).toBe("CODE-50");
  expect(db.jobCode.findMany).toHaveBeenCalledWith({
    where: { code: { gt: "CODE-00" } },
    orderBy: { code: "asc" },
    take: 51,
    select: { id: true, code: true, title: true, description: true, isActive: true, isDefault: true, departmentId: true, updatedAt: true },
  });
  expect(db.auditLog.create).toHaveBeenLastCalledWith({
    data: expect.objectContaining({
      action: "hermes.job-codes:read",
      actorEmail: "service:hermes",
      resource: "JobCode",
      diff: expect.objectContaining({ resultCount: 50, status: 200 }),
    }),
  });
});

function listJobCodes(query = "") {
  return getJobCodes(new Request(`https://persona.test/api/v1/job-codes${query}`, {
    headers: { Authorization: `Bearer ${token}` },
  }));
}

it("keeps department access separate from job-code access", async () => {
  configure(["job-codes:read"]);
  expect((await listDepartments()).status).toBe(403);
  expect(db.department.findMany).not.toHaveBeenCalled();
});

it("returns a bounded department page and audits the catalog read", async () => {
  configure(["departments:read"]);
  vi.mocked(db.department.findMany).mockResolvedValue(Array.from({ length: 51 }, (_, index) => ({
    id: `department-${index}`,
    name: `Department ${String(index + 1).padStart(2, "0")}`,
    code: null,
  })) as Awaited<ReturnType<typeof db.department.findMany>>);

  expect((await listDepartments("?after=%00")).status).toBe(400);
  expect(db.department.findMany).not.toHaveBeenCalled();

  const response = await listDepartments("?after=Department+00");
  const result = await response.json();
  expect(result.departments).toHaveLength(50);
  expect(result.departments[0]).toEqual({ id: "department-0", name: "Department 01", code: null });
  expect(result.nextCursor).toBe("Department 50");
  expect(db.department.findMany).toHaveBeenCalledWith({
    where: { name: { gt: "Department 00" } },
    orderBy: { name: "asc" },
    take: 51,
    select: { id: true, name: true, code: true, description: true, updatedAt: true },
  });
  expect(db.auditLog.create).toHaveBeenLastCalledWith({
    data: expect.objectContaining({
      action: "hermes.departments:read",
      actorEmail: "service:hermes",
      resource: "Department",
      diff: expect.objectContaining({ resultCount: 50, status: 200 }),
    }),
  });
});

function listDepartments(query = "") {
  return getDepartments(new Request(`https://persona.test/api/v1/departments${query}`, {
    headers: { Authorization: `Bearer ${token}` },
  }));
}

it("keeps contractor reporting separate from employee reporting", async () => {
  expect((await lookupContractor()).status).toBe(403);
  expect((await exportContractor()).status).toBe(403);
  expect(db.contractWorker.findMany).not.toHaveBeenCalled();
  expect(db.contractWorker.findUnique).not.toHaveBeenCalled();
});

it("returns the contractor ID and disambiguates matches without exposing contact details", async () => {
  configure(["contract-workers:lookup"]);
  vi.mocked(db.contractWorker.findMany).mockResolvedValue([
    { id: "worker-1", name: "Pat Example", workerId: "CW-0001" },
    { id: "worker-2", name: "Pat Example", workerId: "CW-0002" },
  ] as Awaited<ReturnType<typeof db.contractWorker.findMany>>);

  const response = await lookupContractor();
  expect(await response.json()).toEqual({
    workers: [
      { workerId: "worker-1", name: "Pat Example", workerNumber: "CW-0001" },
      { workerId: "worker-2", name: "Pat Example", workerNumber: "CW-0002" },
    ],
    hasMore: false,
  });
});

it("exports a single contractor using the existing workbook and audits its date range", async () => {
  configure(["contract-timesheets:export"]);
  vi.mocked(db.contractWorker.findUnique).mockResolvedValue({
    name: "Pat Example", workerId: "CW-0001",
  } as Awaited<ReturnType<typeof db.contractWorker.findUnique>>);
  const fixture = ["2026-11-06", "2026-11-05", "2026-11-04", "2026-11-03", "2026-11-02"].map((day, index) => ({
    id: `entry-${index}`,
    contractWorkerId: "worker-1",
    contractWorker: { name: "Pat Example" },
    date: new Date(day),
    clockIn: new Date(`${day}T13:00:00Z`),
    clockOut: null,
    totalWorkMin: index ? 600 : 120,
    jobCode: "SHOP",
    approvalStatus: "APPROVED" as const,
  }));
  vi.mocked(db.contractTimeEntry.findMany).mockResolvedValue(
    fixture as unknown as Awaited<ReturnType<typeof db.contractTimeEntry.findMany>>,
  );

  expect((await exportContractor("2026-12-07")).status).toBe(400);
  expect(db.contractWorker.findUnique).not.toHaveBeenCalled();
  const response = await exportContractor();
  expect(response.status).toBe(200);
  expect(response.headers.get("content-disposition")).toContain("contract-hours-Pat-Example-2026-11-06-to-2026-11-06.xlsx");
  expect(readSheetRows(Buffer.from(await response.arrayBuffer()))).toContainEqual([
    "Pat Example", "11/2/2026", "2:00", "0:00", "2:00",
  ]);
  expect(db.contractTimeEntry.findMany).toHaveBeenCalledWith(expect.objectContaining({
    where: { contractWorkerId: "worker-1", date: { gte: new Date("2026-11-02"), lte: new Date("2026-11-06") } },
  }));
  expect(db.auditLog.create).toHaveBeenLastCalledWith({
    data: expect.objectContaining({
      action: "hermes.contract-timesheets:export",
      actorEmail: "service:hermes",
      resource: "ContractWorker:worker-1",
      diff: expect.objectContaining({ status: 200, from: "2026-11-06", to: "2026-11-06" }),
    }),
  });

  vi.mocked(db.contractTimeEntry.findMany).mockResolvedValue(fixture.slice(1) as unknown as Awaited<ReturnType<typeof db.contractTimeEntry.findMany>>);
  expect((await exportContractor()).status).toBe(204);
});

function lookupContractor() {
  return getContractWorkers(new Request("https://persona.test/api/v1/reporting/contract-workers?q=Pat", {
    headers: { Authorization: `Bearer ${token}` },
  }));
}

function exportContractor(to = "2026-11-06") {
  return postContractTimesheet(new Request("https://persona.test/api/v1/reporting/contract-timesheets/export", {
    method: "POST",
    headers: { Authorization: `Bearer ${token}` },
    body: JSON.stringify({ workerId: "worker-1", from: "2026-11-06", to }),
  }));
}

it("requires the schedule scope and validates the date range before looking up an employee", async () => {
  expect((await listShifts()).status).toBe(403);
  configure(["schedules:read"]);
  expect((await listShifts("2026-12-31")).status).toBe(400);
  expect(db.employee.findUnique).not.toHaveBeenCalled();
});

it("returns one employee's shifts using the calendar rule for overnight shifts", async () => {
  configure(["schedules:read"]);
  const shift = {
    id: "shift-1", date: new Date("2026-11-28"), startTime: "22:00", endTime: "06:00", jobCode: "SHOP",
  };
  vi.mocked(db.employee.findUnique).mockResolvedValue({
    schedules: [shift],
  } as unknown as Awaited<ReturnType<typeof db.employee.findUnique>>);

  const response = await listShifts();
  expect(await response.json()).toEqual({
    employeeId: "employee-1",
    timeZone: "America/Chicago",
    shifts: [{ ...shift, date: "2026-11-28", endDate: "2026-11-29" }],
  });
  expect(db.employee.findUnique).toHaveBeenCalledWith({
    where: { id: "employee-1" },
    select: {
      schedules: {
        where: { date: { gte: new Date("2026-11-23"), lte: new Date("2026-11-28") } },
        orderBy: [{ date: "asc" }, { startTime: "asc" }, { id: "asc" }],
        take: 201,
        select: { id: true, date: true, startTime: true, endTime: true, jobCode: true, updatedAt: true },
      },
    },
  });
  expect(db.auditLog.create).toHaveBeenLastCalledWith({
    data: expect.objectContaining({
      action: "hermes.schedules:read",
      actorEmail: "service:hermes",
      resource: "Employee:employee-1",
      diff: expect.objectContaining({ status: 200, resultCount: 1, from: "2026-11-23", to: "2026-11-28" }),
    }),
  });
});

it("distinguishes missing employees, empty schedules, and result limits", async () => {
  configure(["schedules:read"]);
  const employee = vi.mocked(db.employee.findUnique);
  employee.mockResolvedValueOnce(null);
  employee.mockResolvedValueOnce({ schedules: [] } as unknown as Awaited<ReturnType<typeof db.employee.findUnique>>);
  employee.mockResolvedValueOnce({ schedules: Array(201).fill({}) } as unknown as Awaited<ReturnType<typeof db.employee.findUnique>>);

  expect((await listShifts()).status).toBe(404);
  const empty = await listShifts();
  expect(empty.status).toBe(200);
  expect((await empty.json()).shifts).toEqual([]);
  expect((await listShifts()).status).toBe(422);
});

function listShifts(to = "2026-11-28") {
  return getSchedules(new Request(`https://persona.test/api/v1/schedules?employeeId=employee-1&from=2026-11-23&to=${to}`, {
    headers: { Authorization: `Bearer ${token}` },
  }));
}

it("requires its own time-entry permission and validates the date range", async () => {
  configure(["schedules:read"]);
  expect((await listTimeEntries()).status).toBe(403);
  configure(["time-entries:read"]);
  expect((await listTimeEntries("2026-12-31")).status).toBe(400);
  expect(db.employee.findUnique).not.toHaveBeenCalled();
});

it("lists and audits one employee's recorded time, preserving an open entry", async () => {
  configure(["time-entries:read"]);
  const entry = {
    id: "entry-1", date: new Date("2026-11-23"), clockIn: new Date("2026-11-24T04:00:00Z"),
    clockOut: null, totalBreakMin: 0, totalWorkMin: 0, jobCode: "SHOP",
    status: "ACTIVE", approvalStatus: "PENDING",
  };
  vi.mocked(db.employee.findUnique).mockResolvedValue({
    timeEntries: [entry],
  } as unknown as Awaited<ReturnType<typeof db.employee.findUnique>>);
  const response = await listTimeEntries();
  expect(await response.json()).toEqual({
    employeeId: "employee-1",
    timeZone: "America/Chicago",
    entries: [{ ...entry, date: "2026-11-23", clockIn: "2026-11-24T04:00:00.000Z" }],
  });
  expect(db.employee.findUnique).toHaveBeenCalledWith({
    where: { id: "employee-1" },
    select: {
      timeEntries: {
        where: { date: { gte: new Date("2026-11-23"), lte: new Date("2026-11-28") } },
        orderBy: [{ date: "asc" }, { clockIn: "asc" }, { id: "asc" }],
        take: 201,
        select: {
          id: true, date: true, clockIn: true, clockOut: true, totalBreakMin: true,
          totalWorkMin: true, jobCode: true, status: true, approvalStatus: true,
        },
      },
    },
  });
  expect(db.auditLog.create).toHaveBeenLastCalledWith({
    data: expect.objectContaining({
      action: "hermes.time-entries:read",
      actorEmail: "service:hermes",
      resource: "Employee:employee-1",
      diff: expect.objectContaining({ status: 200, resultCount: 1, from: "2026-11-23", to: "2026-11-28" }),
    }),
  });
});

function listTimeEntries(to = "2026-11-28") {
  return getTimeEntries(new Request(`https://persona.test/api/v1/time-entries?employeeId=employee-1&from=2026-11-23&to=${to}`, {
    headers: { Authorization: `Bearer ${token}` },
  }));
}
