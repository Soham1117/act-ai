import { db } from "@/lib/db";
import { hermesReporting } from "@/server/hermes-reporting";

export function GET(request: Request) {
  return hermesReporting(request, "contract-workers:lookup", async () => {
    const query = new URL(request.url).searchParams.get("q")?.trim() ?? "";
    if (query.length < 3 || query.length > 100 || /[%_\\\p{Cc}]/u.test(query)) {
      return { response: Response.json({ error: "Enter 3 to 100 search characters." }, { status: 400 }) };
    }
    const matches = await db.contractWorker.findMany({
      where: {
        OR: [
          { workerId: { equals: query, mode: "insensitive" } },
          { name: { startsWith: query, mode: "insensitive" } },
        ],
      },
      select: { id: true, name: true, workerId: true },
      orderBy: [{ name: "asc" }, { id: "asc" }],
      take: 6,
    });
    const workers = matches.slice(0, 5).map(({ id, name, workerId }) => ({
      workerId: id,
      name,
      ...(matches.length > 1 ? { workerNumber: workerId } : {}),
    }));
    return {
      response: Response.json({ workers, hasMore: matches.length > 5 }),
      target: matches.length === 1 ? `ContractWorker:${matches[0].id}` : undefined,
      metadata: { resultCount: workers.length },
    };
  });
}
