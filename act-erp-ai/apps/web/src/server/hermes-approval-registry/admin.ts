import type { HermesApprovalDefinition } from "@/server/hermes-approval-types";
import { broadcastApproval } from "@/server/hermes-admin-notifications";
import { policyApproval } from "@/server/hermes-admin-policy";
import { decisionApproval } from "@/server/hermes-admin-watch";

// Approval-gated Hermes operations owned by the admin domain.
// eslint-disable-next-line @typescript-eslint/no-explicit-any
export const adminApprovals: HermesApprovalDefinition<any>[] = [broadcastApproval, policyApproval, decisionApproval];
