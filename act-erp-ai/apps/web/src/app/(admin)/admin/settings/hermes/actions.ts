"use server";

import { redirect } from "next/navigation";
import { z } from "zod";
import { requireAdmin } from "@/lib/auth";
import { db } from "@/lib/db";
import { hermesInputDigest } from "@/server/hermes-approval";
import { hermesApprovalDefinition } from "@/server/hermes-approval-registry";
import { hermesCompanyDocumentVersions } from "@/server/hermes-company-documents";
import { isWatchRule } from "@/server/hermes-watch-rules";

const auditPath = "/admin/settings/hermes";

/** Approve or decline a pending Hermes approval request. Approval binds the exact input, target and revision. */
export async function decideApprovalRequest(form: FormData) {
  const actor = await requireAdmin();
  const requestId = z.uuid().safeParse(form.get("approvalRequestId"));
  const decision = z.enum(["approve", "decline"]).safeParse(form.get("decision"));
  const reasonText = z.string().trim().max(500).safeParse(form.get("reason") ?? "");
  if (!requestId.success || !decision.success || !reasonText.success) redirect(`${auditPath}?approvalError=request`);

  const outcome = await db.$transaction(async (tx) => {
    const now = new Date();
    const pending = await tx.hermesApprovalRequest.findFirst({
      where: { id: requestId.data, status: "PENDING", expiresAt: { gt: now } },
    });
    if (!pending) return { error: "request" } as const;
    const definition = hermesApprovalDefinition(pending.operation);
    const resource = `${definition?.resourceType ?? "HermesApprovalRequest"}:${pending.targetId}`;
    const decide = (status: string, approvalId?: string) => tx.hermesApprovalRequest.updateMany({
      where: { id: pending.id, status: "PENDING" },
      data: { status, decidedById: actor.id, decidedAt: now, approvalId },
    });

    if (decision.data === "decline") {
      if ((await decide("DECLINED")).count !== 1) return { error: "request" } as const;
      await tx.auditLog.create({
        data: { actorId: actor.id, actorEmail: actor.email, action: "hermes.approval.decline", resource, diff: { approvalRequestId: pending.id, operation: pending.operation } },
      });
      return { declined: true } as const;
    }

    const input = definition?.input.safeParse(pending.input);
    if (!definition || !input?.success || hermesInputDigest(input.data) !== pending.inputDigest) return { error: "request" } as const;
    if (definition.reason !== "none" && reasonText.data.length < 3) return { error: "reason" } as const;
    const current = await definition.currentRevision(tx, pending.targetId, input.data);
    if (!current || (current.revision?.getTime() ?? null) !== (pending.expectedUpdatedAt?.getTime() ?? null)) {
      await decide("STALE");
      return { error: "stale" } as const;
    }
    const approval = await tx.hermesOperationApproval.create({
      data: {
        operation: pending.operation,
        targetId: pending.targetId,
        intent: pending.intent,
        inputDigest: pending.inputDigest,
        reason: definition.reason === "employee-facing" ? reasonText.data : undefined,
        expectedUpdatedAt: pending.expectedUpdatedAt,
        approvedById: actor.id,
        expiresAt: new Date(now.getTime() + 15 * 60_000),
      },
    });
    if ((await decide("APPROVED", approval.id)).count !== 1) throw new Error("Approval request changed during decision");
    await tx.auditLog.create({
      data: {
        actorId: actor.id,
        actorEmail: actor.email,
        action: "hermes.approval.grant",
        resource,
        diff: {
          approvalId: approval.id, approvalRequestId: pending.id, operation: pending.operation,
          ...(definition.reason === "audit" ? { reason: reasonText.data } : {}),
        },
      },
    });
    return { approvalId: approval.id } as const;
  });
  if ("error" in outcome) redirect(`${auditPath}?approvalError=${outcome.error}`);
  if ("approvalId" in outcome) redirect(`${auditPath}?approval=${outcome.approvalId}`);
  redirect(auditPath);
}

export async function approveWatchRuleChange(form: FormData) {
  const actor = await requireAdmin();
  const ruleId = z.string().max(80).safeParse(form.get("ruleId"));
  const enabled = z.enum(["true", "false"]).safeParse(form.get("enabled"));
  if (!ruleId.success || !enabled.success || !isWatchRule(ruleId.data)) {
    redirect(`${auditPath}?approvalError=invalid`);
  }

  const desired = enabled.data === "true";
  const approval = await db.$transaction(async (tx) => {
    const rule = await tx.watchRuleConfig.findUnique({
      where: { ruleId: ruleId.data },
      select: { updatedAt: true },
    });
    const created = await tx.hermesOperationApproval.create({
      data: {
        operation: "watch-rules:toggle",
        targetId: ruleId.data,
        intent: desired ? "enable" : "disable",
        expectedUpdatedAt: rule?.updatedAt ?? null,
        approvedById: actor.id,
        expiresAt: new Date(Date.now() + 15 * 60_000),
      },
    });
    await tx.auditLog.create({
      data: {
        actorId: actor.id,
        actorEmail: actor.email,
        action: "hermes.approval.grant",
        resource: `WatchRuleConfig:${ruleId.data}`,
        diff: { approvalId: created.id, enabled: desired },
      },
    });
    return created;
  });
  redirect(`${auditPath}?approval=${approval.id}`);
}

export async function approvePayrollPeriodChange(form: FormData) {
  const actor = await requireAdmin();
  const intent = z.enum(["close", "reopen"]).safeParse(form.get("intent"));
  const rawPeriod = form.get("periodId");
  const [id, revision, extra] = typeof rawPeriod === "string" ? rawPeriod.split("|", 3) : [];
  const periodId = z.string().regex(/^[A-Za-z0-9_-]{1,80}$/).safeParse(id);
  const version = z.iso.datetime().safeParse(revision);
  const why = z.string().trim().min(3).max(500).safeParse(form.get("reason"));
  const reopening = intent.data === "reopen";
  if (!intent.success || !periodId.success || !version.success || extra !== undefined ||
      (reopening ? !why.success : form.get("exportConfirmed") !== "on")) {
    redirect(`${auditPath}?approvalError=${reopening ? "payroll-reopen" : "payroll"}`);
  }
  const approval = await db.$transaction(async (tx) => {
    const period = await tx.payrollCalendar.findFirst({
      where: { id: periodId.data, updatedAt: new Date(version.data) },
      select: { closedAt: true, updatedAt: true },
    });
    if (!period || Boolean(period.closedAt) !== reopening) return null;
    const created = await tx.hermesOperationApproval.create({
      data: {
        operation: reopening ? "payroll-periods:reopen" : "payroll-periods:close",
        targetId: periodId.data,
        intent: intent.data,
        reason: reopening ? why.data : undefined,
        expectedUpdatedAt: period.updatedAt,
        approvedById: actor.id,
        expiresAt: new Date(Date.now() + 15 * 60_000),
      },
    });
    await tx.auditLog.create({
      data: {
        actorId: actor.id,
        actorEmail: actor.email,
        action: "hermes.approval.grant",
        resource: `PayrollCalendar:${periodId.data}`,
        diff: { approvalId: created.id, operation: created.operation },
      },
    });
    return created;
  });
  if (!approval) redirect(`${auditPath}?approvalError=${reopening ? "payroll-reopen" : "payroll"}`);
  redirect(`${auditPath}?approval=${approval.id}`);
}

export async function approveRecordChange(form: FormData) {
  const actor = await requireAdmin();
  const operation = z.enum(["company-documents:archive", "benefit-plans:deactivate", "reimbursements:reopen", "leave-requests:cancel", "time-approvals:approve", "time-approvals:reject", "schedules:delete"]).safeParse(form.get("operation"));
  const rawTarget = form.get("targetId");
  const [id, revision, extra] = typeof rawTarget === "string" ? rawTarget.split("|", 3) : [];
  const targetId = z.string().regex(/^[A-Za-z0-9_-]{1,80}$/).safeParse(id);
  const version = z.iso.datetime().safeParse(revision);
  const reason = z.string().trim().min(3).max(500).safeParse(form.get("reason"));
  const isTimeReview = operation.data === "time-approvals:approve" || operation.data === "time-approvals:reject";
  const needsRevision = isTimeReview || operation.data === "schedules:delete";
  if (!operation.success || !targetId.success || !reason.success || extra !== undefined ||
      (needsRevision ? !version.success : revision !== undefined)) {
    redirect(`${auditPath}?approvalError=catalog`);
  }
  const [resourceType, intent] = {
    "company-documents:archive": ["CompanyDocument", "archive"],
    "benefit-plans:deactivate": ["BenefitPlan", "deactivate"],
    "reimbursements:reopen": ["Reimbursement", "reopen"],
    "leave-requests:cancel": ["LeaveRequest", "cancel"],
    "time-approvals:approve": ["TimeEntry", "approve"],
    "time-approvals:reject": ["TimeEntry", "reject"],
    "schedules:delete": ["Schedule", "delete"],
  }[operation.data];
  if (isTimeReview && !actor.employeeId) redirect(`${auditPath}?approvalError=time`);
  const approval = await db.$transaction(async (tx) => {
    const target = intent === "archive"
      ? await tx.companyDocument.findFirst({
          where: { id: targetId.data, versions: { some: hermesCompanyDocumentVersions, every: hermesCompanyDocumentVersions } },
          select: { updatedAt: true },
        })
      : intent === "deactivate" ? await tx.benefitPlan.findFirst({
          where: { id: targetId.data, isActive: true },
          select: { updatedAt: true },
        }) : intent === "reopen" ? await tx.reimbursement.findFirst({
          where: { id: targetId.data, status: "REJECTED" },
          select: { updatedAt: true },
        }) : intent === "cancel" ? await tx.leaveRequest.findFirst({
          where: { id: targetId.data, status: { in: ["PENDING", "APPROVED"] } },
          select: { updatedAt: true },
        }) : intent === "delete" ? await tx.schedule.findFirst({
          where: { id: targetId.data, updatedAt: new Date(version.data!) },
          select: { updatedAt: true },
        }) : await tx.timeEntry.findFirst({
          where: { id: targetId.data, updatedAt: new Date(version.data!), status: "COMPLETED", approvalStatus: "PENDING", clockOut: { not: null } },
          select: { updatedAt: true },
        });
    if (!target) return null;
    const created = await tx.hermesOperationApproval.create({
      data: {
        operation: operation.data,
        targetId: targetId.data,
        intent,
        reason: intent === "cancel" || isTimeReview ? reason.data : undefined,
        expectedUpdatedAt: target.updatedAt,
        approvedById: actor.id,
        expiresAt: new Date(Date.now() + 15 * 60_000),
      },
    });
    await tx.auditLog.create({
      data: {
        actorId: actor.id,
        actorEmail: actor.email,
        action: "hermes.approval.grant",
        resource: `${resourceType}:${targetId.data}`,
        diff: { approvalId: created.id, operation: operation.data, ...(intent === "cancel" || isTimeReview ? {} : { reason: reason.data }) },
      },
    });
    return created;
  });
  if (!approval) redirect(`${auditPath}?approvalError=catalog`);
  redirect(`${auditPath}?approval=${approval.id}`);
}
