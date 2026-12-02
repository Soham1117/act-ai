"use server";

import { revalidatePath } from "next/cache";
import { z } from "zod";
import { db } from "@/lib/db";
import { requireAdmin, requireWritableUser, ReadOnlyAccountError } from "@/lib/auth";
import { READ_ONLY_MESSAGE } from "@/lib/access";
import { uploadFile, deleteFile } from "@/lib/storage";
import { audit } from "@/lib/audit";
import { reopenedReimbursementNotification, reopenReimbursementInTransaction } from "@/server/reimbursement-reopen";
import { validateUpload } from "@/lib/upload-validation";
import { notifyAdmins, notifyEmployees } from "@/lib/notify";
import { MAX_RECEIPTS } from "@/lib/reimbursement";
import { reviewReimbursementInTransaction, reimbursementReviewNotification, ReimbursementReviewError } from "@/server/reimbursement-review";
import {
  createReimbursementInTransaction,
  reimbursementClaimSchema,
  reimbursementSubmittedNotification,
  validateReimbursementClaim,
} from "@/server/reimbursement-submit";
import { ok, fail, failFromUnknown, type ActionResult } from "@/lib/action-result";

function revalidateAll() {
  revalidatePath("/dashboard/reimbursements");
  revalidatePath("/admin/reimbursements");
}

export async function submitReimbursement(
  input: z.input<typeof reimbursementClaimSchema>,
  receipts: { name: string; type: string; size: number; bytes: ArrayBuffer }[] = [],
): Promise<ActionResult<{ id: string; status: string }>> {
  const uploadedKeys: string[] = [];
  try {
    const user = await requireWritableUser();
    if (!user.employeeId) {
      return fail(
        "Your account has no employee profile yet. Ask an admin to create one before you can submit a reimbursement.",
        "errors.reimbursements.yourAccountHasNoEmployeeProfile_5421b",
      );
    }
    const data = reimbursementClaimSchema.parse(input);

    const checked = validateReimbursementClaim(data);
    if ("error" in checked)
      return fail(checked.error, checked.errorCode, checked.errorParams);
    const { expenseDate } = checked;

    if (receipts.length > MAX_RECEIPTS) {
      return fail(
        `Attach at most ${MAX_RECEIPTS} receipts per claim.`,
        "errors.receiptLimit",
        { count: MAX_RECEIPTS },
      );
    }
    const validated: Array<{
      name: string;
      bytes: ArrayBuffer;
      v: Extract<ReturnType<typeof validateUpload>, { ok: true }>;
    }> = [];
    for (const f of receipts) {
      const v = validateUpload("receipt", { name: f.name, bytes: f.bytes });
      if (!v.ok)
        return fail(
          `${f.name}: ${v.error}`,
          "businessErrors.reimbursement.receiptUpload",
          { file: f.name },
        );
      validated.push({ name: f.name, bytes: f.bytes, v });
    }

    const uploaded: {
      fileName: string;
      originalName: string;
      fileUrl: string;
      fileSize: number;
      mimeType: string;
    }[] = [];
    let i = 0;
    for (const f of validated) {
      const path = `${user.employeeId}/${Date.now()}-${i++}-${f.v.safeFileName}`;
      const { key } = await uploadFile("reimbursement-receipts", path, f.bytes, {
        contentType: f.v.contentType,
      });
      uploadedKeys.push(path);
      uploaded.push({
        fileName: path,
        originalName: f.v.safeFileName,
        fileUrl: key,
        fileSize: f.v.size,
        mimeType: f.v.contentType,
      });
    }

    const created = await db.$transaction((tx) =>
      createReimbursementInTransaction(tx, {
        employeeId: user.employeeId!,
        data,
        expenseDate,
        receipts: uploaded,
      }),
    );

    await audit({
      action: "reimbursement.submit",
      resource: `Reimbursement:${created.id}`,
      diff: { amount: data.amount, category: data.category, receipts: uploaded.length },
    });
    await notifyAdmins(reimbursementSubmittedNotification(user.name ?? "An employee", data));
    revalidateAll();
    return ok({ id: created.id, status: created.status });
  } catch (err) {
    // Don't orphan receipt objects when the claim itself failed.
    for (const p of uploadedKeys)
      await deleteFile("reimbursement-receipts", p).catch(() => null);
    if (err instanceof ReadOnlyAccountError)
      return fail(READ_ONLY_MESSAGE, "common.readOnly");
    return failFromUnknown(err);
  }
}

const reviewSchema = z.object({
  reimbursementId: z.string(),
  status: z.enum(["UNDER_REVIEW", "APPROVED", "REJECTED", "PAID"]),
  note: z.string().trim().max(1000).optional(),
  paidAmount: z.coerce.number().optional(),
});

export async function reviewReimbursement(
  input: z.input<typeof reviewSchema>,
): Promise<ActionResult<{ id: string; status: string }>> {
  const admin = await requireAdmin();
  try {
    const data = reviewSchema.parse(input);

    if (data.status === "REJECTED" && !data.note) {
      return fail(
        "Enter a reason for rejecting this claim. The employee will see it.",
        "errors.reimbursements.enterAReasonForRejectingThis_0d97b",
      );
    }

    const result = await db.$transaction((tx) =>
      reviewReimbursementInTransaction(tx, {
        id: data.reimbursementId,
        status: data.status,
        note: data.note,
        paidAmount: data.paidAmount,
        reviewerId: admin.employeeId ?? null,
      }),
    );

    await audit({
      action: `reimbursement.${data.status.toLowerCase()}`,
      resource: `Reimbursement:${data.reimbursementId}`,
      diff: {
        from: result.from,
        status: data.status,
        paidAmount: result.paidAmount,
        note: data.note,
      },
    });

    const r = result.current;
    await notifyEmployees(
      [r.employeeId],
      reimbursementReviewNotification(r, data.status, data.note, result.paidAmount),
    );

    revalidateAll();
    return ok({ id: r.id, status: data.status });
  } catch (err) {
    if (err instanceof ReimbursementReviewError)
      return fail(err.message, err.errorCode, err.errorParams);
    return failFromUnknown(err);
  }
}

/** Admin: put a rejected claim back in the queue (audited, recorded in history). */
export async function reopenReimbursement(input: {
  reimbursementId: string;
  note?: string;
}): Promise<ActionResult<{ id: string }>> {
  const admin = await requireAdmin();
  try {
    const note = input.note?.trim() || undefined;
    const result = await db.$transaction((tx) => reopenReimbursementInTransaction(tx, {
      id: input.reimbursementId,
      reviewerId: admin.employeeId ?? null,
      note,
    }));
    await audit({
      action: "reimbursement.reopen",
      resource: `Reimbursement:${input.reimbursementId}`,
      diff: { note },
    });
    await notifyEmployees([result.employeeId], reopenedReimbursementNotification(result.title));
    revalidateAll();
    return ok({ id: result.id });
  } catch (err) {
    return failFromUnknown(err);
  }
}
