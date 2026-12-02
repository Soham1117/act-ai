/**
 * Contract worker status transitions shared by the admin UI actions and the Hermes API.
 * Not a "use server" module: callers must authenticate first and run inside withContractWorkerLock
 * (or a transaction holding the same advisory lock).
 */
import type { ContractWorker } from "@prisma/client";
import { closeOpenContractEntry, type Tx } from "@/server/contract-time-core";

type Failure = { error: string };

export type ContractStatusAction = "end" | "deactivate" | "activate" | "reactivate";

/** Take the per-worker advisory lock used by withContractWorkerLock. */
export async function lockContractWorker(tx: Tx, id: string) {
  await tx.$executeRaw`SELECT pg_advisory_xact_lock(hashtext('contract:' || ${id}))`;
}

/** Pick the transition that moves a worker to `status`, or null when it is already there. */
export function contractStatusAction(current: string, status: "ACTIVE" | "INACTIVE" | "ENDED"): ContractStatusAction | null {
  if (status === "ENDED") return "end";
  if (status === "INACTIVE") return current === "INACTIVE" ? null : "deactivate";
  if (current === "ENDED") return "reactivate";
  return current === "INACTIVE" ? "activate" : null;
}

/**
 * end: status ENDED on `date` (closes an open entry at the current time, left pending approval).
 * deactivate / activate: pause or resume, keeping assignment dates and history.
 * reactivate: ENDED back to ACTIVE, with `date` as the new end date (null clears it).
 * `editorId` is the user recorded on closed entries.
 */
export async function applyContractWorkerStatusInTx(
  tx: Tx,
  input: { id: string; action: ContractStatusAction; date?: Date | null; editorId: string },
): Promise<Failure | { worker: ContractWorker; changed: boolean; closedIds: string[] }> {
  const { id, action, editorId } = input;
  const worker = await tx.contractWorker.findUnique({ where: { id } });
  if (!worker) return { error: "That worker no longer exists. Refresh the page." };

  if (action === "reactivate") {
    const end = input.date ?? null;
    if (worker.status === "INACTIVE") return { error: "Use Activate for an inactive worker to keep the assignment dates unchanged." };
    if (end && end.getTime() < worker.startDate.getTime()) return { error: "The end date can't be before the start date." };
    await tx.contractWorker.update({ where: { id }, data: { status: "ACTIVE", endDate: end } });
    return { worker, changed: true, closedIds: [] };
  }

  if (action === "end") {
    const end = input.date!;
    if (end.getTime() < worker.startDate.getTime()) return { error: "The end date can't be before the start date." };
    const open = await tx.contractTimeEntry.findFirst({
      where: { contractWorkerId: id, status: { in: ["ACTIVE", "ON_BREAK"] } },
      orderBy: { clockIn: "desc" },
      include: { breaks: true },
    });
    if (open) {
      await closeOpenContractEntry(tx, open, new Date(), {
        lastEditedById: editorId,
        editReason: "Clocked out because the contract was ended by an admin.",
      });
    }
    await tx.contractWorker.update({ where: { id }, data: { status: "ENDED", endDate: end } });
    return { worker, changed: true, closedIds: open ? [open.id] : [] };
  }

  const active = action === "activate";
  const status = active ? "ACTIVE" : "INACTIVE";
  if (worker.status === "ENDED") return { error: "Reactivate the ended assignment before changing active status." };
  if (worker.status === status) return { worker, changed: false, closedIds: [] };
  const open = active ? [] : await tx.contractTimeEntry.findMany({
    where: { contractWorkerId: id, status: { in: ["ACTIVE", "ON_BREAK"] } },
    include: { breaks: true },
  });
  const now = new Date();
  for (const entry of open) {
    await closeOpenContractEntry(tx, entry, now, {
      lastEditedById: editorId,
      editReason: "Clocked out because the worker was made inactive by an admin.",
    });
  }
  await tx.contractWorker.update({ where: { id }, data: { status } });
  return { worker, changed: true, closedIds: open.map((entry) => entry.id) };
}
