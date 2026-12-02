import type { Prisma } from "@prisma/client";
import type { z } from "zod";
import type { HermesScope } from "@/server/hermes-scopes";

/**
 * An approval-gated Hermes write. Hermes proposes it through POST /api/v1/approval-requests,
 * an admin approves it in Admin → Settings → Hermes activity, and the operation's route claims
 * the approval with the identical input inside the mutation transaction.
 */
export type HermesApprovalDefinition<I> = {
  /** Execution scope; also the approval's operation name. */
  operation: HermesScope;
  /** Audit resource prefix, e.g. "TimeEntry". */
  resourceType: string;
  /** Stored on the approval and checked on claim, e.g. "correct". */
  intent: string;
  /** Admin-facing description of the operation. */
  label: string;
  /** Strict schema for the exact body Hermes will send, without approvalId. The approval binds this input. */
  input: z.ZodType<I>;
  /**
   * "employee-facing": the admin's reason is stored on the approval and may be shown to the employee.
   * "audit": the reason is kept in the grant audit event only. "none": no reason needed.
   */
  reason: "none" | "audit" | "employee-facing";
  /**
   * Return the target's current revision when it is eligible for this input, `{ revision: null }` when the
   * target has no revision (for example a create under an employee), or null when it is ineligible.
   */
  currentRevision(tx: Prisma.TransactionClient, targetId: string, input: I): Promise<{ revision: Date | null } | null>;
  /** Optional one-line summary for the approving admin. Never include secrets. */
  describe?(tx: Prisma.TransactionClient, targetId: string, input: I): Promise<string>;
};
