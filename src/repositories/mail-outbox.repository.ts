import { collection, mongoOptions } from "../db/database.ts";

export type OutboxEmailDoc = {
  _id: string;
  clinicId: string;
  to: string;
  subject: string;
  template: "welcome_trial" | "trial_reminder" | "general" | "password_reset" | "plan_request" | "verify_email" | "clinic_invite" | "doctor_login" | "plan_reminder" | "daily_summary" | "system_alert" | "whatsapp_setup" | "setup_reminder" | "booking_code" | "demo_booking";
  contentHtml: string;
  contentText: string;
  status: "sent" | "delivered" | "failed";
  sentAt: string;
  metadata?: Record<string, unknown>;
  /** A failed mail whose full content is stored and that had no attachment: safe to send again. */
  retryable?: boolean;
  /** Send tries after the first one. */
  retryAttempts?: number;
  /** When the next try is due; null once no more tries are left. */
  nextRetryAt?: string | null;
  /** Ask Resend to lift an earlier bounce block on retry, as the first send did. */
  liftSuppression?: boolean;
};

/** Tries after the first send. Waits 5, 10 and 20 minutes. */
export const MAIL_RETRY_LIMIT = 3;
const RETRY_BASE_MS = 5 * 60_000;

export function nextMailRetryAt(attemptsDone: number, now = new Date()): string | null {
  if (attemptsDone >= MAIL_RETRY_LIMIT) return null;
  return new Date(now.getTime() + RETRY_BASE_MS * 2 ** attemptsDone).toISOString();
}

export async function insertOutboxEmail(email: OutboxEmailDoc) {
  await collection<OutboxEmailDoc>("mail_outbox").insertOne(email, mongoOptions());
}

/**
 * Takes one due failed mail for a retry. The claim is atomic (pushes nextRetryAt into the
 * future first), so two API instances never send the same mail twice.
 */
export async function claimDueFailedEmail(now = new Date()) {
  const claimUntil = new Date(now.getTime() + 15 * 60_000).toISOString();
  return collection<OutboxEmailDoc>("mail_outbox").findOneAndUpdate(
    {
      status: "failed",
      retryable: true,
      retryAttempts: { $lt: MAIL_RETRY_LIMIT },
      nextRetryAt: { $ne: null, $lte: now.toISOString() },
    },
    { $set: { nextRetryAt: claimUntil }, $inc: { retryAttempts: 1 } },
    { ...mongoOptions(), sort: { nextRetryAt: 1 }, returnDocument: "after" },
  );
}

export async function finishEmailRetry(id: string, delivered: boolean, attemptsDone: number, now = new Date()) {
  await collection<OutboxEmailDoc>("mail_outbox").updateOne(
    { _id: id },
    delivered
      ? { $set: { status: "delivered", nextRetryAt: null, sentAt: now.toISOString() } }
      : { $set: { nextRetryAt: nextMailRetryAt(attemptsDone, now) } },
    mongoOptions(),
  );
}
