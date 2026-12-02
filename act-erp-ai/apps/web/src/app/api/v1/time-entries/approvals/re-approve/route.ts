import { reApproveTimeEntry } from "@/server/hermes-time-decisions";

export function POST(request: Request) {
  return reApproveTimeEntry(request);
}
