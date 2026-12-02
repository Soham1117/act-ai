"use server";

import { revalidatePath } from "next/cache";
import { z } from "zod";
import { db } from "@/lib/db";
import { requireUser, requireAdmin } from "@/lib/auth";
import { ok, fail, failFromUnknown, type ActionResult } from "@/lib/action-result";
import { broadcastSchema, createBroadcast, resolveBroadcastRecipients } from "@/server/notification-broadcast";

export async function broadcastNotification(
  input: z.infer<typeof broadcastSchema>,
): Promise<ActionResult<{ id: string; recipientCount: number }>> {
  const admin = await requireAdmin();
  try {
    const data = broadcastSchema.parse(input);

    const recipients = await resolveBroadcastRecipients(db, data);

    if (recipients.length === 0) {
      return fail(
        "No active employees matched your recipient filters. Pick different employees or departments and try again.", "errors.notifications.noActiveEmployeesMatchedYourRecipient_d0ffd",
      );
    }

    const created = await createBroadcast(db, data, admin.id, recipients);

    revalidatePath("/admin/notifications");
    revalidatePath("/dashboard/notifications");
    return ok({ id: created.id, recipientCount: recipients.length });
  } catch (err) {
    return failFromUnknown(err);
  }
}

export async function markNotificationRead(notificationId: string): Promise<ActionResult> {
  const user = await requireUser();
  if (!user.employeeId) {
    return fail(
      "Your account has no employee profile yet. Ask an admin to create one before you can manage notifications.", "errors.notifications.yourAccountHasNoEmployeeProfile_2f20c",
    );
  }
  try {
    await db.notificationRecipient.updateMany({
      where: { notificationId, employeeId: user.employeeId, read: false },
      data: { read: true, readAt: new Date() },
    });
    revalidatePath("/dashboard/notifications");
    revalidatePath("/dashboard", "layout");
    return ok();
  } catch (err) {
    return failFromUnknown(err);
  }
}

export async function markAllNotificationsRead(): Promise<ActionResult> {
  const user = await requireUser();
  if (!user.employeeId) {
    return fail(
      "Your account has no employee profile yet. Ask an admin to create one before you can manage notifications.", "errors.notifications.yourAccountHasNoEmployeeProfile_2f20c",
    );
  }
  try {
    await db.notificationRecipient.updateMany({
      where: { employeeId: user.employeeId, read: false },
      data: { read: true, readAt: new Date() },
    });
    revalidatePath("/dashboard/notifications");
    revalidatePath("/dashboard", "layout");
    return ok();
  } catch (err) {
    return failFromUnknown(err);
  }
}
