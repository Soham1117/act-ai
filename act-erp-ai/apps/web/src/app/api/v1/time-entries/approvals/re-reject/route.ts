import { reRejectTimeEntry } from "@/server/hermes-time-decisions";

export function POST(request: Request) {
  return reRejectTimeEntry(request);
}
