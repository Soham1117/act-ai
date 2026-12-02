import { createHash } from "node:crypto";
import { afterEach, beforeEach, expect, it, vi } from "vitest";
import { GET } from "@/app/api/v1/schedules/templates/route";
import { db } from "@/lib/db";

vi.mock("@/lib/db", () => ({
  db: { auditLog: { create: vi.fn() }, scheduleTemplate: { findMany: vi.fn() } },
}));
vi.mock("@/lib/rate-limit", () => ({ rateLimited: () => false }));

const token = "S".repeat(43);

function configure(scopes: string[]) {
  vi.stubEnv("PERSONA_HERMES_CREDENTIALS", JSON.stringify([{
    id: "schedule-template-test",
    sha256: createHash("sha256").update(token).digest("hex"),
    expiresAt: "2099-01-01T00:00:00Z",
    scopes,
  }]));
}

function list(query = "") {
  return GET(new Request(`https://persona.test/api/v1/schedules/templates${query}`, {
    headers: { Authorization: `Bearer ${token}` },
  }));
}

beforeEach(() => vi.resetAllMocks());
afterEach(() => vi.unstubAllEnvs());

it("requires a separate scope and validates cursors before reading", async () => {
  configure(["schedules:read"]);
  expect((await list()).status).toBe(403);
  configure(["schedule-templates:read"]);
  expect((await list("?after=bad%20cursor")).status).toBe(400);
  expect((await list("?after=valid&after=%21")).status).toBe(400);
  expect(db.scheduleTemplate.findMany).not.toHaveBeenCalled();
});

it("returns only the bounded template projection and records the result", async () => {
  configure(["schedule-templates:read"]);
  const templates = Array.from({ length: 51 }, (_, index) => ({
    id: `template-${String(index + 1).padStart(2, "0")}`,
    name: `Template ${index + 1}`,
    jobCode: null,
    monday: true, tuesday: true, wednesday: true, thursday: true, friday: true,
    saturday: false, sunday: false,
    hoursPerDay: 8, startTime: "22:00", endTime: "06:00", isActive: false,
  }));
  vi.mocked(db.scheduleTemplate.findMany).mockResolvedValue(
    templates as Awaited<ReturnType<typeof db.scheduleTemplate.findMany>>,
  );
  const response = await list("?after=template-00");
  expect(response.status).toBe(200);
  expect(response.headers.get("Cache-Control")).toBe("no-store");
  expect(await response.json()).toEqual({ templates: templates.slice(0, 50), nextCursor: "template-50" });
  expect(db.scheduleTemplate.findMany).toHaveBeenCalledWith({
    where: { id: { gt: "template-00" } },
    orderBy: { id: "asc" },
    take: 51,
    select: {
      id: true, name: true, jobCode: true, monday: true, tuesday: true, wednesday: true,
      thursday: true, friday: true, saturday: true, sunday: true, hoursPerDay: true,
      startTime: true, endTime: true, isActive: true,
    },
  });
  expect(db.auditLog.create).toHaveBeenCalledWith({
    data: expect.objectContaining({
      actorEmail: "service:hermes",
      action: "hermes.schedule-templates:read",
      resource: "ScheduleTemplate",
      diff: expect.objectContaining({
        status: 200, resultCount: 50, requestId: response.headers.get("X-Request-Id"),
      }),
    }),
  });
});
