import { createTimeEntry } from "@/server/hermes-time-corrections";

export function POST(request: Request) {
  return createTimeEntry(request);
}
