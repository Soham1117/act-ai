import { bulkApproveTimeEntries } from "@/server/hermes-time-decisions";

export function POST(request: Request) {
  return bulkApproveTimeEntries(request);
}
