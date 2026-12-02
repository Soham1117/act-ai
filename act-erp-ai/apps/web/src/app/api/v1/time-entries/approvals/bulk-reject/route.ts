import { bulkRejectTimeEntries } from "@/server/hermes-time-decisions";

export function POST(request: Request) {
  return bulkRejectTimeEntries(request);
}
