import type { Prisma } from "@prisma/client";
import { db } from "@/lib/db";
import { recordPage, recordPageSize, validRecordId } from "@/server/hermes-record-page";

const proposalStatuses = ["PENDING", "APPLIED", "REJECTED", "UNDONE", "EXPIRED"] as const;

function cursor(params: URLSearchParams) {
  const afters = params.getAll("after");
  const after = afters[0] ?? null;
  if (afters.length > 1 || (after !== null && !validRecordId(after))) return false;
  return after;
}

function invalid(target: string) {
  return { response: Response.json({ error: "Invalid query parameters." }, { status: 400 }), target };
}

export async function listHermesWatchProposals(request: Request) {
  const params = new URL(request.url).searchParams;
  const after = cursor(params);
  const status = params.get("status");
  if (after === false || params.getAll("status").length > 1 || (status !== null && !proposalStatuses.includes(status as never))) {
    return invalid("WatchProposal");
  }
  const rows = await db.watchProposal.findMany({
    where: status ? { status: status as (typeof proposalStatuses)[number] } : undefined,
    orderBy: [{ createdAt: "desc" }, { id: "desc" }],
    ...(after ? { cursor: { id: after }, skip: 1 } : {}),
    take: recordPageSize + 1,
    select: {
      id: true, status: true, findingId: true, entryId: true, employeeId: true, proposedClockOut: true,
      reason: true, evidence: true, lastError: true, createdAt: true, decidedAt: true, updatedAt: true,
    },
  });
  const { records: proposals, nextCursor } = recordPage(rows);
  return {
    response: Response.json({ proposals, nextCursor }),
    target: "WatchProposal",
    metadata: { resultCount: proposals.length },
  };
}

const prefixPattern = /^[a-z0-9_.:-]{1,60}$/;
const resourcePattern = /^[A-Za-z0-9_.:-]{1,100}$/;

/** Workspace audit events, newest first. Service (hermes.*) events and event details are never returned. */
export async function listHermesAuditEvents(request: Request) {
  const params = new URL(request.url).searchParams;
  const after = cursor(params);
  const hours = params.has("hours") ? Number(params.get("hours")) : 24;
  const before = params.get("before");
  const action = params.get("actionPrefix");
  const resource = params.get("resource");
  const end = before === null ? new Date() : new Date(before);
  if (
    after === false || !Number.isInteger(hours) || hours < 1 || hours > 168 || Number.isNaN(end.getTime()) ||
    (action !== null && !prefixPattern.test(action)) || (resource !== null && !resourcePattern.test(resource))
  ) return invalid("AuditLog");

  const filters: Prisma.AuditLogWhereInput[] = [
    { NOT: { action: { startsWith: "hermes." } } },
    { createdAt: { gte: new Date(end.getTime() - hours * 3_600_000), lt: end } },
  ];
  if (action) filters.push({ action: { startsWith: action } });
  if (resource) filters.push({ resource });
  const rows = await db.auditLog.findMany({
    where: { AND: filters },
    orderBy: [{ createdAt: "desc" }, { id: "desc" }],
    ...(after ? { cursor: { id: after }, skip: 1 } : {}),
    take: recordPageSize + 1,
    select: { id: true, action: true, resource: true, actorEmail: true, createdAt: true },
  });
  const { records: events, nextCursor } = recordPage(rows);
  return { response: Response.json({ events, nextCursor }), target: "AuditLog", metadata: { resultCount: events.length } };
}

/** Workspace totals shown on Admin → Settings. No account, credential or integration values. */
export async function readHermesSettings() {
  const [employees, activeKiosks, auditEvents] = await Promise.all([
    db.employee.count(),
    db.kioskSession.count({ where: { revokedAt: null, expiresAt: { gt: new Date() } } }),
    db.auditLog.count(),
  ]);
  return { response: Response.json({ workspace: { employees, activeKiosks, auditEvents } }), target: "Workspace" };
}
