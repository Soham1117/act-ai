import { db } from "@/lib/db";
import { dateOnlyToString } from "@/lib/time-rules";
import { hermesReporting } from "@/server/hermes-reporting";

const pageSize = 50;

export function GET(request: Request) {
  return hermesReporting(request, "employee-notes:metadata:read", async () => {
    const params = new URL(request.url).searchParams;
    const employeeId = params.get("employeeId");
    const after = params.get("after");
    if (!employeeId || !/^[A-Za-z0-9_-]{1,80}$/.test(employeeId)
      || (after !== null && !/^[A-Za-z0-9_-]{1,80}$/.test(after))) {
      return {
        response: Response.json({ error: "Provide a valid employee ID and pagination cursor." }, { status: 400 }),
        target: "EmployeeNote",
      };
    }

    const target = `Employee:${employeeId}`;
    const employee = await db.employee.findUnique({
      where: { id: employeeId },
      select: {
        privateNotes: {
          where: after === null ? undefined : { id: { gt: after } },
          orderBy: { id: "asc" },
          take: pageSize + 1,
          select: { id: true, noteDate: true, createdAt: true, updatedAt: true, isArchived: true },
        },
      },
    });
    if (!employee) return { response: new Response(null, { status: 404 }), target };

    const notes = employee.privateNotes.slice(0, pageSize).map((note) => ({
      ...note,
      noteDate: dateOnlyToString(note.noteDate),
    }));
    return {
      response: Response.json({
        employeeId,
        notes,
        nextCursor: employee.privateNotes.length > pageSize ? notes[pageSize - 1].id : null,
      }),
      target,
      metadata: { resultCount: notes.length },
    };
  });
}
