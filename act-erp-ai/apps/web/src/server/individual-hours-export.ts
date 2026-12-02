import { db } from "@/lib/db";
import { exportFilenameName } from "@/lib/export-filename";
import { dateOnlyToString, startOfBusinessWeek } from "@/lib/time-rules";
import { buildEmployeeHoursWorkbook } from "@/lib/employee-hours-workbook";

export async function loadIndividualEmployeeHours(
  data: { employeeId: string; from: string; to: string },
  from: Date,
  to: Date,
) {
  const employee = await db.employee.findUnique({
    where: { id: data.employeeId },
    select: { employeeId: true, name: true, compensationType: true },
  });
  if (!employee) return null;
  // From the Monday of the first week, so weekly overtime counts earlier days.
  const weekStart = startOfBusinessWeek(from);
  const entries = await db.timeEntry.findMany({
    where: { employeeId: data.employeeId, date: { gte: weekStart, lte: to } },
    orderBy: [{ date: "asc" }, { clockIn: "asc" }],
    select: { id: true, date: true, clockIn: true, clockOut: true, totalWorkMin: true, jobCode: true, approvalStatus: true },
  });
  const inRange = entries.filter((e) => e.date >= from).length;
  const workbook = inRange
    ? buildEmployeeHoursWorkbook(
        { name: employee.name, salaried: employee.compensationType !== "HOURLY_RATE" },
        entries.map((e) => ({
          id: e.id,
          employeeId: data.employeeId,
          employeeName: employee.name,
          date: dateOnlyToString(e.date),
          clockIn: e.clockIn.getTime(),
          clockOut: e.clockOut?.getTime() ?? null,
          totalWorkMin: e.totalWorkMin,
          jobCode: e.jobCode,
          approvalStatus: e.approvalStatus,
        })),
        data.from,
        data.to,
      )
    : null;
  return {
    workbook,
    inRange,
    filename: `employee-hours-${exportFilenameName(employee.name, employee.employeeId)}-${data.from}-to-${data.to}.xlsx`,
  };
}
