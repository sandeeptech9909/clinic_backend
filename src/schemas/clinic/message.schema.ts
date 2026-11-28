import { z } from "zod/v4";

export const deskReplyBodySchema = z.object({
  thread: z.string().min(8).max(64),
  text: z.string().trim().min(1).max(1000),
});

export const messagesResponseSchema = z.array(
  z.object({
    id: z.string(),
    direction: z.string(),
    template: z.string().nullable(),
    status: z.string(),
    attempts: z.number(),
    error: z.string().nullable(),
    body: z.string().nullable(),
    /** What the patient saw or sent, for the chat view. Clinical detail is left out. */
    text: z.string(),
    buttons: z.array(z.string()),
    /** Groups one patient's messages into a chat without exposing the phone number. */
    thread: z.string().nullable(),
    author: z.enum(["patient", "bot", "automatic", "desk"]),
    createdAt: z.string(),
    /** The AI add-on's label: what it is about, urgent or not, and a line for a long message. */
    triage: z.object({ category: z.string(), urgent: z.boolean(), summary: z.string().nullable(), by: z.enum(["ai", "bot"]) }).nullable().optional(),
    tokenNo: z.number().nullable(),
    patientName: z.string().nullable(),
    to: z.string().nullable().optional(),
  }),
);
