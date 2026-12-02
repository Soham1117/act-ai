import type { Prisma } from "@prisma/client";
import { z } from "zod";
import { db } from "@/lib/db";
import { LEAVE_TYPES } from "@/lib/leave-balance";
import { MAX_RECEIPTS } from "@/lib/reimbursement";
import { deleteFile, uploadFile } from "@/lib/storage";
import { UPLOAD_SPECS, validateUpload } from "@/lib/upload-validation";
import { hermesInputDigest } from "@/server/hermes-approval";
import { hermesReporting } from "@/server/hermes-reporting";
import {
  badRequest, hermesId, idempotencyReceiptId, idempotentWrite, readBoundedBody,
} from "@/server/hermes-requests-write";
import {
  createLeaveRequestInTransaction, leaveSubmittedNotification, validateLeaveSubmission,
} from "@/server/leave-submit";
import {
  createReimbursementInTransaction, reimbursementClaimSchema, reimbursementSubmittedNotification,
  validateReimbursementClaim,
} from "@/server/reimbursement-submit";
import { REQUEST_TYPES, createRequestInTransaction } from "@/server/request-transition";

// Routine writes on behalf of an employee. Each creates a PENDING record that still needs an approved decision.

type Context = { requestId: string; credentialId: string };

async function notifyAdminsInTransaction(tx: Prisma.TransactionClient, payload: Record<string, unknown>) {
  const admins = await tx.employee.findMany({
    where: { employmentStatus: "ACTIVE", user: { role: "ADMIN" } },
    select: { id: true },
  });
  if (admins.length === 0) return;
  await tx.notification.create({
    data: {
      ...(payload as Prisma.NotificationUncheckedCreateInput),
      recipients: { createMany: { data: admins.map((admin) => ({ employeeId: admin.id })), skipDuplicates: true } },
    },
  });
}

// ── Leave ────────────────────────────────────────────────────────────────

const leaveSchema = z.strictObject({
  employeeId: hermesId,
  leaveType: z.enum(LEAVE_TYPES),
  startDate: z.string().regex(/^\d{4}-\d{2}-\d{2}$/),
  endDate: z.string().regex(/^\d{4}-\d{2}-\d{2}$/),
  startHalfDay: z.boolean().optional(),
  endHalfDay: z.boolean().optional(),
  description: z.string().max(500).optional(),
});

/** Submit leave for an employee. Never auto-approves, and a start date in the past is rejected. */
export function createHermesLeave(request: Request, context: Context) {
  return idempotentWrite(request, context, {
    scope: "leave-requests:create",
    input: leaveSchema,
    target: "LeaveRequest",
    isolation: "Serializable",
    revalidatePaths: ["/dashboard/leave", "/dashboard", "/admin/leave"],
    async apply(tx, { employeeId, ...data }) {
      const validated = validateLeaveSubmission(data, false);
      if ("error" in validated) return { error: validated.error, status: 422 };
      const created = await createLeaveRequestInTransaction(tx, employeeId, data, validated);
      if ("error" in created) return { error: created.error, status: 409 };
      await notifyAdminsInTransaction(tx, leaveSubmittedNotification(created.name, data, validated));
      return {
        resource: `LeaveRequest:${created.id}`,
        body: { id: created.id, status: "PENDING", totalDays: validated.totalDays },
        audit: { employeeId, leaveType: data.leaveType, startDate: data.startDate, endDate: data.endDate, totalDays: validated.totalDays },
      };
    },
  });
}

// ── Reimbursements ───────────────────────────────────────────────────────

const claimSchema = reimbursementClaimSchema.extend({ employeeId: hermesId }).strict();

/** Submit a claim for an employee. Attach receipts afterwards with the receipt upload. */
export function createHermesReimbursement(request: Request, context: Context) {
  return idempotentWrite(request, context, {
    scope: "reimbursements:create",
    input: claimSchema,
    target: "Reimbursement",
    revalidatePaths: ["/dashboard/reimbursements", "/admin/reimbursements"],
    async apply(tx, { employeeId, ...data }) {
      const checked = validateReimbursementClaim(data);
      if ("error" in checked) return { error: checked.error, status: 422 };
      const employee = await tx.employee.findUnique({ where: { id: employeeId }, select: { name: true, employmentStatus: true } });
      if (!employee || (employee.employmentStatus !== "ACTIVE" && employee.employmentStatus !== "ON_LEAVE")) {
        return { error: "Claims can only be submitted for active employees.", status: 409 };
      }
      const created = await createReimbursementInTransaction(tx, { employeeId, data, expenseDate: checked.expenseDate, receipts: [] });
      await notifyAdminsInTransaction(tx, reimbursementSubmittedNotification(employee.name, data));
      return {
        resource: `Reimbursement:${created.id}`,
        body: { id: created.id, status: created.status },
        audit: { employeeId, amount: data.amount, category: data.category },
      };
    },
  });
}

const receiptQuery = z.strictObject({ reimbursementId: hermesId, fileName: z.string().min(1).max(120) });

/**
 * Attach one receipt to a PENDING claim. The body is the raw file (PDF, PNG or JPEG, up to the UI's 8 MB limit),
 * validated by extension and file signature exactly as the employee form does.
 */
export function uploadHermesReceipt(request: Request) {
  return hermesReporting(request, "reimbursement-receipts:create", async (context) => {
    const params = new URL(request.url).searchParams;
    const query = receiptQuery.safeParse({ reimbursementId: params.get("reimbursementId"), fileName: params.get("fileName") });
    const key = request.headers.get("Idempotency-Key") ?? "";
    if (!query.success || !/^[A-Za-z0-9_-]{16,80}$/.test(key)) {
      return badRequest("Provide reimbursementId, fileName and a valid Idempotency-Key.", "ReimbursementReceipt");
    }
    const { reimbursementId, fileName } = query.data;
    const target = `Reimbursement:${reimbursementId}`;

    const bytes = await readBoundedBody(request, UPLOAD_SPECS.receipt.maxBytes);
    if (!bytes || bytes.length === 0) return badRequest("Send the receipt file as the request body (at most 8 MB).", target);
    const file = validateUpload("receipt", { name: fileName, bytes });
    if (!file.ok) return { response: Response.json({ error: file.error }, { status: 422 }), target };

    const claim = await db.reimbursement.findUnique({ where: { id: reimbursementId }, select: { employeeId: true } });
    if (!claim) return { response: new Response(null, { status: 404 }), target };

    const path = `${claim.employeeId}/hermes-${hermesInputDigest(key).slice(0, 12)}-${file.sha256.slice(0, 12)}-${file.safeFileName}`;
    const prior = await db.auditLog.findUnique({
      where: { id: idempotencyReceiptId("reimbursement-receipts:create", key) },
      select: { id: true },
    });
    let uploadedKey: string | null = null;
    if (!prior) uploadedKey = (await uploadFile("reimbursement-receipts", path, bytes, { contentType: file.contentType })).key;

    let result;
    try {
      result = await idempotentWrite(request, context, {
        scope: "reimbursement-receipts:create",
        input: z.strictObject({ reimbursementId: hermesId, fileName: z.string(), sha256: z.string() }),
        parsed: { reimbursementId, fileName: file.safeFileName, sha256: file.sha256 },
        target,
        isolation: "Serializable",
        revalidatePaths: ["/dashboard/reimbursements", "/admin/reimbursements"],
        async apply(tx) {
          const current = await tx.reimbursement.findUnique({
            where: { id: reimbursementId },
            select: { status: true, _count: { select: { receipts: true } } },
          });
          if (!current) return { error: "That claim no longer exists.", status: 404 };
          if (current.status !== "PENDING") return { error: "Receipts can only be added to a pending claim.", status: 409 };
          if (current._count.receipts >= MAX_RECEIPTS) return { error: `A claim can have at most ${MAX_RECEIPTS} receipts.`, status: 409 };
          const receipt = await tx.reimbursementReceipt.create({
            data: {
              reimbursementId,
              fileName: path,
              originalName: file.safeFileName,
              fileUrl: uploadedKey ?? `reimbursement-receipts/${path}`,
              fileSize: file.size,
              mimeType: file.contentType,
            },
          });
          return {
            resource: `ReimbursementReceipt:${receipt.id}`,
            body: { id: receipt.id, reimbursementId },
            audit: { reimbursementId, fileSize: file.size, mimeType: file.contentType },
          };
        },
      });
    } catch (error) {
      if (uploadedKey) await deleteFile("reimbursement-receipts", path).catch(() => null);
      throw error;
    }
    // Do not orphan the object when the receipt row was not written.
    if (uploadedKey && result.response.status >= 400) await deleteFile("reimbursement-receipts", path).catch(() => null);
    return result;
  });
}

// ── Generic employee requests ────────────────────────────────────────────

const requestSchema = z.strictObject({
  employeeId: hermesId,
  type: z.enum(REQUEST_TYPES).exclude(["LEAVE_REQUEST"]),
  title: z.string().trim().min(2).max(120),
  description: z.string().trim().min(2).max(5000),
});

/** File a general request for an employee. Time off goes through the leave endpoint, as in the UI. */
export function createHermesRequest(request: Request, context: Context) {
  return idempotentWrite(request, context, {
    scope: "requests:create",
    input: requestSchema,
    target: "Request",
    revalidatePaths: ["/dashboard/requests", "/dashboard", "/admin/requests"],
    async apply(tx, data) {
      const employee = await tx.employee.findUnique({ where: { id: data.employeeId }, select: { name: true } });
      if (!employee) return { error: "That employee does not exist.", status: 404 };
      const created = await createRequestInTransaction(tx, data);
      await notifyAdminsInTransaction(tx, {
        type: "REQUEST",
        title: "New employee request",
        message: `${employee.name} submitted "${data.title}" (${data.type.replace(/_/g, " ").toLowerCase()}).`,
        link: "/admin/requests",
      });
      return {
        resource: `Request:${created.id}`,
        body: { id: created.id, status: "PENDING" },
        audit: { employeeId: data.employeeId, type: data.type },
      };
    },
  });
}
