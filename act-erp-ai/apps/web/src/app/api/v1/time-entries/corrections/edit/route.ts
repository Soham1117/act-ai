import { editTimeEntry } from "@/server/hermes-time-corrections";

export function POST(request: Request) {
  return editTimeEntry(request);
}
