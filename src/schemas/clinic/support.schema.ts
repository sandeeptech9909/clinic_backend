import { z } from "zod/v4";

export const supportCategorySchema = z.enum(["billing", "whatsapp", "queue", "account", "other"]);
export const supportStatusSchema = z.enum(["open", "waiting", "resolved"]);

export const supportReplySchema = z.object({
  id: z.string(),
  authorRole: z.enum(["owner", "receptionist", "superadmin"]),
  authorName: z.string(),
  body: z.string(),
  createdAt: z.string(),
});

export const supportTicketSchema = z.object({
  id: z.string(),
  clinicId: z.string(),
  clinicName: z.string().optional(),
  subject: z.string(),
  body: z.string(),
  category: supportCategorySchema,
  status: supportStatusSchema,
  createdByName: z.string(),
  createdAt: z.string(),
  updatedAt: z.string(),
  replies: z.array(supportReplySchema),
});

export const supportTicketsResponseSchema = z.object({
  tickets: z.array(supportTicketSchema),
  openCount: z.number(),
});

export const supportTicketResponseSchema = z.object({
  ticket: supportTicketSchema,
});

export const createSupportBodySchema = z.object({
  subject: z.string().trim().min(4).max(140),
  body: z.string().trim().min(8).max(2000),
  category: supportCategorySchema,
});

export const supportReplyBodySchema = z.object({
  body: z.string().trim().min(2).max(2000),
});
