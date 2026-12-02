import { hermesReporting } from "@/server/hermes-reporting";
import { decideHermesProposal } from "@/server/hermes-admin-watch";

export function POST(request: Request) {
  return hermesReporting(request, "watch-proposals:decide", (context) => decideHermesProposal(request, context));
}
