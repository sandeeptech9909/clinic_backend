import { z } from "zod/v4";

export const inboxTypeSchema = z.enum(["booking", "arrival", "whatsapp_failed", "support", "plan", "leave", "system"]);

export const inboxItemSchema = z.object({
  id: z.string(),
  type: inboxTypeSchema,
  title: z.string(),
  body: z.string(),
  href: z.string(),
  clinicId: z.string().nullable(),
  clinicName: z.string().optional(),
  // Set on a doctor's "Patient waiting" alert, so the desk can drop it once that visit leaves the line.
  appointmentId: z.string().nullable().optional(),
  readAt: z.string().nullable(),
  createdAt: z.string(),
});

export const inboxListResponseSchema = z.object({
  items: z.array(inboxItemSchema),
  unreadCount: z.number(),
});

export const inboxItemResponseSchema = z.object({
  item: inboxItemSchema,
});

export const inboxReadAllResponseSchema = z.object({
  ok: z.literal(true),
  unreadCount: z.number(),
});
