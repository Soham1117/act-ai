import { reviewApprovedTimeEntry } from "@/server/hermes-time-review";

export function POST(request: Request) {
  return reviewApprovedTimeEntry(request, "approve");
}
