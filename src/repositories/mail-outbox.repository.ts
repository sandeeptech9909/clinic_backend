import { collection, mongoOptions } from "../db/database.ts";

export type OutboxEmailDoc = {
  _id: string;
  clinicId: string;
  to: string;
  subject: string;
  template: "welcome_trial" | "trial_reminder" | "general" | "password_reset" | "plan_request" | "verify_email" | "clinic_invite" | "doctor_login" | "plan_reminder" | "daily_summary" | "system_alert" | "whatsapp_setup" | "setup_reminder" | "booking_code";
  contentHtml: string;
  contentText: string;
  status: "sent" | "delivered" | "failed";
  sentAt: string;
  metadata?: Record<string, unknown>;
};

export async function insertOutboxEmail(email: OutboxEmailDoc) {
  await collection<OutboxEmailDoc>("mail_outbox").insertOne(email, mongoOptions());
}
