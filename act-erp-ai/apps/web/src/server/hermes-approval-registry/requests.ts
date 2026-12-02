import { z } from "zod";
import type { HermesApprovalDefinition } from "@/server/hermes-approval-types";
import { requestsApprovedOps } from "@/server/hermes-requests-ops";

// Approval-gated Hermes operations owned by the requests domain (leave, reimbursements, employee requests).
// eslint-disable-next-line @typescript-eslint/no-explicit-any
export const requestsApprovals: HermesApprovalDefinition<any>[] = requestsApprovedOps.map((op) => {
  const input = z.strictObject(op.shape);
  return {
    operation: op.scope,
    resourceType: op.resourceType,
    intent: op.intent,
    label: op.label,
    input,
    reason: op.reason,
    async currentRevision(tx, targetId, value) {
      // The body must name the same record the approval targets.
      return value[op.idKey] === targetId ? op.currentRevision(tx, targetId, value) : null;
    },
    describe: (tx, targetId, value) => op.describe(tx, targetId, value),
  };
});
