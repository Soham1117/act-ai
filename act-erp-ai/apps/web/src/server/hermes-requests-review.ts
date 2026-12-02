import { hermesId, revisionWrite } from "@/server/hermes-requests-write";
import { reviewClaim } from "@/server/hermes-requests-ops";
import { requestStatusNotification, transitionRequestInTransaction } from "@/server/request-transition";

// Routine status changes that never decide an outcome. Each takes the revision the caller last read.

/** PENDING -> PROCESSING on a general request. */
export function processHermesRequest(request: Request) {
  return revisionWrite(request, {
    scope: "requests:process",
    resourceType: "Request",
    shape: { requestId: hermesId },
    idKey: "requestId",
    revalidatePaths: ["/dashboard/requests", "/dashboard", "/admin/requests"],
    async apply(tx, { requestId }, expectedUpdatedAt) {
      const result = await transitionRequestInTransaction(tx, {
        requestId, to: "PROCESSING", note: null, reviewerId: null, expectedUpdatedAt,
      });
      if ("error" in result) return { error: result.error };
      await tx.notification.create({
        data: { ...requestStatusNotification(result.title, "PROCESSING", null), recipients: { create: { employeeId: result.employeeId } } },
      });
      return { body: { requestId, status: "PROCESSING" }, audit: { employeeId: result.employeeId, from: result.from } };
    },
  });
}

/** PENDING -> UNDER_REVIEW on a reimbursement claim. */
export function markHermesClaimUnderReview(request: Request) {
  return revisionWrite(request, {
    scope: "reimbursements:review",
    resourceType: "Reimbursement",
    shape: { reimbursementId: hermesId },
    idKey: "reimbursementId",
    revalidatePaths: ["/dashboard/reimbursements", "/admin/reimbursements"],
    async apply(tx, { reimbursementId }, expectedUpdatedAt) {
      const result = await reviewClaim(tx, { id: reimbursementId, status: "UNDER_REVIEW", reviewerId: null, expectedUpdatedAt });
      return { body: { reimbursementId, status: "UNDER_REVIEW" }, audit: { employeeId: result.employeeId, from: result.from } };
    },
  });
}

