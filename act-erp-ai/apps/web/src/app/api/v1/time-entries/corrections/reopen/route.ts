import { reopenTimeEntry } from "@/server/hermes-time-corrections";

export function POST(request: Request) {
  return reopenTimeEntry(request);
}
