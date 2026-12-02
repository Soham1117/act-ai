import { businessDateOnly } from "@/lib/format";
import { parseDateOnly } from "@/lib/time-rules";
import { applyContractWorkerStatusInTx, contractStatusAction, lockContractWorker } from "@/server/contract-worker-status";
import { assertRevision, hermesApprovedWrite, HermesWriteError } from "@/server/hermes-employees-write";
import { contractWorkerStatusBody } from "@/server/hermes-employees-schemas";
import { hermesReporting } from "@/server/hermes-reporting";

export function POST(request: Request) {
  return hermesReporting(request, "contract-worker-status:change", (context) =>
    hermesApprovedWrite(request, context, {
      scope: "contract-worker-status:change", resourceType: "ContractWorker", intent: "status",
      schema: contractWorkerStatusBody,
      targetId: (input) => input.workerId,
      paths: () => ["/admin/contract-workers", "/admin/hours/contract-workers", "/admin"],
      async run(tx, { workerId, status, endDate }, approval) {
        await lockContractWorker(tx, workerId);
        const worker = await tx.contractWorker.findUnique({ where: { id: workerId }, select: { updatedAt: true, status: true } });
        if (!worker) throw new HermesWriteError("That worker no longer exists.", 404);
        assertRevision(approval.expectedUpdatedAt, worker.updatedAt, "contract worker");
        const action = contractStatusAction(worker.status, status);
        if (!action) throw new HermesWriteError("The worker already has that status.");
        let date: Date | null = null;
        if (endDate) {
          date = parseDateOnly(endDate);
          if (!date) throw new HermesWriteError("End date is not a valid date.", 400);
        } else if (action === "end") {
          date = businessDateOnly();
        }
        const result = await applyContractWorkerStatusInTx(tx, { id: workerId, action, date, editorId: approval.approvedById });
        if ("error" in result) throw new HermesWriteError(result.error);
        return {
          body: { workerId, status, closedOpenEntries: result.closedIds.length },
          target: `ContractWorker:${workerId}`,
          audit: { from: result.worker.status, to: status, endDate: date?.toISOString().slice(0, 10) ?? null, closedTimeEntryIds: result.closedIds },
        };
      },
    }));
}
