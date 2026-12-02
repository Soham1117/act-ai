"use server";

import { revalidatePath } from "next/cache";
import { z } from "zod";
import { db } from "@/lib/db";
import {
  requireUser,
  requireAdmin,
  requireWritableUser,
  ReadOnlyAccountError,
  type SessionUser,
} from "@/lib/auth";
import { audit } from "@/lib/audit";
import { cancelLeaveInTransaction, leaveCancelledNotification } from "@/server/leave-cancellation";
import { leaveAdjustedNotification, createLeaveAdjustment, validateLeaveAdjustmentDays } from "@/server/leave-adjust";
import { leaveDecisionNotification, reviewLeaveInTransaction } from "@/server/leave-review";
import { createLeaveRequestInTransaction, leaveSubmittedNotification, validateLeaveSubmission } from "@/server/leave-submit";
import { READ_ONLY_MESSAGE } from "@/lib/access";
import { notifyAdmins, notifyEmployees } from "@/lib/notify";
import { formatDateOnly } from "@/lib/format";
import { ok, fail, failFromUnknown, type ActionResult } from "@/lib/action-result";
import { LEAVE_TYPES } from "@/lib/leave-balance";
import { loadPolicies } from "@/lib/leave-balance-db";

const leaveTypeEnum = z.enum(LEAVE_TYPES);

function revalidateLeave(employeeId?: string) {
  revalidatePath("/dashboard/leave");
  revalidatePath("/dashboard");
  revalidatePath("/admin/leave");
  if (employeeId) revalidatePath(`/admin/employees/${employeeId}`);
}

function isSerializationConflict(err: unknown): boolean {
  return !!err && typeof err === "object" && (err as { code?: string }).code === "P2034";
}
const CONFLICT_MESSAGE =
  "Someone else changed leave data at the same moment. Refresh the page and try again.";

async function writableOrFail(): Promise<{ user: SessionUser } | { error: string }> {
  try {
    return { user: await requireWritableUser() };
  } catch (err) {
    if (err instanceof ReadOnlyAccountError) return { error: READ_ONLY_MESSAGE };
    throw err;
  }
}

// ── Submit ───────────────────────────────────────────────────────────────

const submitSchema = z.object({
  leaveType: leaveTypeEnum,
  startDate: z.string(), // YYYY-MM-DD
  endDate: z.string(),
  startHalfDay: z.boolean().optional(),
  endHalfDay: z.boolean().optional(),
  description: z.string().max(500).optional(),
  /** Admin only: create the request for another employee (past dates allowed). */
  onBehalfOfEmployeeId: z.string().optional(),
});

export async function submitLeaveRequest(
  input: z.infer<typeof submitSchema>,
): Promise<ActionResult<{ id: string; totalDays: number }>> {
  const w = await writableOrFail();
  if ("error" in w) return fail(w.error, "common.readOnly");
  const user = w.user;

  try {
    const data = submitSchema.parse(input);

    const onBehalf =
      !!data.onBehalfOfEmployeeId && data.onBehalfOfEmployeeId !== user.employeeId;
    if (onBehalf && user.role !== "ADMIN") {
      return fail(
        "Only admins can create leave for another employee.",
        "errors.leave.onlyAdminsCanCreateLeaveFor_05f0f",
      );
    }
    const employeeId = onBehalf ? data.onBehalfOfEmployeeId! : user.employeeId;
    if (!employeeId) {
      return fail(
        "Your account has no employee profile yet. Ask an admin to create one before you can submit leave.",
        "errors.leave.yourAccountHasNoEmployeeProfile_0ab21",
      );
    }
    const adminOverride = user.role === "ADMIN" && onBehalf;

    const validated = validateLeaveSubmission(data, adminOverride);
    if ("error" in validated)
      return fail(validated.error, validated.errorCode);
    const { totalDays } = validated;

    const result = await db.$transaction(
      (tx) => createLeaveRequestInTransaction(tx, employeeId, data, validated),
      { isolationLevel: "Serializable" },
    );
    if ("error" in result)
      return fail(result.error, result.errorCode, result.errorParams);

    await audit({
      action: "leave.submit",
      resource: `LeaveRequest:${result.id}`,
      diff: {
        employeeId,
        leaveType: data.leaveType,
        startDate: data.startDate,
        endDate: data.endDate,
        totalDays,
        onBehalf,
      },
    });
    await notifyAdmins(leaveSubmittedNotification(result.name, data, validated));
    revalidateLeave(employeeId);
    return ok({ id: result.id, totalDays });
  } catch (err) {
    if (isSerializationConflict(err)) return fail(CONFLICT_MESSAGE, "errors.conflict");
    return failFromUnknown(err);
  }
}

// ── Review (approve / reject) ────────────────────────────────────────────

const reviewSchema = z.object({
  requestId: z.string(),
  decision: z.enum(["APPROVED", "REJECTED"]),
  notes: z.string().max(1000).optional(),
  /** Approve even if it overdraws the balance. Requires notes (the reason). */
  overrideBalance: z.boolean().optional(),
});

export async function reviewLeave(
  input: z.infer<typeof reviewSchema>,
): Promise<ActionResult<{ id: string; status: string }>> {
  const admin = await requireAdmin();
  try {
    const data = reviewSchema.parse(input);
    const notes = data.notes?.trim() || null;
    if (data.decision === "REJECTED" && !notes) {
      return fail(
        "Enter a reason for rejecting this request. The employee will see it.",
        "errors.leave.enterAReasonForRejectingThis_f09ec",
      );
    }
    if (data.decision === "APPROVED" && data.overrideBalance && !notes) {
      return fail(
        "Enter a reason for approving beyond the employee's balance.",
        "errors.leave.enterAReasonForApprovingBeyond_a9995",
      );
    }

    const result = await db.$transaction(
      (tx) =>
        reviewLeaveInTransaction(tx, {
          requestId: data.requestId,
          decision: data.decision,
          notes,
          overrideBalance: data.overrideBalance,
          reviewerId: admin.employeeId ?? null,
        }),
      { isolationLevel: "Serializable" },
    );
    if ("error" in result)
      return fail(result.error, result.errorCode, result.errorParams);
    const { row, overridden } = result;

    await audit({
      action: data.decision === "APPROVED" ? "leave.approve" : "leave.reject",
      resource: `LeaveRequest:${row.id}`,
      diff: {
        decision: data.decision,
        notes,
        overrideBalance: overridden,
        employeeId: row.employeeId,
      },
    });
    await notifyEmployees([row.employeeId], leaveDecisionNotification(row, data.decision, notes));
    revalidateLeave(row.employeeId);
    return ok({ id: row.id, status: row.status });
  } catch (err) {
    if (isSerializationConflict(err)) return fail(CONFLICT_MESSAGE, "errors.conflict");
    return failFromUnknown(err);
  }
}

// ── Cancel ───────────────────────────────────────────────────────────────

/**
 * Employees: cancel own PENDING any time, own APPROVED before its start date.
 * Admins: cancel/revert any PENDING or APPROVED request (reason required when
 * reverting an APPROVED one, or any request that isn't their own).
 */
export async function cancelLeaveRequest(
  id: string,
  reason?: string,
): Promise<ActionResult> {
  const user = await requireUser();
  try {
    const note = reason?.trim() || null;
    const result = await db.$transaction(
      (tx) => cancelLeaveInTransaction(tx, { id, note, user }),
      { isolationLevel: "Serializable" },
    );
    if ("error" in result)
      return fail(result.error, result.errorCode, result.errorParams);

    await audit({
      action: result.byAdmin ? "leave.admin_cancel" : "leave.cancel",
      resource: `LeaveRequest:${id}`,
      diff: {
        wasApproved: result.wasApproved,
        reason: note,
        employeeId: result.employeeId,
      },
    });
    const range = `${formatDateOnly(result.startDate)} to ${formatDateOnly(result.endDate)}`;
    if (result.byAdmin) {
      await notifyEmployees([result.employeeId], leaveCancelledNotification(result, note));
    } else if (result.wasApproved) {
      await notifyAdmins({
        type: "LEAVE",
        title: "Approved leave cancelled",
        message: `An employee cancelled their approved ${result.leaveType.toLowerCase()} leave (${range}).`,
        link: "/admin/leave",
      });
    }
    revalidateLeave(result.employeeId);
    return ok();
  } catch (err) {
    if (isSerializationConflict(err)) return fail(CONFLICT_MESSAGE, "errors.conflict");
    return failFromUnknown(err);
  }
}

// ── Admin: balance adjustment ────────────────────────────────────────────

const adjustSchema = z.object({
  employeeId: z.string().min(1),
  leaveType: leaveTypeEnum,
  year: z.number().int().min(2000).max(2100),
  days: z.number().finite(),
  reason: z.string().trim().min(3, "Enter a reason (at least 3 characters).").max(500),
});

export async function adjustLeaveBalance(
  input: z.infer<typeof adjustSchema>,
): Promise<ActionResult> {
  const admin = await requireAdmin();
  try {
    const data = adjustSchema.parse(input);
    const checked = validateLeaveAdjustmentDays(data.days);
    if ("error" in checked) return fail(checked.error, checked.errorCode);
    const adjustment = { ...data, days: checked.days };

    const row = await createLeaveAdjustment(db, adjustment, admin.id);
    if ("error" in row) return fail(row.error, row.errorCode);
    await audit({
      action: "leave.adjust",
      resource: `LeaveAdjustment:${row.id}`,
      diff: {
        employeeId: data.employeeId,
        year: data.year,
        leaveType: data.leaveType,
        days: checked.days,
        reason: data.reason,
      },
    });
    await notifyEmployees([data.employeeId], leaveAdjustedNotification(adjustment));
    revalidateLeave(data.employeeId);
    return ok();
  } catch (err) {
    return failFromUnknown(err);
  }
}

// ── Admin: policy editor ─────────────────────────────────────────────────

const policySchema = z.object({
  policies: z
    .array(
      z.object({
        leaveType: leaveTypeEnum,
        daysPerYear: z.number().finite().min(0).max(365),
        unlimited: z.boolean(),
        accrualMode: z.enum(["ANNUAL_GRANT", "MONTHLY"]),
        carryoverMax: z.number().finite().min(0).max(365),
      }),
    )
    .min(1),
});

export async function saveLeavePolicies(
  input: z.infer<typeof policySchema>,
): Promise<ActionResult> {
  await requireAdmin();
  try {
    const { policies } = policySchema.parse(input);
    const before = await loadPolicies();
    const changes: Record<string, unknown> = {};
    await db.$transaction(async (tx) => {
      for (const p of policies) {
        const v = {
          daysPerYear: Math.round(p.daysPerYear * 10) / 10,
          unlimited: p.unlimited,
          accrualMode: p.accrualMode,
          carryoverMax: Math.round(p.carryoverMax * 10) / 10,
        };
        await tx.leavePolicy.upsert({
          where: { leaveType: p.leaveType },
          create: { leaveType: p.leaveType, ...v },
          update: v,
        });
        changes[p.leaveType] = { from: before[p.leaveType] ?? "default", to: v };
      }
    });
    await audit({
      action: "leave.policy_update",
      resource: "LeavePolicy",
      diff: changes,
    });
    revalidateLeave();
    return ok();
  } catch (err) {
    return failFromUnknown(err);
  }
}
