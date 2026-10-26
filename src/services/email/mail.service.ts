import { randomUUID } from "node:crypto";
import { collection, mongoOptions } from "../../db/database.ts";
import type { ClinicRecord } from "../../repositories/clinic.repository.ts";
import { formatClinicDate } from "../../lib/dates.ts";

export type OutboxEmailDoc = {
  _id: string;
  clinicId: string;
  to: string;
  subject: string;
  template: "welcome_trial" | "trial_reminder" | "general" | "password_reset" | "plan_request";
  contentHtml: string;
  contentText: string;
  status: "sent" | "delivered" | "failed";
  sentAt: string;
  metadata?: Record<string, unknown>;
};

export interface SendClinicWelcomeEmailParams {
  clinic: ClinicRecord;
  ownerName: string;
  ownerEmail: string;
  phone: string;
  trialEndsAt: string;
}

const SUPPORT_EMAIL = "support@clinicturn.com";
const DEFAULT_EMAIL_FROM = `ClinicTurn <${SUPPORT_EMAIL}>`;

function escapeHtml(value: string) {
  return value
    .replace(/&/g, "&amp;")
    .replace(/</g, "&lt;")
    .replace(/>/g, "&gt;")
    .replace(/"/g, "&quot;")
    .replace(/'/g, "&#39;");
}

/** Remove line breaks so user-supplied text cannot add mail headers. */
function singleLine(value: string) {
  return value.replace(/[\r\n]+/g, " ").trim();
}

export function formatTrialExpiry(isoDateStr: string, dateFormat: "DD/MM/YYYY" | "MM/DD/YYYY"): string {
  try {
    const d = new Date(isoDateStr);
    const day = String(d.getDate()).padStart(2, "0");
    const month = d.toLocaleString("en-US", { month: "short" });
    const year = d.getFullYear();
    return dateFormat === "MM/DD/YYYY" ? `${month} ${day}, ${year}` : `${day} ${month} ${year}`;
  } catch {
    return isoDateStr.slice(0, 10);
  }
}

export async function sendClinicWelcomeEmail(params: SendClinicWelcomeEmailParams): Promise<{
  id: string;
  to: string;
  subject: string;
  delivered: boolean;
}> {
  const { clinic, ownerName, ownerEmail, trialEndsAt } = params;
  const expiryFormatted = formatTrialExpiry(trialEndsAt, clinic.dateFormat);
  const subject = `🏥 Welcome to ClinicTurn, Dr. ${singleLine(ownerName)}! Your 30-Day Free Trial is Active`;

  // The reception desk lives in the clinic app; the TV display lives in the landing app.
  const deskUrl = process.env.CLINIC_APP_URL || "http://localhost:3002";
  const tvUrl = `${process.env.APP_BASE_URL || "http://localhost:3000"}/tv/${encodeURIComponent(clinic.slug)}`;
  const sharedWa = (process.env.WHATSAPP_SHARED_PHONE || clinic.phone || "").replace(/\D/g, "");
  const waBookingUrl = sharedWa
    ? `https://wa.me/${sharedWa}?text=${encodeURIComponent(`BOOK ${clinic.slug}`)}`
    : "";

  const contentHtml = `
<!DOCTYPE html>
<html lang="en">
<head>
  <meta charset="UTF-8">
  <meta name="viewport" content="width=device-width, initial-scale=1.0">
  <title>${escapeHtml(subject)}</title>
  <style>
    body { font-family: -apple-system, BlinkMacSystemFont, 'Segoe UI', Roboto, Helvetica, Arial, sans-serif; background-color: #f8fafc; color: #0f172a; margin: 0; padding: 24px 12px; }
    .container { max-width: 600px; margin: 0 auto; background: #ffffff; border-radius: 24px; border: 1px solid #e2e8f0; overflow: hidden; box-shadow: 0 10px 25px -5px rgba(0,0,0,0.05); }
    .header { background: linear-gradient(135deg, #065f46 0%, #047857 50%, #0f766e 100%); padding: 36px 32px; text-align: center; color: #ffffff; }
    .logo-badge { display: inline-flex; align-items: center; justify-content: center; width: 52px; height: 52px; background: rgba(255,255,255,0.15); border: 2px solid rgba(255,255,255,0.3); border-radius: 16px; margin-bottom: 12px; font-size: 24px; font-weight: bold; }
    .header h1 { margin: 0; font-size: 24px; font-weight: 800; letter-spacing: -0.5px; }
    .header p { margin: 6px 0 0; font-size: 13px; color: #a7f3d0; font-weight: 500; }
    .content { padding: 32px 28px; }
    .trial-pill { display: inline-block; background: #ecfdf5; border: 1px solid #a7f3d0; color: #065f46; font-size: 11px; font-weight: 800; text-transform: uppercase; letter-spacing: 0.5px; padding: 6px 14px; border-radius: 9999px; margin-bottom: 20px; }
    .salutation { font-size: 18px; font-weight: 700; color: #0f172a; margin-bottom: 12px; }
    .lead-text { font-size: 14px; line-height: 1.6; color: #475569; margin-bottom: 24px; }
    .card { background: #f8fafc; border: 1px solid #e2e8f0; border-radius: 16px; padding: 20px; margin-bottom: 24px; }
    .card-title { font-size: 12px; font-weight: 800; text-transform: uppercase; color: #64748b; letter-spacing: 0.5px; margin-bottom: 12px; }
    .meta-row { display: flex; justify-content: space-between; padding: 8px 0; border-bottom: 1px dashed #e2e8f0; font-size: 13px; }
    .meta-row:last-child { border-bottom: none; }
    .meta-label { color: #64748b; font-weight: 500; }
    .meta-val { color: #0f172a; font-weight: 700; text-align: right; }
    .code-badge { background: #047857; color: #ffffff; padding: 2px 8px; border-radius: 6px; font-family: monospace; font-size: 12px; font-weight: bold; }
    .action-btn { display: block; text-align: center; background: #059669; color: #ffffff !important; font-size: 14px; font-weight: 700; text-decoration: none; padding: 14px 24px; border-radius: 14px; margin-bottom: 24px; box-shadow: 0 4px 12px rgba(5,150,105,0.25); }
    .steps-list { margin: 0; padding: 0; list-style: none; }
    .step-item { display: flex; align-items: flex-start; margin-bottom: 14px; font-size: 13px; color: #334155; line-height: 1.5; }
    .step-num { width: 24px; height: 24px; background: #e0f2fe; color: #0284c7; border-radius: 50%; display: flex; align-items: center; justify-content: center; font-weight: bold; font-size: 11px; margin-right: 12px; shrink-0; }
    .links-box { background: #f0fdf4; border: 1px solid #bbf7d0; border-radius: 14px; padding: 16px; margin-bottom: 24px; font-size: 12px; line-height: 1.6; color: #166534; }
    .links-box a { color: #047857; font-weight: 700; word-break: break-all; }
    .footer { background: #f1f5f9; padding: 24px 28px; text-align: center; font-size: 11px; color: #64748b; border-top: 1px solid #e2e8f0; }
    .footer a { color: #059669; text-decoration: none; font-weight: 600; }
  </style>
</head>
<body>
  <div class="container">
    <div class="header">
      <div class="logo-badge">✚</div>
      <h1>ClinicTurn</h1>
      <p>Next-Generation Smart Queue &amp; WhatsApp Patient Engagement</p>
    </div>

    <div class="content">
      <div style="text-align: center;">
        <span class="trial-pill">✨ 30-Day Full Access Free Trial Active</span>
      </div>

      <div class="salutation">Welcome aboard, Dr. ${escapeHtml(ownerName)}!</div>
      <p class="lead-text">
        Your medical practice <strong>${escapeHtml(clinic.name)}</strong> is now officially provisioned on ClinicTurn. 
        You have complete, unrestricted access to the Reception Desk, Live Smart TV Lobby, and WhatsApp automated queue tokens for the next 30 days.
      </p>

      <a href="${escapeHtml(deskUrl)}/login" class="action-btn">
        Log In to Clinic Reception Desk &rarr;
      </a>

      <div class="card">
        <div class="card-title">Practice Provisioning Summary</div>
        <div class="meta-row">
          <span class="meta-label">Clinic Practice Name:</span>
          <span class="meta-val">${escapeHtml(clinic.name)}</span>
        </div>
        <div class="meta-row">
          <span class="meta-label">Patient WhatsApp Code:</span>
          <span class="meta-val"><span class="code-badge">BOOK ${escapeHtml(clinic.slug)}</span></span>
        </div>
        <div class="meta-row">
          <span class="meta-label">Registered Admin Email:</span>
          <span class="meta-val">${escapeHtml(ownerEmail)}</span>
        </div>
        <div class="meta-row">
          <span class="meta-label">Operating Market:</span>
          <span class="meta-val">${clinic.country === "US" ? "🇺🇸 United States (USD $)" : "🇮🇳 India (INR ₹)"}</span>
        </div>
        <div class="meta-row">
          <span class="meta-label">Trial Expiration Date:</span>
          <span class="meta-val" style="color: #047857;">${expiryFormatted} (30 Days)</span>
        </div>
      </div>

      <div class="links-box">
        <div style="font-weight: 800; font-size: 13px; margin-bottom: 6px;">Your Dedicated Live Access Links:</div>
        <div>• <strong>Reception Desk:</strong> <a href="${escapeHtml(deskUrl)}/login">${escapeHtml(deskUrl)}/login</a></div>
        <div>• <strong>Smart TV Waiting Room:</strong> <a href="${escapeHtml(tvUrl)}">${escapeHtml(tvUrl)}</a></div>
        ${waBookingUrl ? `<div>• <strong>WhatsApp Booking Link:</strong> <a href="${escapeHtml(waBookingUrl)}">${escapeHtml(waBookingUrl)}</a></div>` : ""}
      </div>

      <div style="font-weight: 800; font-size: 13px; color: #0f172a; margin-bottom: 12px; text-transform: uppercase; letter-spacing: 0.5px;">
        3 Steps to Launch Today:
      </div>
      <div class="steps-list">
        <div class="step-item">
          <div class="step-num">1</div>
          <div><strong>Place Counter QR:</strong> Open Clinic Settings &gt; QR Code. Print and place on reception desk so patients can scan and join the queue.</div>
        </div>
        <div class="step-item">
          <div class="step-num">2</div>
          <div><strong>Turn on Waiting Room TV:</strong> Open your TV browser at <code>${escapeHtml(tvUrl)}</code> with volume on for real-time sound chime callouts.</div>
        </div>
        <div class="step-item">
          <div class="step-num">3</div>
          <div><strong>Issue Walk-in Tokens:</strong> Receptionists can register walk-in patients in 5 seconds with zero paperwork.</div>
        </div>
      </div>
    </div>

    <div class="footer">
      <p style="margin: 0 0 8px;">
        Need assistance setting up your dedicated WhatsApp business line or TV lobby display?<br>
        Reply directly to this email or contact medical engineering support at <a href="mailto:${SUPPORT_EMAIL}">${SUPPORT_EMAIL}</a>.
      </p>
      <p style="margin: 0; color: #94a3b8;">
        © ${new Date().getFullYear()} ClinicTurn Technologies Inc. All rights reserved.
      </p>
    </div>
  </div>
</body>
</html>
  `.trim();

  const contentText = `
Welcome to ClinicTurn, Dr. ${ownerName}!
Your 30-Day Free Trial is Active.

Practice Name: ${clinic.name}
WhatsApp Booking Code: BOOK ${clinic.slug}
Admin Email: ${ownerEmail}
Market: ${clinic.country === "US" ? "United States (USD $)" : "India (INR ₹)"}
Trial Valid Until: ${expiryFormatted} (30 Days)

Live Access URLs:
- Reception Desk: ${deskUrl}/login
- Smart TV Lobby: ${tvUrl}
${waBookingUrl ? `- WhatsApp Booking: ${waBookingUrl}` : ""}

Quick Launch Steps:
1. Log in to your desk and print the Reception Counter QR code.
2. Open ${tvUrl} on any waiting room TV or tablet.
3. Start issuing walk-in patient queue passes.

Need help? Contact ${SUPPORT_EMAIL} or reply directly to this email.
© ${new Date().getFullYear()} ClinicTurn Technologies.
  `.trim();

  const id = randomUUID();
  const sentAt = new Date().toISOString();

  // If RESEND_API_KEY is configured in production, dispatch via Resend HTTP API
  let delivered = false;
  if (process.env.RESEND_API_KEY) {
    try {
      const res = await fetch("https://api.resend.com/emails", {
        method: "POST",
        headers: {
          Authorization: `Bearer ${process.env.RESEND_API_KEY}`,
          "Content-Type": "application/json",
        },
        body: JSON.stringify({
          from: process.env.EMAIL_FROM || DEFAULT_EMAIL_FROM,
          to: [ownerEmail],
          subject,
          html: contentHtml,
          text: contentText,
        }),
        signal: AbortSignal.timeout(8_000),
      });
      if (res.ok) {
        delivered = true;
      }
    } catch (err) {
      console.error(`[EMAIL SERVICE] Resend dispatch error: ${err instanceof Error ? err.name : "error"}`);
    }
  }

  // Record in MongoDB Outbox for audit & retry resilience
  try {
    await collection<OutboxEmailDoc>("mail_outbox").insertOne(
      {
        _id: id,
        clinicId: clinic.id,
        to: ownerEmail,
        subject,
        template: "welcome_trial",
        contentHtml,
        contentText,
        status: delivered ? "delivered" : "sent",
        sentAt,
        metadata: {
          ownerName,
          clinicName: clinic.name,
          slug: clinic.slug,
          country: clinic.country,
          trialEndsAt,
        },
      },
      mongoOptions(),
    );
  } catch (err) {
    console.error(`[EMAIL SERVICE] Outbox record error: ${err instanceof Error ? err.name : "error"}`);
  }

  // No recipient, name, or message content is logged: only the outcome.
  console.log(`[EMAIL SERVICE] welcome email ${delivered ? "delivered via Resend" : "stored in outbox"} (${id})`);

  return { id, to: ownerEmail, subject, delivered };
}

async function dispatchMail(input: {
  clinicId: string | null;
  to: string;
  subject: string;
  template: OutboxEmailDoc["template"];
  html: string;
  text: string;
  storeHtml: boolean;
}): Promise<boolean> {
  let delivered = false;
  if (process.env.RESEND_API_KEY) {
    try {
      const res = await fetch("https://api.resend.com/emails", {
        method: "POST",
        headers: {
          Authorization: `Bearer ${process.env.RESEND_API_KEY}`,
          "Content-Type": "application/json",
        },
        body: JSON.stringify({
          from: process.env.EMAIL_FROM || DEFAULT_EMAIL_FROM,
          to: [input.to],
          subject: input.subject,
          html: input.html,
          text: input.text,
        }),
        signal: AbortSignal.timeout(8_000),
      });
      if (res.ok) delivered = true;
    } catch (err) {
      console.error(`[EMAIL SERVICE] Resend dispatch error: ${err instanceof Error ? err.name : "error"}`);
    }
  }

  try {
    await collection<OutboxEmailDoc>("mail_outbox").insertOne(
      {
        _id: randomUUID(),
        clinicId: input.clinicId ?? "",
        to: input.to,
        subject: input.subject,
        template: input.template,
        contentHtml: input.storeHtml ? input.html : "",
        contentText: input.storeHtml ? input.text : "sent",
        status: delivered ? "delivered" : "sent",
        sentAt: new Date().toISOString(),
      },
      mongoOptions(),
    );
  } catch (err) {
    console.error(`[EMAIL SERVICE] Outbox record error: ${err instanceof Error ? err.name : "error"}`);
  }

  console.log(`[EMAIL SERVICE] ${input.template} ${delivered ? "delivered via Resend" : "stored in outbox"}`);
  return delivered;
}

export async function sendPasswordResetEmail(input: { to: string; name: string; resetUrl: string }): Promise<boolean> {
  const name = singleLine(input.name);
  const subject = "Reset your ClinicTurn password";
  const html = `
<!DOCTYPE html>
<html lang="en"><body style="font-family: sans-serif; color: #0f172a;">
  <p>Hello ${escapeHtml(name)},</p>
  <p>Use this link to choose a new password. It expires in one hour.</p>
  <p><a href="${escapeHtml(input.resetUrl)}">Choose a new password</a></p>
  <p>If you did not ask for this, you can ignore the email. Your current password stays the same.</p>
</body></html>`.trim();
  const text = `Hello ${name},\nUse this link within one hour to choose a new password:\n${input.resetUrl}\nIf you did not ask for this, ignore the email.`;
  return dispatchMail({
    clinicId: null,
    to: input.to,
    subject,
    template: "password_reset",
    html,
    text,
    storeHtml: false,
  });
}

export async function sendPlanRequestEmail(input: {
  to: string;
  clinicName: string;
  clinicSlug: string;
  requestedPlan: string;
  requestedByName: string;
  adminUrl: string;
}): Promise<boolean> {
  const subject = `Plan change requested: ${singleLine(input.clinicName)} → ${singleLine(input.requestedPlan)}`;
  const html = `
<!DOCTYPE html>
<html lang="en"><body style="font-family: sans-serif; color: #0f172a;">
  <p>${escapeHtml(input.requestedByName)} asked to move ${escapeHtml(input.clinicName)} (${escapeHtml(input.clinicSlug)}) to the ${escapeHtml(input.requestedPlan)} plan.</p>
  <p>The owner can pay from clinic Settings. You can still apply the plan here if you are comping them.</p>
  <p><a href="${escapeHtml(input.adminUrl)}">Open admin console</a></p>
</body></html>`.trim();
  const text = `${input.requestedByName} asked to move ${input.clinicName} (${input.clinicSlug}) to ${input.requestedPlan}. Apply it in the admin console.`;
  return dispatchMail({
    clinicId: null,
    to: input.to,
    subject,
    template: "plan_request",
    html,
    text,
    storeHtml: true,
  });
}
