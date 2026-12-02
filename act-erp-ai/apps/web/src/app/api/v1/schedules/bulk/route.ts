import { hermesReporting } from "@/server/hermes-reporting";
import { createHermesSchedulesBulk } from "@/server/hermes-schedule-bulk";

export function POST(request: Request) {
  return hermesReporting(request, "schedules:bulk-create", (context) => createHermesSchedulesBulk(request, context));
}
