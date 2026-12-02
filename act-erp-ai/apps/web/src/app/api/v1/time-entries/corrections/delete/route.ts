import { deleteTimeEntry } from "@/server/hermes-time-corrections";

export function POST(request: Request) {
  return deleteTimeEntry(request);
}
