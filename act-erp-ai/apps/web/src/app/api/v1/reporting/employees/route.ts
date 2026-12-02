import { db } from "@/lib/db";
import { hermesReporting } from "@/server/hermes-reporting";

export function GET(request: Request) {
  return hermesReporting(request, "employees:lookup", async () => {
    const query = new URL(request.url).searchParams.get("q")?.trim() ?? "";
    if (query.length < 3 || query.length > 100 || /[%_\\\p{Cc}]/u.test(query)) {
      return { response: Response.json({ error: "Enter 3 to 100 search characters." }, { status: 400 }) };
    }
    const matches = await db.employee.findMany({
      where: {
        OR: [
          { employeeId: { equals: query, mode: "insensitive" } },
          { name: { startsWith: query, mode: "insensitive" } },
        ],
      },
      select: { id: true, name: true, employeeId: true },
      orderBy: [{ name: "asc" }, { id: "asc" }],
      take: 6,
    });
    const employees = matches.slice(0, 5).map(({ id, name, employeeId }) => ({
      employeeId: id,
      name,
      ...(matches.length > 1 ? { employeeNumber: employeeId } : {}),
    }));
    return {
      response: Response.json({ employees, hasMore: matches.length > 5 }),
      target: matches.length === 1 ? `Employee:${matches[0].id}` : undefined,
      metadata: { resultCount: employees.length },
    };
  });
}
