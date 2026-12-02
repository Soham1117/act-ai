import type { Prisma } from "@prisma/client";
import { db } from "@/lib/db";

export async function listHermesAuditEvents({
  hours, endsBefore, operation, target, requestId, status,
}: {
  hours: number;
  endsBefore?: Date;
  operation?: string;
  target?: string;
  requestId?: string;
  status?: number;
}) {
  const end = endsBefore ?? new Date();
  const filters: Prisma.AuditLogWhereInput[] = [
    { action: operation ? { equals: operation.startsWith("hermes.") ? operation : `hermes.${operation}` } : { startsWith: "hermes." } },
    { createdAt: { gte: new Date(end.getTime() - hours * 3_600_000), lt: end } },
  ];
  if (target) filters.push({ resource: target });
  if (requestId) filters.push({ diff: { path: ["requestId"], equals: requestId } });
  if (status !== undefined) filters.push({ diff: { path: ["status"], equals: status } });
  return db.auditLog.findMany({
    where: { AND: filters },
    orderBy: [{ createdAt: "desc" }, { id: "desc" }],
    take: 50,
    select: { id: true, action: true, resource: true, actorEmail: true, diff: true, createdAt: true },
  });
}
