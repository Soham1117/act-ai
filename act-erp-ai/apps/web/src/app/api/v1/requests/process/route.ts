import { processHermesRequest } from "@/server/hermes-requests-review";

export function POST(request: Request) {
  return processHermesRequest(request);
}
