import type { Prisma } from "@prisma/client";
import { z } from "zod";
import { businessDateOnly, formatCurrency } from "@/lib/format";
import { MAX_REIMBURSEMENT_AMOUNT, validateClaimAmount } from "@/lib/reimbursement";

export const reimbursementClaimSchema = z.object({
  title: z.string().trim().min(2).max(100),
  category: z.enum([
    "TRAVEL",
    "MEALS",
    "OFFICE_SUPPLIES",
    "TRAINING",
    "EQUIPMENT",
    "MEDICAL",
    "FUEL",
    "ACCOMMODATION",
    "OTHER",
  ]),
  amount: z.coerce.number(),
  currency: z.string().length(3).default("USD"),
  description: z.string().trim().min(2).max(500),
  expenseDate: z.string().regex(/^\d{4}-\d{2}-\d{2}$/, "Enter a valid expense date"),
  priority: z.enum(["LOW", "MEDIUM", "HIGH", "URGENT"]).default("MEDIUM"),
});

export type ReimbursementClaim = z.output<typeof reimbursementClaimSchema>;

export type ReimbursementFailure = {
  error: string;
  errorCode: string;
  errorParams?: Record<string, string | number>;
};

export type ReceiptRecord = {
  fileName: string;
  originalName: string;
  fileUrl: string;
  fileSize: number;
  mimeType: string;
};

/** Amount and expense-date rules shared by the employee form and the Hermes API. */
export function validateReimbursementClaim(data: ReimbursementClaim): ReimbursementFailure | { expenseDate: Date } {
  const amountCheck = validateClaimAmount(data.amount);
  if (!amountCheck.ok)
    return {
      error: amountCheck.error,
      errorCode: "businessErrors.reimbursement.amount",
      errorParams: { limit: MAX_REIMBURSEMENT_AMOUNT.toLocaleString("en-US") },
    };

  const expenseDate = new Date(`${data.expenseDate}T00:00:00.000Z`);
  if (Number.isNaN(expenseDate.getTime()))
    return {
      error: "Enter a valid expense date.",
      errorCode: "errors.reimbursements.enterAValidExpenseDate_93621",
    };
  if (expenseDate > businessDateOnly())
    return {
      error: "The expense date can't be in the future.",
      errorCode: "errors.reimbursements.theExpenseDateCantBeIn_1ddc7",
    };
  return { expenseDate };
}

export async function createReimbursementInTransaction(
  tx: Prisma.TransactionClient,
  input: { employeeId: string; data: ReimbursementClaim; expenseDate: Date; receipts: ReceiptRecord[] },
) {
  const { employeeId, data, expenseDate, receipts } = input;
  const r = await tx.reimbursement.create({
    data: {
      employeeId,
      title: data.title,
      category: data.category,
      amount: data.amount,
      currency: data.currency,
      description: data.description,
      expenseDate,
      priority: data.priority,
      receipts: receipts.length > 0 ? { create: receipts } : undefined,
    },
  });
  await tx.reimbursementStatusHistory.create({
    data: {
      reimbursementId: r.id,
      status: "PENDING",
      note: "Submitted",
      updatedById: employeeId,
    },
  });
  return r;
}

export function reimbursementSubmittedNotification(employeeName: string, data: ReimbursementClaim) {
  return {
    type: "REIMBURSEMENT" as const,
    title: "New reimbursement claim",
    message: `${employeeName} submitted "${data.title}" for ${formatCurrency(data.amount, data.currency)}.`,
    link: "/admin/reimbursements",
  };
}
