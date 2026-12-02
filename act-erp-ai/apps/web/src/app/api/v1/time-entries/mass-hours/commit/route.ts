import { commitMassHours } from "@/server/hermes-mass-hours";

export function POST(request: Request) {
  return commitMassHours(request);
}
