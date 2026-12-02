/**
 * Employment status and role rules shared by the admin UI actions and the Hermes API.
 * Not a "use server" module: callers must authenticate first. The status functions must run inside a
 * transaction holding the employee lock (see lockEmployee); changeUserRoleInTx takes its own lock.
 */
import type { Prisma } from "@prisma/client";
import { checkTerminationDate, readOnlyUntil, todayDateString } from "@/lib/employee-validation";
import { closeOpenEntry } from "@/server/time-core";

type Tx = Prisma.TransactionClient;
type Failure = { error: string; key?: string };

export type EmployeeNotice = {
  translationKey: string;
  translationParams: Record<string, string | number>;
  type: "SYSTEM";
  title: string;
  message: string;
  priority?: "HIGH";
};

export function accessEndText(terminationDate: Date): string {
  return readOnlyUntil(terminationDate).toLocaleDateString("en-US", {
    timeZone: "UTC",
    year: "numeric",
    month: "long",
    day: "numeric",
  });
}

export const NOT_FOUND = "That employee was not found. Refresh the page and try again.";
export const NOT_FOUND_KEY = "errors.employees.thatEmployeeWasNotFoundRefresh_88e26";

/** Take the per-employee advisory lock used by withEmployeeLock. */
export async function lockEmployee(tx: Tx, employeeId: string) {
  await tx.$executeRaw`SELECT pg_advisory_xact_lock(hashtext(${employeeId}))`;
}

/**
 * ACTIVE / ON_LEAVE / TERMINATED. Terminating requires a termination date (defaults to today; can be
 * backdated, not future). PENDING_REVIEW hires are approved separately.
 * `actorUserId` is the signed-in admin's user id, or null for a service caller.
 */
export async function applyEmploymentStatusInTx(
  tx: Tx,
  input: {
    employeeId: string;
    status: "ACTIVE" | "ON_LEAVE" | "TERMINATED";
    terminationDate?: string;
    reason?: string;
    actorUserId: string | null;
  },
): Promise<
  | Failure
  | { unchanged: true; id: string }
  | {
      unchanged: false;
      id: string;
      name: string;
      from: string;
      to: string;
      terminationDate: Date | null;
      reason: string | null;
      notice: EmployeeNotice | null;
    }
> {
  const { employeeId, status } = input;
  const emp = await tx.employee.findUnique({
    where: { id: employeeId },
    select: { id: true, userId: true, name: true, employmentStatus: true, terminationDate: true },
  });
  if (!emp) return { error: NOT_FOUND, key: NOT_FOUND_KEY };

  if (emp.employmentStatus === "PENDING_REVIEW" && status !== "TERMINATED") {
    return { error: "This hire is awaiting review. Use Approve to activate the account.", key: "errors.employees.thisHireIsAwaitingReviewUse_969db" };
  }
  if (emp.employmentStatus === status && status !== "TERMINATED") return { unchanged: true, id: emp.id };

  const data: Prisma.EmployeeUncheckedUpdateInput = { employmentStatus: status };
  let terminationDate: Date | null = null;
  const reason = input.reason?.trim() || null;

  if (status === "TERMINATED") {
    if (input.actorUserId && emp.userId === input.actorUserId) {
      return { error: "You can't terminate your own account.", key: "errors.employees.youCantTerminateYourOwnAccount_2d6aa" };
    }
    const c = checkTerminationDate(input.terminationDate || todayDateString());
    if (!c.ok) return { error: c.error };
    terminationDate = c.date;
    data.terminationDate = terminationDate;
    data.terminationReason = reason;
  } else {
    data.terminationDate = null;
    data.terminationReason = null;
  }

  await tx.employee.update({ where: { id: employeeId }, data });
  // Termination and session revocation remain one atomic unit.
  if (status === "TERMINATED") {
    await tx.user.update({ where: { id: emp.userId }, data: { tokenVersion: { increment: 1 } } });
  }

  let notice: EmployeeNotice | null = null;
  if (status === "TERMINATED" && terminationDate) {
    notice = {
      translationKey: "notificationTemplates.employmentEnded",
      translationParams: { endDate: readOnlyUntil(terminationDate).toISOString() },
      type: "SYSTEM",
      title: "Your employment has ended",
      message: `Your account is read-only until ${accessEndText(terminationDate)} so you can still view your pay stubs and documents. After that you will no longer be able to sign in.`,
      priority: "HIGH",
    };
  } else if (emp.employmentStatus === "TERMINATED") {
    notice = {
      translationKey: "notificationTemplates.accountReactivated",
      translationParams: {},
      type: "SYSTEM",
      title: "Your account was reactivated",
      message: "Your account has full access again.",
    };
  }
  return { unchanged: false, id: emp.id, name: emp.name, from: emp.employmentStatus, to: status, terminationDate, reason, notice };
}

/**
 * Pause/resume employment without ending it. Pausing clocks out any open entries.
 * `editorId` is the user recorded on the closed entries.
 */
export async function applyEmployeeActiveInTx(
  tx: Tx,
  input: { employeeId: string; active: boolean; actorUserId: string | null; editorId: string },
): Promise<
  | Failure
  | { employee: { name: string; employmentStatus: string }; changed: boolean; closedIds: string[] }
> {
  const { employeeId, active } = input;
  const status = active ? "ACTIVE" : "INACTIVE";
  const employee = await tx.employee.findUnique({
    where: { id: employeeId },
    select: { id: true, userId: true, name: true, employmentStatus: true, user: { select: { role: true } } },
  });
  if (!employee) return { error: "That employee was not found. Refresh the page." };
  if (employee.employmentStatus === "PENDING_REVIEW") {
    return { error: "This hire is awaiting review. Use Approve to activate the account." };
  }
  if (employee.employmentStatus === "TERMINATED") {
    return { error: "Reactivate the terminated employee before changing active status." };
  }
  if (!active && ((input.actorUserId && employee.userId === input.actorUserId) || employee.user.role === "ADMIN")) {
    return { error: "Admin accounts cannot be made inactive. Remove their admin role first." };
  }
  if (employee.employmentStatus === status) return { employee, changed: false, closedIds: [] };
  const open = active ? [] : await tx.timeEntry.findMany({
    where: { employeeId, status: { in: ["ACTIVE", "ON_BREAK"] } },
    include: { breaks: true },
  });
  const now = new Date();
  for (const entry of open) {
    await closeOpenEntry(tx, entry, now, {
      lastEditedById: input.editorId,
      editReason: "Clocked out because the employee was made inactive by an admin.",
    });
  }
  await tx.employee.update({ where: { id: employeeId }, data: { employmentStatus: status } });
  return { employee, changed: true, closedIds: open.map((entry) => entry.id) };
}

/**
 * Promote / demote an admin. Never yourself, never the last admin. Sessions are revoked so the new
 * role takes effect on next sign-in.
 */
export async function changeUserRoleInTx(
  tx: Tx,
  input: { employeeId: string; role: "ADMIN" | "EMPLOYEE"; actorUserId: string | null },
): Promise<
  | Failure
  | { changed: false }
  | { changed: true; name: string; from: string; notice: EmployeeNotice }
> {
  const { employeeId, role } = input;
  const emp = await tx.employee.findUnique({
    where: { id: employeeId },
    select: { id: true, name: true, employmentStatus: true, userId: true, user: { select: { role: true } } },
  });
  if (!emp) return { error: NOT_FOUND, key: NOT_FOUND_KEY };
  if (input.actorUserId && emp.userId === input.actorUserId) {
    return { error: "You can't change your own role. Ask another admin.", key: "errors.employees.youCantChangeYourOwnRole_373f4" };
  }
  if (emp.user.role === role) return { changed: false };
  if (role === "ADMIN" && emp.employmentStatus !== "ACTIVE" && emp.employmentStatus !== "ON_LEAVE") {
    return { error: "Only active employees can be made admins.", key: "errors.employees.onlyActiveEmployeesCanBeMade_ddbe6" };
  }

  // Serialize every role transition around the global admin invariant; the lock is released on commit/rollback.
  await tx.$executeRaw`SELECT pg_advisory_xact_lock(hashtext('act-admin-role-invariant'))`;
  const current = await tx.user.findUnique({ where: { id: emp.userId }, select: { role: true } });
  if (!current) return { error: "That user's account no longer exists." };
  if (current.role === role) return { changed: false };
  if (role === "EMPLOYEE") {
    const admins = await tx.user.count({ where: { role: "ADMIN" } });
    if (admins <= 1) return { error: "You can't remove the last admin. Promote another active employee first." };
  }
  // Role change and session revocation commit as one write.
  await tx.user.update({ where: { id: emp.userId }, data: { role, tokenVersion: { increment: 1 } } });
  return {
    changed: true,
    name: emp.name,
    from: current.role,
    notice: {
      translationKey: role === "ADMIN" ? "notificationTemplates.roleAdmin" : "notificationTemplates.roleEmployee",
      translationParams: {},
      type: "SYSTEM",
      title: role === "ADMIN" ? "You are now an admin" : "Your admin access was removed",
      message: "Sign in again for the change to take effect.",
    },
  };
}
