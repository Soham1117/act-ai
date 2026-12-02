import type { Prisma } from "@prisma/client";
import { z } from "zod";

export const broadcastSchema = z.object({
  type: z.enum(["PAYROLL", "COMPANY", "ANNOUNCEMENT", "POLICY", "OTHER"]),
  title: z.string().min(2).max(120),
  message: z.string().min(2),
  priority: z.enum(["LOW", "MEDIUM", "HIGH", "URGENT"]).default("MEDIUM"),
  link: z.string().url().optional().or(z.literal("")),
  /** Empty/undefined → broadcast to all active employees. */
  employeeIds: z.array(z.string()).optional(),
  departmentIds: z.array(z.string()).optional(),
});

export type Broadcast = z.infer<typeof broadcastSchema>;

/** Named employees, else active employees of the named departments, else every active employee. */
export async function resolveBroadcastRecipients(client: Prisma.TransactionClient, data: Broadcast) {
  if (data.employeeIds && data.employeeIds.length > 0) return data.employeeIds.map((id) => ({ id }));
  if (data.departmentIds && data.departmentIds.length > 0) {
    return client.employee.findMany({
      where: { employmentStatus: "ACTIVE", departmentId: { in: data.departmentIds } },
      select: { id: true },
    });
  }
  return client.employee.findMany({ where: { employmentStatus: "ACTIVE" }, select: { id: true } });
}

export function createBroadcast(
  client: Prisma.TransactionClient,
  data: Broadcast,
  senderId: string | null,
  recipients: { id: string }[],
) {
  return client.notification.create({
    data: {
      type: data.type,
      title: data.title,
      message: data.message,
      priority: data.priority,
      link: data.link || null,
      senderId,
      recipients: {
        createMany: {
          data: recipients.map((r) => ({ employeeId: r.id })),
          skipDuplicates: true,
        },
      },
    },
  });
}
