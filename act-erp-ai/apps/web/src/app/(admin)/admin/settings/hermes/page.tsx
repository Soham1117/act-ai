import Link from "next/link";
import { z } from "zod";
import { Button } from "@/components/ui/button";
import { Card, CardContent, CardHeader, CardTitle } from "@/components/ui/card";
import { Input } from "@/components/ui/input";
import { PageHeader } from "@/components/page-header";
import { requireAdmin } from "@/lib/auth";
import { db } from "@/lib/db";
import { BUSINESS_TIME_ZONE } from "@/lib/format";
import { addDaysDateOnly, dateOnlyToString, parseDateOnly } from "@/lib/time-rules";
import { hermesCompanyDocumentVersions } from "@/server/hermes-company-documents";
import { listHermesAuditEvents } from "@/server/hermes-audit-query";
import { listWatchRules } from "@/server/hermes-watch-rules";
import { hermesApprovalDefinition } from "@/server/hermes-approval-registry";
import { approveRecordChange, approvePayrollPeriodChange, approveWatchRuleChange, decideApprovalRequest } from "./actions";

const plainFilter = z.string().regex(/^[a-zA-Z0-9:._-]{1,128}$/);
const uuid = z.uuid();
const periods = { "24": 24, "168": 168, "744": 744 };
const selectClass = "h-9 w-full rounded-md border border-input bg-background px-2 text-sm focus-visible:ring-2 focus-visible:ring-ring";
const time = new Intl.DateTimeFormat("en-US", {
  timeZone: BUSINESS_TIME_ZONE,
  dateStyle: "medium",
  timeStyle: "short",
});

export const metadata = { title: "Hermes activity" };

export default async function HermesActivity({
  searchParams,
}: {
  searchParams: Promise<Record<string, string | string[] | undefined>>;
}) {
  await requireAdmin();
  const query = await searchParams;
  const operation = plainFilter.safeParse(query.operation);
  const target = plainFilter.safeParse(query.target);
  const requestId = uuid.safeParse(query.requestId);
  const approvalId = uuid.safeParse(query.approval);
  const hours = z.enum(["24", "168", "744"]).catch("168").parse(query.hours);
  const status = z.string().regex(/^[1-5][0-9]{2}$/).safeParse(query.status);
  const through = typeof query.through === "string" ? parseDateOnly(query.through) : null;
  const hasInvalidFilter = (Boolean(query.through) && !through) || [operation, target, requestId, status].some((field, index) =>
    !field.success && Boolean([query.operation, query.target, query.requestId, query.status][index]),
  );

  const [pendingRequests, events, rules, approved, payrollPeriods, closedPayrollPeriods, documents, benefitPlans, rejectedClaims, cancellableLeave, pendingTimeEntries, shifts] = await Promise.all([
    db.hermesApprovalRequest.findMany({
      where: { status: "PENDING", expiresAt: { gt: new Date() } },
      orderBy: [{ createdAt: "asc" }, { id: "asc" }],
      take: 50,
    }),
    hasInvalidFilter ? [] : listHermesAuditEvents({
      hours: periods[hours],
      endsBefore: through ? addDaysDateOnly(through, 1) : undefined,
      operation: operation.data,
      target: target.data,
      requestId: requestId.data,
      status: status.success ? Number(status.data) : undefined,
    }),
    listWatchRules(),
    approvalId.success ? db.hermesOperationApproval.findUnique({ where: { id: approvalId.data } }) : null,
    db.payrollCalendar.findMany({
      where: { closedAt: null },
      orderBy: [{ payPeriodEnd: "desc" }, { id: "asc" }],
      take: 50,
      select: { id: true, title: true, payPeriodStart: true, payPeriodEnd: true, updatedAt: true },
    }),
    db.payrollCalendar.findMany({
      where: { closedAt: { not: null } },
      orderBy: [{ payPeriodEnd: "desc" }, { id: "asc" }],
      take: 50,
      select: { id: true, title: true, payPeriodStart: true, payPeriodEnd: true, updatedAt: true },
    }),
    db.companyDocument.findMany({
      where: { versions: { some: hermesCompanyDocumentVersions, every: hermesCompanyDocumentVersions } },
      orderBy: [{ title: "asc" }, { id: "asc" }],
      take: 50,
      select: { id: true, title: true },
    }),
    db.benefitPlan.findMany({
      where: { isActive: true },
      orderBy: [{ name: "asc" }, { id: "asc" }],
      take: 50,
      select: { id: true, name: true, type: true },
    }),
    db.reimbursement.findMany({
      where: { status: "REJECTED" },
      orderBy: [{ reviewedAt: "desc" }, { id: "asc" }],
      take: 50,
      select: { id: true, title: true, employee: { select: { name: true } }, expenseDate: true },
    }),
    db.leaveRequest.findMany({
      where: { status: { in: ["PENDING", "APPROVED"] } },
      orderBy: [{ startDate: "desc" }, { id: "asc" }],
      take: 50,
      select: { id: true, status: true, leaveType: true, startDate: true, endDate: true, employee: { select: { name: true } } },
    }),
    db.timeEntry.findMany({
      where: { status: "COMPLETED", approvalStatus: "PENDING", clockOut: { not: null } },
      orderBy: [{ date: "desc" }, { id: "asc" }],
      take: 50,
      select: { id: true, date: true, clockIn: true, clockOut: true, totalWorkMin: true, updatedAt: true, employee: { select: { name: true } } },
    }),
    db.schedule.findMany({
      orderBy: [{ date: "desc" }, { startTime: "asc" }, { id: "asc" }],
      take: 50,
      select: { id: true, date: true, startTime: true, endTime: true, jobCode: true, updatedAt: true, employee: { select: { name: true } } },
    }),
  ]);

  const timeEntryOptions = pendingTimeEntries.map((entry) => ({
    id: `${entry.id}|${entry.updatedAt.toISOString()}`,
    label: `${entry.employee.name} · ${dateOnlyToString(entry.date)} · ${time.format(entry.clockIn)} to ${entry.clockOut ? time.format(entry.clockOut) : "—"} CT · ${entry.totalWorkMin} min`,
  }));

  return (
    <div className="min-w-0 space-y-6">
      <PageHeader title="Hermes activity" description="Search Persona API requests and review approval references." />
      <Card>
        <CardHeader><CardTitle>Audit events</CardTitle></CardHeader>
        <CardContent className="space-y-4">
          <form method="get" className="grid gap-3 sm:grid-cols-2 xl:grid-cols-3">
            <label className="space-y-1 text-sm">Operation
              <Input name="operation" defaultValue={operation.data} maxLength={128} autoComplete="off" spellCheck={false} placeholder="schedules:read" />
            </label>
            <label className="space-y-1 text-sm">Target
              <Input name="target" defaultValue={target.data} maxLength={128} autoComplete="off" spellCheck={false} />
            </label>
            <label className="space-y-1 text-sm">Request ID
              <Input name="requestId" defaultValue={requestId.data} maxLength={36} autoComplete="off" spellCheck={false} />
            </label>
            <label className="space-y-1 text-sm">HTTP status
              <Input name="status" defaultValue={status.data} maxLength={3} inputMode="numeric" autoComplete="off" />
            </label>
            <label className="space-y-1 text-sm">Time window
              <select name="hours" className={selectClass} defaultValue={hours}>
                <option value="24">Last 24 hours</option>
                <option value="168">Last 7 days</option>
                <option value="744">Last 31 days</option>
              </select>
            </label>
            <label className="space-y-1 text-sm">Through date (UTC)
              <Input type="date" name="through" defaultValue={through ? dateOnlyToString(through) : undefined} />
            </label>
            <div className="flex items-end gap-2">
              <Button type="submit">Filter events</Button>
              <Link href="/admin/settings/hermes" className="px-2 py-2 text-sm underline underline-offset-4">Clear filters</Link>
            </div>
          </form>
          {hasInvalidFilter ? <p role="alert" className="text-sm">Check the filter values and try again.</p>
            : events.length === 0 ? <p className="text-sm text-muted-foreground">No Hermes events match this search.</p>
            : <ol className="divide-y border-y">
              {events.map((event) => {
                const diff = event.diff && typeof event.diff === "object" && !Array.isArray(event.diff) ? event.diff : {};
                return (
                  <li key={event.id} className="grid min-w-0 gap-2 py-3 text-sm sm:grid-cols-2">
                    <div className="min-w-0 space-y-1">
                      <p className="break-all font-medium" translate="no">{event.action.slice(7)}</p>
                      <p className="break-all text-muted-foreground" translate="no">{event.resource}</p>
                      <p className="break-all text-muted-foreground">{event.actorEmail ?? "Unauthenticated"}</p>
                    </div>
                    <div className="min-w-0 space-y-1 text-muted-foreground">
                      <time className="tabular-nums" dateTime={event.createdAt.toISOString()}>{time.format(event.createdAt)} CT</time>
                      {typeof diff.status === "number" && <p>HTTP {diff.status}</p>}
                      {typeof diff.requestId === "string" && <p className="break-all" translate="no">Request {diff.requestId}</p>}
                      {typeof diff.approvalId === "string" && <p className="break-all" translate="no">Approval {diff.approvalId}</p>}
                    </div>
                  </li>
                );
              })}
            </ol>}
          {events.length === 50 && <p className="text-sm text-muted-foreground">Showing the 50 most recent results. Narrow the filters to find older events.</p>}
        </CardContent>
      </Card>

      <Card>
        <CardHeader><CardTitle>Approve a Watch rule change</CardTitle></CardHeader>
        <CardContent className="space-y-4">
          <form action={approveWatchRuleChange} className="grid gap-3 sm:grid-cols-[2fr_1fr_auto]">
            <label className="min-w-0 space-y-1 text-sm">Watch rule
              <select name="ruleId" className={selectClass} defaultValue="" required>
                <option value="" disabled>Choose a rule</option>
                {rules.map((rule) => <option key={rule.ruleId} value={rule.ruleId}>{rule.label} ({rule.enabled ? "On" : "Off"})</option>)}
              </select>
            </label>
            <label className="space-y-1 text-sm">Approved state
              <select name="enabled" className={selectClass} defaultValue="" required>
                <option value="" disabled>Choose a state</option>
                <option value="true">Turn on</option>
                <option value="false">Turn off</option>
              </select>
            </label>
            <Button type="submit" className="self-end">Grant approval</Button>
          </form>
          {query.approvalError === "invalid" && <p role="alert" className="text-sm">Choose a valid rule and state.</p>}
        </CardContent>
      </Card>

      <Card>
        <CardHeader><CardTitle>Approve a payroll period close</CardTitle></CardHeader>
        <CardContent>
          <form action={approvePayrollPeriodChange} className="space-y-3">
            <input type="hidden" name="intent" value="close" />
            <label className="block space-y-1 text-sm">Open payroll period
              <select name="periodId" className={selectClass} defaultValue="" required>
                <option value="" disabled>Choose a period</option>
                {payrollPeriods.map((period) => (
                  <option key={period.id} value={`${period.id}|${period.updatedAt.toISOString()}`}>
                    {period.title} · {dateOnlyToString(period.payPeriodStart)} to {dateOnlyToString(period.payPeriodEnd)}
                  </option>
                ))}
              </select>
            </label>
            <label className="flex items-start gap-2 text-sm">
              <input className="mt-0.5" type="checkbox" name="exportConfirmed" required />
              I confirm that the hours for this period have been exported.
            </label>
            <Button type="submit" disabled={!payrollPeriods.length}>Grant payroll close approval</Button>
          </form>
          {query.approvalError === "payroll" && <p role="alert" className="mt-3 text-sm">Choose an open pay period and confirm that its hours were exported.</p>}
        </CardContent>
      </Card>

      <Card>
        <CardHeader><CardTitle>Approve a payroll period reopening</CardTitle></CardHeader>
        <CardContent>
          <form action={approvePayrollPeriodChange} className="space-y-3">
            <input type="hidden" name="intent" value="reopen" />
            <label className="block space-y-1 text-sm">Closed payroll period
              <select name="periodId" className={selectClass} defaultValue="" required>
                <option value="" disabled>Choose a period</option>
                {closedPayrollPeriods.map((period) => (
                  <option key={period.id} value={`${period.id}|${period.updatedAt.toISOString()}`}>
                    {period.title} · {dateOnlyToString(period.payPeriodStart)} to {dateOnlyToString(period.payPeriodEnd)}
                  </option>
                ))}
              </select>
            </label>
            <label className="block space-y-1 text-sm">Reason for reopening
              <Input name="reason" minLength={3} maxLength={500} required autoComplete="off" />
            </label>
            <Button type="submit" disabled={!closedPayrollPeriods.length}>Grant payroll reopen approval</Button>
          </form>
          {query.approvalError === "payroll-reopen" && <p role="alert" className="mt-3 text-sm">Choose a current closed pay period and enter a reason of at least three characters.</p>}
        </CardContent>
      </Card>

      <Card>
        <CardHeader><CardTitle>Hermes approval requests</CardTitle></CardHeader>
        <CardContent className="space-y-4">
          {!pendingRequests.length && <p className="text-sm text-muted-foreground">No pending requests.</p>}
          {pendingRequests.map((pending) => {
            const definition = hermesApprovalDefinition(pending.operation);
            return (
              <form key={pending.id} action={decideApprovalRequest} className="min-w-0 space-y-2 rounded-md border p-3 text-sm">
                <input type="hidden" name="approvalRequestId" value={pending.id} />
                <p className="font-medium">{definition?.label ?? pending.operation}</p>
                {pending.summary && <p className="whitespace-pre-line">{pending.summary}</p>}
                <p className="break-all text-muted-foreground" translate="no">
                  {pending.operation} · {definition?.resourceType ?? "Record"} {pending.targetId}
                  {pending.expectedUpdatedAt && ` · revision ${pending.expectedUpdatedAt.toISOString()}`} · requested {time.format(pending.createdAt)} CT
                </p>
                <pre className="max-h-48 overflow-auto rounded bg-muted p-2 text-xs" translate="no">{JSON.stringify(pending.input, null, 2)}</pre>
                <label className="block space-y-1">{definition?.reason === "employee-facing" ? "Reason (shared with the employee)" : "Reason"}
                  <Input name="reason" maxLength={500} autoComplete="off" required={definition?.reason !== "none"} minLength={definition?.reason === "none" ? 0 : 3} />
                </label>
                <div className="flex gap-2">
                  <Button type="submit" name="decision" value="approve" disabled={!definition}>Approve</Button>
                  <Button type="submit" name="decision" value="decline" variant="outline" formNoValidate>Decline</Button>
                </div>
              </form>
            );
          })}
          {query.approvalError === "request" && <p role="alert" className="text-sm">That request is no longer pending.</p>}
          {query.approvalError === "reason" && <p role="alert" className="text-sm">Enter a reason of at least three characters.</p>}
          {query.approvalError === "stale" && <p role="alert" className="text-sm">The record changed after Hermes asked. Ask Hermes to propose it again.</p>}
        </CardContent>
      </Card>

      <Card>
        <CardHeader><CardTitle>Approve a record change</CardTitle></CardHeader>
        <CardContent className="grid gap-4 lg:grid-cols-2">
          <CatalogApprovalForm operation="company-documents:archive" label="Archive a company document" buttonLabel="Grant approval to archive" items={documents.map(({ id, title }) => ({ id, label: title }))} />
          <CatalogApprovalForm operation="benefit-plans:deactivate" label="Deactivate a benefit plan" buttonLabel="Grant approval to deactivate" items={benefitPlans.map(({ id, name, type }) => ({ id, label: `${name} · ${type}` }))} />
          <CatalogApprovalForm
            operation="reimbursements:reopen"
            label="Reopen a rejected reimbursement"
            buttonLabel="Grant approval to reopen"
            items={rejectedClaims.map((claim) => ({
              id: claim.id,
              label: `${claim.employee.name} · ${claim.title} · ${dateOnlyToString(claim.expenseDate)}`,
            }))}
          />
          <CatalogApprovalForm
            operation="leave-requests:cancel"
            label="Cancel a leave request"
            buttonLabel="Grant approval to cancel leave"
            reasonLabel="Reason (shared with the employee)"
            items={cancellableLeave.map((leave) => ({
              id: leave.id,
              label: `${leave.employee.name} · ${leave.leaveType} · ${dateOnlyToString(leave.startDate)} to ${dateOnlyToString(leave.endDate)} · ${leave.status}`,
            }))}
          />
          <CatalogApprovalForm
            operation="time-approvals:approve"
            label="Approve a completed time entry"
            buttonLabel="Grant time entry approval"
            reasonLabel="Note (shared with the employee)"
            items={timeEntryOptions}
          />
          <CatalogApprovalForm
            operation="time-approvals:reject"
            label="Reject a completed time entry"
            buttonLabel="Grant time entry rejection"
            reasonLabel="Reason (shared with the employee)"
            items={timeEntryOptions}
          />
          <CatalogApprovalForm
            operation="schedules:delete"
            label="Cancel a scheduled shift"
            buttonLabel="Grant approval to cancel shift"
            items={shifts.map((shift) => ({
              id: `${shift.id}|${shift.updatedAt.toISOString()}`,
              label: `${shift.employee.name} · ${dateOnlyToString(shift.date)} · ${shift.startTime}–${shift.endTime} · ${shift.jobCode}`,
            }))}
          />
          {query.approvalError === "time" && <p role="alert" className="text-sm">A linked employee profile is required to review time entries.</p>}
          {query.approvalError === "catalog" && <p role="alert" className="text-sm">Choose an eligible item and enter a reason of at least three characters.</p>}
        </CardContent>
      </Card>
      {approved && <div role="status" className="space-y-1 rounded-md border p-3 text-sm">
            <p className="break-all" translate="no">Approval {approved.id}</p>
            <p className="break-all">{approved.operation} · {approved.targetId} · {approved.intent}</p>
            <p>{approved.consumedAt ? "Used" : `Expires ${time.format(approved.expiresAt)} CT`}</p>
      </div>}
    </div>
  );
}

function CatalogApprovalForm({ operation, label, buttonLabel, items, reasonLabel = "Reason" }: {
  operation: string;
  label: string;
  buttonLabel: string;
  reasonLabel?: string;
  items: { id: string; label: string }[];
}) {
  return (
    <form action={approveRecordChange} className="min-w-0 space-y-3">
      <input type="hidden" name="operation" value={operation} />
      <label className="block space-y-1 text-sm">{label}
        <select name="targetId" className={selectClass} defaultValue="" required>
          <option value="" disabled>{items.length ? "Choose an item" : "No eligible items"}</option>
          {items.map((item) => <option key={item.id} value={item.id}>{item.label}</option>)}
        </select>
      </label>
      <label className="block space-y-1 text-sm">{reasonLabel}
        <Input name="reason" minLength={3} maxLength={500} required autoComplete="off" />
      </label>
      <Button type="submit" disabled={!items.length}>{buttonLabel}</Button>
    </form>
  );
}
