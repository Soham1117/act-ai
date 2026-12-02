import { markHermesClaimUnderReview } from "@/server/hermes-requests-review";

export function POST(request: Request) {
  return markHermesClaimUnderReview(request);
}
