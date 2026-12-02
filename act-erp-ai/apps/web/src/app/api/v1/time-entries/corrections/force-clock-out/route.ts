import { forceClockOutTimeEntry } from "@/server/hermes-time-corrections";

export function POST(request: Request) {
  return forceClockOutTimeEntry(request);
}
