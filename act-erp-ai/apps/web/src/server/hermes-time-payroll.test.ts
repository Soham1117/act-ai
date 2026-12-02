import { createHash } from "node:crypto";
import { afterEach, beforeEach, expect, it, vi } from "vitest";
import { GET as listPayrollPeriods } from "@/app/api/v1/payroll/periods/route";
import { GET as exportPayrollWorkbook } from "@/app/api/v1/payroll/workbook/route";
import { GET as getCorrectionContext } from "@/app/api/v1/time-entries/correction-context/route";
import { GET as listTimeApprovals } from "@/app/api/v1/time-entries/approvals/route";
import { GET as listTeamSchedules } from "@/app/api/v1/schedules/team/route";

const mocks = vi.hoisted(() => ({
  audit: vi.fn(),
  periods: vi.fn(),
  period: vi.fn(),
  timeEntries: vi.fn(),
  timeEntry: vi.fn(),
  schedules: vi.fn(),
  workbook: vi.fn(),
}));
vi.mock("@/lib/db", () => ({
  db: {
    auditLog: { create: mocks.audit },
    payrollCalendar: { findMany: mocks.periods, findFirst: mocks.period },
    timeEntry: { findMany: mocks.timeEntries, findUnique: mocks.timeEntry },
    schedule: { findMany: mocks.schedules },
  },
}));
vi.mock("@/lib/rate-limit", () => ({ rateLimited: () => false }));
vi.mock("@/server/payroll-workbook-data", () => ({ loadPayrollWorkbook: mocks.workbook }));

const token = "T".repeat(43);
const sha256 = createHash("sha256").update(token).digest("hex");
const requestId = "test-payroll-key";

function configure(scopes: string[]) {
  vi.stubEnv("PERSONA_HERMES_CREDENTIALS", JSON.stringify([
    { id: requestId, sha256, scopes, expiresAt: "2099-01-01T00:00:00Z" },
  ]));
}

function request(path: string) {
  return new Request(`https://persona.test/api/v1/${path}`, {
    headers: { Authorization: `Bearer ${token}` },
  });
}

beforeEach(() => {
  vi.resetAllMocks();
  configure(["schedules:read", "time-entries:read", "timesheets:export"]);
});
afterEach(() => vi.unstubAllEnvs());

it("requires separate access for payroll exports, time approvals and department schedules", async () => {
  expect((await listPayrollPeriods(request("payroll/periods?from=2026-11-01&to=2026-11-30"))).status).toBe(403);
  expect((await exportPayrollWorkbook(request("payroll/workbook?periodId=period-1"))).status).toBe(403);
  expect((await listTimeApprovals(request("time-entries/approvals?from=2026-11-01&to=2026-11-30"))).status).toBe(403);
  expect((await listTeamSchedules(request("schedules/team?departmentId=dept-1&from=2026-11-01&to=2026-11-30"))).status).toBe(403);
  expect(mocks.periods).not.toHaveBeenCalled();
  expect(mocks.workbook).not.toHaveBeenCalled();
  expect(mocks.timeEntries).not.toHaveBeenCalled();
  expect(mocks.schedules).not.toHaveBeenCalled();
});

it("uses the payroll calendar's review state and audits the pay-date window", async () => {
  configure(["payroll-periods:read"]);
  mocks.periods.mockResolvedValue([{
    id: "period-1", title: "Payroll 1", payPeriodStart: new Date("2021-01-04"),
    payPeriodEnd: new Date("2021-01-17"), payDate: new Date("2021-01-22"), closedAt: null,
  }]);
  mocks.timeEntries.mockResolvedValue([
    { date: new Date("2021-01-17"), clockOut: new Date("2021-01-17T19:00Z"), status: "COMPLETED" },
    { date: new Date("2021-01-04"), clockOut: null, status: "ACTIVE" },
  ]);

  const response = await listPayrollPeriods(request("payroll/periods?from=2021-01-20&to=2021-01-25"));
  expect(await response.json()).toEqual({
    periods: [{
      id: "period-1", title: "Payroll 1", from: "2021-01-04", to: "2021-01-17",
      payDate: "2021-01-22", state: "REVIEW", pending: 1, open: 1,
    }],
  });
  expect(mocks.periods).toHaveBeenCalledWith(expect.objectContaining({
    where: { payDate: { gte: new Date("2021-01-20"), lte: new Date("2021-01-25") } }, take: 31,
  }));
  expect(mocks.audit).toHaveBeenLastCalledWith({
    data: expect.objectContaining({
      action: "hermes.payroll-periods:read", actorEmail: "service:hermes", resource: "PayrollCalendar",
      diff: expect.objectContaining({ from: "2021-01-20", to: "2021-01-25", status: 200, resultCount: 1 }),
    }),
  });
});

it("bounds the requested payroll workbook and returns the existing workbook with audit metadata", async () => {
  configure(["payroll-workbooks:export"]);
  expect((await exportPayrollWorkbook(request("payroll/workbook?periodId=period-1&count=7"))).status).toBe(400);
  expect(mocks.workbook).not.toHaveBeenCalled();
  mocks.workbook.mockResolvedValue({
    xlsx: Buffer.from([80, 75]), filename: "payroll-2026-11-29.xlsx",
    periods: 1, from: "2026-11-16", to: "2026-11-29", pendingCount: 3,
  });

  const response = await exportPayrollWorkbook(request("payroll/workbook?periodId=period-1"));
  expect(response.status).toBe(200);
  expect(response.headers.get("content-disposition")).toContain("payroll-2026-11-29.xlsx");
  expect(response.headers.get("cache-control")).toBe("no-store");
  expect(new Uint8Array(await response.arrayBuffer())).toEqual(Uint8Array.from([80, 75]));
  expect(mocks.workbook).toHaveBeenCalledWith("period-1", 1);
  expect(mocks.audit).toHaveBeenLastCalledWith({
    data: expect.objectContaining({
      action: "hermes.payroll-workbooks:export", resource: "PayrollCalendar:period-1",
      diff: expect.objectContaining({ periods: 1, pendingEntries: 3, bytes: 2, status: 200 }),
    }),
  });
});

it("only lists completed entries awaiting review, with an optional employee filter", async () => {
  configure(["time-approvals:read"]);
  mocks.timeEntries.mockResolvedValue([{
    id: "time-1", employeeId: "emp-1", date: new Date("2026-11-25"),
    clockIn: new Date("2026-11-25T12:00Z"), clockOut: new Date("2026-11-25T16:00Z"),
    jobCode: "OPS", totalWorkMin: 240, updatedAt: new Date("2026-11-25T18:00Z"),
  }]);
  const response = await listTimeApprovals(request("time-entries/approvals?employeeId=emp-1&from=2026-11-24&to=2026-11-27"));
  expect(await response.json()).toEqual({
    timeZone: "America/Chicago",
    entries: [{
      id: "time-1", employeeId: "emp-1", date: "2026-11-25", clockIn: "2026-11-25T12:00:00.000Z",
      clockOut: "2026-11-25T16:00:00.000Z", jobCode: "OPS", totalWorkMin: 240, updatedAt: "2026-11-25T18:00:00.000Z",
    }],
  });
  expect(mocks.timeEntries).toHaveBeenCalledWith(expect.objectContaining({
    where: {
      date: { gte: new Date("2026-11-24"), lte: new Date("2026-11-27") },
      employeeId: "emp-1", approvalStatus: "PENDING", status: "COMPLETED", clockOut: { not: null },
    },
    take: 201,
  }));
});

it("restricts the team schedule to a department and preserves overnight shift dates", async () => {
  configure(["team-schedules:read"]);
  expect((await listTeamSchedules(request("schedules/team?from=2026-11-24&to=2026-11-27"))).status).toBe(400);
  expect(mocks.schedules).not.toHaveBeenCalled();
  mocks.schedules.mockResolvedValue([{
    id: "shift-1", employeeId: "emp-1", date: new Date("2026-11-27"),
    startTime: "23:00", endTime: "06:00", jobCode: "OPS",
  }]);
  const response = await listTeamSchedules(request("schedules/team?departmentId=dept-1&from=2026-11-24&to=2026-11-27"));
  expect(await response.json()).toEqual({
    departmentId: "dept-1", timeZone: "America/Chicago",
    shifts: [{
      id: "shift-1", employeeId: "emp-1", date: "2026-11-27", endDate: "2026-11-28",
      startTime: "23:00", endTime: "06:00", jobCode: "OPS",
    }],
  });
  expect(mocks.schedules).toHaveBeenCalledWith(expect.objectContaining({
    where: { employee: { departmentId: "dept-1" }, date: { gte: new Date("2026-11-24"), lte: new Date("2026-11-27") } },
    take: 201,
  }));
});

it("returns one entry's correction baseline, including version, breaks and the payroll lock", async () => {
  const req = request("time-entries/correction-context?entryId=time-1");
  expect((await getCorrectionContext(req)).status).toBe(403);
  expect(mocks.timeEntry).not.toHaveBeenCalled();

  configure(["time-corrections:read"]);
  mocks.timeEntry.mockResolvedValue({
    id: "time-1", employeeId: "emp-1", date: new Date("2026-11-25"),
    clockIn: new Date("2026-11-25T12:00Z"), clockOut: new Date("2026-11-25T16:00Z"),
    jobCode: "OPS", totalWorkMin: 225, totalBreakMin: 15, status: "COMPLETED", approvalStatus: "PENDING",
    updatedAt: new Date("2026-11-25T18:00Z"),
    breaks: [{
      id: "break-1", startTime: new Date("2026-11-25T13:00Z"), endTime: new Date("2026-11-25T13:15Z"),
      durationMin: 15, type: "BREAK",
    }],
  });
  mocks.period.mockResolvedValue({
    title: "November payroll", payPeriodStart: new Date("2026-11-16"), payPeriodEnd: new Date("2026-11-29"),
  });
  const response = await getCorrectionContext(req);
  expect(response.status).toBe(200);
  expect(await response.json()).toMatchObject({
    payrollLocked: true,
    timeZone: "America/Chicago",
    entry: {
      id: "time-1", employeeId: "emp-1", date: "2026-11-25", updatedAt: "2026-11-25T18:00:00.000Z",
      breaks: [{ id: "break-1", durationMin: 15 }],
    },
  });
  expect(mocks.period).toHaveBeenCalledWith(expect.objectContaining({
    where: {
      closedAt: { not: null },
      OR: [{ payPeriodStart: { lte: new Date("2026-11-25") }, payPeriodEnd: { gte: new Date("2026-11-25") } }],
    },
  }));
  expect(mocks.audit).toHaveBeenLastCalledWith({
    data: expect.objectContaining({
      action: "hermes.time-corrections:read", resource: "TimeEntry:time-1",
      diff: expect.objectContaining({ employeeId: "emp-1", date: "2026-11-25", status: 200 }),
    }),
  });
});
