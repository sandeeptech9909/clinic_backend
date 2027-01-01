import { readFileSync } from "node:fs";
import { fileURLToPath } from "node:url";
import { randomUUID } from "node:crypto";
import { PLAN_LIMITS, planLimitsFor } from "../../domain.ts";
import { mailProviderConfigured, sendBySmtp, smtpConfigured, type OutgoingMail } from "./smtp-mail.ts";
import type { ClinicRecord } from "../../repositories/clinic.repository.ts";
import {
  claimDueFailedEmail,
  finishEmailRetry,
  insertOutboxEmail,
  nextMailRetryAt,
  type OutboxEmailDoc,
} from "../../repositories/mail-outbox.repository.ts";

export interface SendClinicWelcomeEmailParams {
  clinic: ClinicRecord;
  ownerName: string;
  ownerEmail: string;
  phone: string;
  trialEndsAt: string;
}

const SUPPORT_EMAIL = "info@clinicturn.com";
const DEFAULT_EMAIL_FROM = "ClinicTurn <noreply@support.clinicturn.com>";

/** The mail providers have verified support.clinicturn.com, not the apex clinicturn.com address. */
function mailFrom() {
  const raw = (process.env.EMAIL_FROM || DEFAULT_EMAIL_FROM).trim() || DEFAULT_EMAIL_FROM;
  const address = raw.match(/<([^>]+)>/)?.[1]?.trim() || raw;
  if (/@clinicturn\.com$/i.test(address) && !/@support\.clinicturn\.com$/i.test(address)) {
    const fixed = address.replace(/@clinicturn\.com$/i, "@support.clinicturn.com");
    return raw.includes("<") ? raw.replace(address, fixed) : `ClinicTurn <${fixed}>`;
  }
  return raw;
}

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

/** Trial / plan end label in the clinic's timezone — never the API host region. */
export function formatTrialExpiry(
  isoDateStr: string,
  _dateFormat: "DD/MM/YYYY" = "DD/MM/YYYY",
  timeZone = "Asia/Kolkata",
): string {
  try {
    const d = new Date(isoDateStr);
    if (Number.isNaN(d.getTime())) return isoDateStr.slice(0, 10);
    const parts = new Intl.DateTimeFormat("en-GB", {
      timeZone,
      day: "2-digit",
      month: "short",
      year: "numeric",
    }).formatToParts(d);
    const read = (type: Intl.DateTimeFormatPartTypes) => parts.find((part) => part.type === type)?.value ?? "";
    return `${read("day")} ${read("month")} ${read("year")}`.trim();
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
  const expiryFormatted = formatTrialExpiry(trialEndsAt, clinic.dateFormat, clinic.timezone || "Asia/Kolkata");
  const limits = planLimitsFor(clinic);
  const subject = `Welcome to ClinicTurn — the 2-month free ${limits.label} trial for ${singleLine(clinic.name)} is on`;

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
        <span class="trial-pill">✨ 2-month free ${limits.label} trial active</span>
      </div>

      <div class="salutation">Welcome, ${escapeHtml(ownerName)}.</div>
      <p class="lead-text">
        Your medical practice <strong>${escapeHtml(clinic.name)}</strong> is now officially provisioned on ClinicTurn. 
        You have everything in the ${limits.label} plan${limits.allowTvDisplay ? ", including the Smart TV waiting room" : ""}, with WhatsApp queue tokens, free for the first 60 days.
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
          <span class="meta-val">🇮🇳 India (INR ₹)</span>
        </div>
        <div class="meta-row">
          <span class="meta-label">Trial Expiration Date:</span>
          <span class="meta-val" style="color: #047857;">${expiryFormatted} (60 days)</span>
        </div>
      </div>

      <div class="links-box">
        <div style="font-weight: 800; font-size: 13px; margin-bottom: 6px;">Your Dedicated Live Access Links:</div>
        <div>• <strong>Reception Desk:</strong> <a href="${escapeHtml(deskUrl)}/login">${escapeHtml(deskUrl)}/login</a></div>
        ${limits.allowTvDisplay ? `<div>• <strong>Smart TV Waiting Room:</strong> <a href="${escapeHtml(tvUrl)}">${escapeHtml(tvUrl)}</a></div>` : ""}
        ${waBookingUrl ? `<div>• <strong>WhatsApp Booking Link:</strong> <a href="${escapeHtml(waBookingUrl)}">${escapeHtml(waBookingUrl)}</a></div>` : ""}
      </div>

      <div style="font-weight: 800; font-size: 13px; color: #0f172a; margin-bottom: 12px; text-transform: uppercase; letter-spacing: 0.5px;">
        ${limits.allowTvDisplay ? 3 : 2} Steps to Launch Today:
      </div>
      <div class="steps-list">
        <div class="step-item">
          <div class="step-num">1</div>
          <div><strong>Add doctors from the desk:</strong> The clinic starts empty. Add each doctor inside ClinicTurn. Their own login password is emailed to them.</div>
        </div>
        ${limits.allowTvDisplay ? `<div class="step-item">
          <div class="step-num">2</div>
          <div><strong>Turn on Waiting Room TV:</strong> Open your TV browser at <code>${escapeHtml(tvUrl)}</code> with volume on for real-time sound chime callouts.</div>
        </div>` : ""}
        <div class="step-item">
          <div class="step-num">${limits.allowTvDisplay ? 3 : 2}</div>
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
Welcome to ClinicTurn, ${ownerName}.
Your 2-month free ${limits.label} trial is active.

Practice Name: ${clinic.name}
WhatsApp Booking Code: BOOK ${clinic.slug}
Admin Email: ${ownerEmail}
Market: India (INR ₹)
Trial Valid Until: ${expiryFormatted} (60 days)

Live Access URLs:
- Reception Desk: ${deskUrl}/login
${limits.allowTvDisplay ? `- Smart TV Lobby: ${tvUrl}\n` : ""}${waBookingUrl ? `- WhatsApp Booking: ${waBookingUrl}` : ""}

Quick Launch Steps:
1. Log in with the clinic email, then add doctors from the desk. Each doctor gets a separate login by email.
${limits.allowTvDisplay ? `2. Open ${tvUrl} on any waiting room TV or tablet.\n3` : "2"}. Start issuing walk-in patient queue passes.

Need help? Contact ${SUPPORT_EMAIL} or reply directly to this email.
© ${new Date().getFullYear()} ClinicTurn Technologies.
  `.trim();

  const id = randomUUID();
  const sentAt = new Date().toISOString();

  let delivered = false;
  if (mailProviderConfigured()) {
    delivered = await sendMail({
      from: mailFrom(),
      to: [ownerEmail],
      subject,
      html: contentHtml,
      text: contentText,
    }, true);
  }

  // Record in MongoDB Outbox for audit & retry resilience
  try {
    await insertOutboxEmail(
      {
        _id: id,
        clinicId: clinic.id,
        to: ownerEmail,
        subject,
        template: "welcome_trial",
        contentHtml,
        contentText,
        status: delivered ? "delivered" : mailProviderConfigured() ? "failed" : "sent",
        sentAt,
        metadata: {
          ownerName,
          clinicName: clinic.name,
          slug: clinic.slug,
          country: clinic.country,
          trialEndsAt,
        },
      },
    );
  } catch (err) {
    console.error(`[EMAIL SERVICE] Outbox record error: ${err instanceof Error ? err.name : "error"}`);
  }

  // No recipient, name, or message content is logged: only the outcome.
  console.log(`[EMAIL SERVICE] welcome email ${delivered ? "delivered" : "stored in outbox"} (${id})`);

  return { id, to: ownerEmail, subject, delivered };
}

function resendHeaders() {
  return {
    Authorization: `Bearer ${process.env.RESEND_API_KEY}`,
    "Content-Type": "application/json",
  };
}

/** A previous bounce blocks every later mail to that inbox. A person asking for a code should get one more try. */
async function liftSuppression(address: string) {
  const target = address.trim().toLowerCase();
  if (!target) return;
  const list = await fetch("https://api.resend.com/suppressions", {
    headers: resendHeaders(),
    signal: AbortSignal.timeout(8_000),
  });
  if (!list.ok) return;
  const body = await list.json() as { data?: { id: string; email: string }[] };
  const match = (body.data ?? []).find((row) => row.email.trim().toLowerCase() === target);
  if (!match) return;
  await fetch(`https://api.resend.com/suppressions/${match.id}`, {
    method: "DELETE",
    headers: resendHeaders(),
    signal: AbortSignal.timeout(8_000),
  });
}

async function deliveryEvent(id: string): Promise<string> {
  await new Promise((resolve) => setTimeout(resolve, 900));
  const res = await fetch(`https://api.resend.com/emails/${id}`, {
    headers: resendHeaders(),
    signal: AbortSignal.timeout(8_000),
  });
  if (!res.ok) return "";
  const body = await res.json() as { last_event?: string | null };
  return body.last_event ?? "";
}

function inboxAccepted(event: string) {
  return event !== "bounced" && event !== "suppressed" && event !== "complained";
}

type MailAttachment = NonNullable<OutgoingMail["attachments"]>[number];

/** SMTP (Oracle) first. Resend sends it when SMTP is not set up or did not take the message. */
async function sendMail(mail: OutgoingMail, lift = false) {
  if (smtpConfigured() && (await sendBySmtp(mail))) return true;
  return postToResend(mail, lift);
}

async function postToResend(
  body: OutgoingMail,
  lift = false,
) {
  if (!process.env.RESEND_API_KEY) return false;
  try {
    if (lift && body.to[0]) await liftSuppression(body.to[0]);
    const res = await fetch("https://api.resend.com/emails", {
      method: "POST",
      headers: resendHeaders(),
      body: JSON.stringify(body),
      signal: AbortSignal.timeout(8_000),
    });
    if (!res.ok) {
      const detail = await res.text();
      let message = detail.slice(0, 180);
      try {
        const parsed = JSON.parse(detail) as { message?: string };
        if (parsed.message) message = parsed.message.slice(0, 180);
      } catch {
        // Keep the short raw body.
      }
      console.error(`[EMAIL SERVICE] Resend rejected the message (${res.status}): ${message}`);
      return false;
    }
    const created = await res.json() as { id?: string };
    if (!created.id) return true;
    const event = await deliveryEvent(created.id);
    if (!inboxAccepted(event)) {
      console.error(`[EMAIL SERVICE] Inbox did not accept the message (${event || "unknown"})`);
      return false;
    }
    return true;
  } catch (err) {
    console.error(`[EMAIL SERVICE] Resend dispatch error: ${err instanceof Error ? err.name : "error"}`);
  }
  return false;
}

async function dispatchMail(input: {
  clinicId: string | null;
  to: string;
  subject: string;
  template: OutboxEmailDoc["template"];
  html: string;
  text: string;
  storeHtml: boolean;
  /** Ask Resend to try again when an earlier bounce blocked this inbox. */
  liftSuppression?: boolean;
  /** Files sent with the mail (base64 content). */
  attachments?: MailAttachment[];
}): Promise<boolean> {
  let delivered = false;
  if (mailProviderConfigured()) {
    delivered = await sendMail({
      from: mailFrom(),
      to: [input.to],
      subject: input.subject,
      html: input.html,
      text: input.text,
      ...(input.attachments?.length ? { attachments: input.attachments } : {}),
    }, input.liftSuppression === true);
  }

  const failed = !delivered && mailProviderConfigured();
  // Only a mail stored in full and without files can be sent again exactly as it was.
  const retryable = failed && input.storeHtml && !input.attachments?.length;
  try {
    await insertOutboxEmail(
      {
        _id: randomUUID(),
        clinicId: input.clinicId ?? "",
        to: input.to,
        subject: input.subject,
        template: input.template,
        contentHtml: input.storeHtml ? input.html : "",
        contentText: input.storeHtml ? input.text : "sent",
        status: delivered ? "delivered" : failed ? "failed" : "sent",
        sentAt: new Date().toISOString(),
        ...(retryable
          ? { retryable: true, retryAttempts: 0, nextRetryAt: nextMailRetryAt(0), liftSuppression: input.liftSuppression === true }
          : {}),
      },
    );
  } catch (err) {
    console.error(`[EMAIL SERVICE] Outbox record error: ${err instanceof Error ? err.name : "error"}`);
  }

  console.log(`[EMAIL SERVICE] ${input.template} ${delivered ? "delivered" : "stored in outbox"}`);
  return delivered;
}

/**
 * Sends again the failed mails that are safe to resend (stored in full, no attachment):
 * up to 3 more tries, 5, 10 and 20 minutes apart. Called by the cron run.
 */
export async function retryFailedEmails(now = new Date(), limit = 20) {
  if (!mailProviderConfigured()) return { retried: 0, delivered: 0 };
  let retried = 0;
  let deliveredCount = 0;
  for (; retried < limit; retried += 1) {
    const mail = await claimDueFailedEmail(now);
    if (!mail) break;
    const delivered = await sendMail(
      { from: mailFrom(), to: [mail.to], subject: mail.subject, html: mail.contentHtml, text: mail.contentText },
      mail.liftSuppression === true,
    );
    if (delivered) deliveredCount += 1;
    await finishEmailRetry(mail._id, delivered, mail.retryAttempts ?? 1, now);
  }
  return { retried, delivered: deliveredCount };
}

export async function sendClinicVerifyEmail(input: {
  to: string;
  clinicName: string;
  /** Only when there is no code (an old request): then the email carries the link instead. */
  verifyUrl: string;
  /** The 6-digit code typed on the registration page. With a code the email has no link: one way to verify, not two. */
  code?: string;
}): Promise<boolean> {
  const clinicName = singleLine(input.clinicName);
  const code = input.code?.replace(/\D/g, "").slice(0, 6);
  const subject = code ? `${code} is your ClinicTurn code` : "Verify your ClinicTurn clinic";
  const action = code
    ? `<div style="margin:22px 0;padding:18px;border:1px solid #d5e7e4;border-radius:14px;background:#f3faf8;text-align:center;">
        <div style="font-size:12px;letter-spacing:1.5px;text-transform:uppercase;color:#4b6b67;">Your code</div>
        <div style="font-size:34px;font-weight:700;letter-spacing:10px;color:#0f766e;margin-top:6px;font-family:ui-monospace,Menlo,monospace;">${escapeHtml(code)}</div>
      </div>
      <p style="margin:0 0 6px;">Type this code on the registration page to confirm your email.</p>`
    : `<p><a href="${escapeHtml(input.verifyUrl)}" style="display:inline-block;background:#0f766e;color:#ffffff;text-decoration:none;padding:12px 18px;border-radius:10px;font-weight:600;">Verify and choose a password</a></p>`;
  const html = `
<!DOCTYPE html>
<html lang="en"><body style="margin:0;background:#f4f7f7;font-family:-apple-system,Segoe UI,Roboto,sans-serif;color:#0f172a;">
  <div style="max-width:480px;margin:0 auto;padding:28px 16px;">
    <div style="font-size:18px;font-weight:700;color:#0f766e;margin-bottom:14px;">ClinicTurn</div>
    <div style="background:#ffffff;border:1px solid #e3ecea;border-radius:16px;padding:24px;">
      <p style="margin:0 0 4px;font-size:16px;font-weight:600;">Confirm ${escapeHtml(clinicName)}</p>
      <p style="margin:0;color:#475569;font-size:14px;">You are setting up your clinic on ClinicTurn.</p>
      ${action}
      <p style="margin:14px 0 0;color:#64748b;font-size:13px;">It expires in 15 minutes. If you did not start a ClinicTurn clinic, ignore this email.</p>
    </div>
  </div>
</body></html>`.trim();
  const text = code
    ? `Your ClinicTurn code: ${code}\n\nType it on the registration page to confirm ${clinicName}. It expires in 15 minutes.`
    : `Confirm ${clinicName} and choose the clinic password.\n${input.verifyUrl}\nThis expires in 15 minutes.`;
  return dispatchMail({
    clinicId: null,
    to: input.to,
    subject,
    template: "verify_email",
    liftSuppression: true,
    html,
    text,
    storeHtml: false,
  });
}

/** The 6-digit code a patient types on the web booking page. The code itself is never stored. */
export async function sendBookingCodeEmail(input: { to: string; clinicId: string; clinicName: string; code: string }): Promise<boolean> {
  const clinicName = singleLine(input.clinicName);
  const code = input.code.replace(/\D/g, "").slice(0, 6);
  const subject = `${code} is your booking code for ${clinicName}`;
  const html = `
<!DOCTYPE html>
<html lang="en"><body style="font-family: sans-serif; color: #0f172a;">
  <p>Your code to book a visit at <strong>${escapeHtml(clinicName)}</strong>:</p>
  <p style="font-size:28px;font-weight:700;letter-spacing:6px;margin:8px 0 16px;">${escapeHtml(code)}</p>
  <p>Type it on the booking page. It works for 10 minutes. Do not share it with anyone.</p>
  <p style="color:#64748b;font-size:13px;">If you did not try to book a visit, you can ignore this email.</p>
</body></html>`.trim();
  const text = `Your code to book a visit at ${clinicName}: ${code}\n\nType it on the booking page. It works for 10 minutes. Do not share it with anyone.`;
  return dispatchMail({ clinicId: input.clinicId, to: input.to, subject, template: "booking_code", liftSuppression: true, html, text, storeHtml: false });
}

/** A clinic the platform team set up: the owner chooses their own password from this link. */
export async function sendClinicInviteEmail(input: {
  to: string;
  ownerName: string;
  clinicName: string;
  inviteUrl: string;
  planLabel: string;
}): Promise<boolean> {
  const clinicName = singleLine(input.clinicName);
  const ownerName = singleLine(input.ownerName);
  const subject = `Your ClinicTurn clinic ${clinicName} is ready`;
  const html = `
<!DOCTYPE html>
<html lang="en"><body style="font-family: sans-serif; color: #0f172a;">
  <p>Hello ${escapeHtml(ownerName)},</p>
  <p>ClinicTurn has set up <strong>${escapeHtml(clinicName)}</strong> for you on ${escapeHtml(input.planLabel)}.</p>
  <p>Choose your password to open the clinic desk:</p>
  <p><a href="${escapeHtml(input.inviteUrl)}" style="display:inline-block;background:#0f766e;color:#ffffff;text-decoration:none;padding:12px 18px;border-radius:8px;font-weight:600;">Choose a password</a></p>
  <p>This link works for 3 days. If it expires, ask ClinicTurn to send a new one.</p>
  <p style="color:#64748b;font-size:13px;">${escapeHtml(input.inviteUrl)}</p>
</body></html>`.trim();
  const text = `Hello ${ownerName},\nClinicTurn has set up ${clinicName} for you on ${input.planLabel}.\nChoose your password: ${input.inviteUrl}\nThis link works for 3 days.`;
  return dispatchMail({
    clinicId: null,
    to: input.to,
    subject,
    template: "clinic_invite",
    liftSuppression: true,
    html,
    text,
    storeHtml: false,
  });
}

export async function sendDoctorLoginEmail(input: {
  to: string;
  doctorName: string;
  clinicName: string;
  password: string;
  loginUrl: string;
}): Promise<boolean> {
  const doctorName = singleLine(input.doctorName);
  const clinicName = singleLine(input.clinicName);
  const subject = `Your ${clinicName} doctor login`;
  const html = `
<!DOCTYPE html>
<html lang="en"><body style="font-family: sans-serif; color: #0f172a;">
  <p>Hello ${escapeHtml(doctorName)},</p>
  <p>${escapeHtml(clinicName)} created a doctor login for you.</p>
  <p>Email: ${escapeHtml(input.to)}<br/>Password: ${escapeHtml(input.password)}</p>
  <p><a href="${escapeHtml(input.loginUrl)}">Sign in to the clinic desk</a></p>
  <p>Sign in, then change this password from your account.</p>
</body></html>`.trim();
  const text = `Hello ${doctorName},\n${clinicName} created your doctor login.\nEmail: ${input.to}\nPassword: ${input.password}\nSign in: ${input.loginUrl}\nChange this password after you sign in.`;
  return dispatchMail({
    liftSuppression: true,
    clinicId: null,
    to: input.to,
    subject,
    template: "doctor_login",
    html,
    text,
    storeHtml: false,
  });
}

/** The owner reset a doctor's or receptionist's login: the new temporary password. */
export async function sendLoginResetEmail(input: {
  to: string;
  name: string;
  clinicName: string;
  password: string;
  loginUrl: string;
  role?: "doctor" | "receptionist" | "collector";
}): Promise<boolean> {
  const name = singleLine(input.name);
  const clinicName = singleLine(input.clinicName);
  const subject = `Your ${clinicName} login was reset`;
  // Reception cannot self-serve a new password — they keep using what the owner issued.
  const afterSignIn =
    input.role === "receptionist" || input.role === "collector"
      ? "Use this password to sign in. If you need a new one later, ask the clinic owner."
      : "Sign in, then set your own password from My profile.";
  const html = `
<!DOCTYPE html>
<html lang="en"><body style="font-family: sans-serif; color: #0f172a;">
  <p>Hello ${escapeHtml(name)},</p>
  <p>The owner of ${escapeHtml(clinicName)} reset your ClinicTurn login. Your old password no longer works.</p>
  <p>Email: ${escapeHtml(input.to)}<br/>New password: ${escapeHtml(input.password)}</p>
  <p><a href="${escapeHtml(input.loginUrl)}">Sign in to the clinic desk</a></p>
  <p>${escapeHtml(afterSignIn)}</p>
</body></html>`.trim();
  const text = `Hello ${name},\nThe owner of ${clinicName} reset your ClinicTurn login.\nEmail: ${input.to}\nNew password: ${input.password}\nSign in: ${input.loginUrl}\n${afterSignIn}`;
  return dispatchMail({ liftSuppression: true, clinicId: null, to: input.to, subject, template: "password_reset", html, text, storeHtml: false });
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
    liftSuppression: true,
    clinicId: null,
    to: input.to,
    subject,
    template: "password_reset",
    html,
    text,
    storeHtml: false,
  });
}

export async function sendClinicOpenedEmail(input: {
  to: string;
  clinicName: string;
  slug: string;
  plan: "solo" | "starter" | "pro" | "enterprise";
  loginUrl: string;
}): Promise<boolean> {
  const label = PLAN_LIMITS[input.plan].label;
  const subject = `${singleLine(input.clinicName)} is on ${label}`;
  const text = `${input.clinicName} is on the ${label} plan. Booking code: BOOK ${input.slug}. Desk: ${input.loginUrl}`;
  const html = `<p><strong>${escapeHtml(input.clinicName)}</strong> is on the <strong>${label}</strong> plan.</p><p>Booking code: <strong>BOOK ${escapeHtml(input.slug)}</strong></p><p><a href="${escapeHtml(input.loginUrl)}">Open the clinic desk</a></p>`;
  return dispatchMail({
    liftSuppression: true,
    clinicId: null,
    to: input.to,
    subject,
    template: "general",
    html,
    text,
    storeHtml: true,
  });
}

/**
 * Ops-only alert after a self-serve clinic finishes signup (password + plan step).
 * Never shown to the clinic owner — do not mention this mail in owner-facing copy.
 */
export async function sendNewClinicSignupOpsEmail(input: {
  to: string;
  clinicName: string;
  clinicSlug: string;
  clinicId: string;
  ownerName: string;
  ownerEmail: string;
  phone: string;
  plan: "solo" | "starter" | "pro" | "enterprise";
  status: "trial_started" | "plan_requested" | "paid_online";
  /** The desk is still locked until ClinicTurn admin presses Approve (self-serve signup). */
  needsApproval?: boolean;
  adminUrl: string;
}): Promise<boolean> {
  const label = PLAN_LIMITS[input.plan].label;
  const needsApproval = input.needsApproval === true && input.status !== "paid_online";
  const statusLine =
    input.status === "trial_started"
      ? needsApproval
        ? `${label} trial chosen — the desk is LOCKED until you press Approve access in admin.`
        : `${label} trial started — desk is open.`
      : input.status === "paid_online"
        ? `${label} paid online — plan is active.`
        : needsApproval
          ? `${label} chosen — the desk is LOCKED until you Accept the plan (or Approve access) in admin. Online pay not used.`
          : `${label} chosen — waiting for your Accept in admin (online pay not used).`;
  const subject = `${needsApproval ? "Action needed — approve " : "New clinic signup: "}${singleLine(input.clinicName)} · ${label}`;
  const html = `
<!DOCTYPE html>
<html lang="en"><body style="font-family: sans-serif; color: #0f172a;">
  <p><strong>New clinic signup is complete.</strong></p>
  <p>${needsApproval ? `<strong>${escapeHtml(statusLine)}</strong>` : escapeHtml(statusLine)}</p>
  <p>
    Clinic: <strong>${escapeHtml(input.clinicName)}</strong> (<code>${escapeHtml(input.clinicSlug)}</code>)<br/>
    Owner: ${escapeHtml(input.ownerName)} · ${escapeHtml(input.ownerEmail)}<br/>
    Mobile: ${escapeHtml(input.phone || "not set")}<br/>
    Plan: <strong>${escapeHtml(label)}</strong>
  </p>
  <p><a href="${escapeHtml(input.adminUrl)}">${needsApproval ? "Open in admin and approve" : "Open in admin"}</a></p>
</body></html>`.trim();
  const text = `New clinic signup complete. ${statusLine} Clinic: ${input.clinicName} (${input.clinicSlug}). Owner: ${input.ownerName} <${input.ownerEmail}>. Mobile: ${input.phone || "not set"}. Plan: ${label}. Admin: ${input.adminUrl}`;
  return dispatchMail({
    liftSuppression: true,
    clinicId: input.clinicId,
    to: input.to,
    subject,
    template: "general",
    html,
    text,
    storeHtml: true,
  });
}

type DemoMail = {
  demo: { name: string; clinicName: string; phone: string; email: string; city: string | null; kind: "clinic" | "lab" | "dental_lab"; plan: string | null; note: string | null };
  /** "Saturday, 26 December, 1:00 pm to 2:00 pm" */
  label: string;
};
const DEMO_KIND = { clinic: "Clinic", lab: "Pathology lab", dental_lab: "Dental lab" } as const;

const demoMail = (input: { to: string; subject: string; lines: string[]; link?: { href: string; text: string } }) =>
  dispatchMail({
    liftSuppression: true,
    clinicId: null,
    to: input.to,
    subject: singleLine(input.subject),
    template: "demo_booking",
    html: `<!DOCTYPE html>
<html lang="en"><body style="font-family: sans-serif; color: #0f172a; line-height: 1.6;">
${input.lines.map((line) => `  <p>${escapeHtml(line).replaceAll("\n", "<br/>")}</p>`).join("\n")}
${input.link ? `  <p><a href="${escapeHtml(input.link.href)}">${escapeHtml(input.link.text)}</a></p>` : ""}
</body></html>`,
    text: [...input.lines, ...(input.link ? [`${input.link.text}: ${input.link.href}`] : [])].join("\n\n"),
    storeHtml: true,
  });

/** The code that confirms a demo booking's email. It repeats nothing the visitor typed: anyone can enter any address. */
export function sendDemoCodeEmail(input: { to: string; code: string }): Promise<boolean> {
  const text = "Type it on the demo page to book your time. It works for 10 minutes. If you did not ask for a demo, ignore this email.";
  return dispatchMail({
    clinicId: null,
    to: input.to,
    subject: `${input.code} is your ClinicTurn demo code`,
    template: "booking_code",
    liftSuppression: true,
    html: `<!DOCTYPE html>
<html lang="en"><body style="font-family: sans-serif; color: #0f172a;">
  <p>Your ClinicTurn demo code:</p>
  <p style="font-size:28px;font-weight:700;letter-spacing:6px;margin:8px 0 16px;">${escapeHtml(input.code)}</p>
  <p>${text}</p>
</body></html>`,
    text: `Your ClinicTurn demo code: ${input.code}\n\n${text}`,
    storeHtml: false,
  });
}

/** Tells ClinicTurn that a clinic booked a demo on the website. */
export function sendDemoOpsEmail({ to, demo, label, adminUrl }: DemoMail & { to: string; adminUrl: string }) {
  return demoMail({
    to,
    subject: `Demo booked: ${demo.clinicName} · ${label}`,
    lines: [
      `New demo: ${label} (India time)`,
      [
        `${DEMO_KIND[demo.kind]}: ${demo.clinicName}`,
        `Name: ${demo.name}`,
        `Mobile: ${demo.phone}`,
        `Email: ${demo.email}`,
        `City: ${demo.city ?? "not given"}`,
        ...(demo.plan ? [`Interested in: ${demo.plan} plan`] : []),
        ...(demo.note ? [`Note: ${demo.note}`] : []),
      ].join("\n"),
    ],
    link: { href: adminUrl, text: "Open demo bookings in admin" },
  });
}

/** Confirms the time to the person who booked. */
export function sendDemoBookedEmail({ demo, label }: DemoMail) {
  return demoMail({
    to: demo.email,
    subject: `Your ClinicTurn demo: ${label}`,
    lines: [
      `Hello ${demo.name},`,
      `Your ClinicTurn demo for ${demo.clinicName} is booked for ${label} (India time).`,
      `We will contact you on ${demo.phone} at that time. After the demo we set up your account for you.`,
      `To change or cancel the time, write to ${SUPPORT_EMAIL}.`,
    ],
  });
}

export function sendDemoCancelledEmail({ demo, label }: DemoMail) {
  return demoMail({
    to: demo.email,
    subject: `Your ClinicTurn demo on ${label} is cancelled`,
    lines: [`Hello ${demo.name},`, `Your ClinicTurn demo on ${label} is cancelled. You can pick another time on our website.`],
    link: { href: `${(process.env.APP_BASE_URL || "https://www.clinicturn.com").replace(/\/$/, "")}/demo`, text: "Choose another time" },
  });
}

export async function sendPlanRequestEmail(input: {
  to: string;
  clinicName: string;
  clinicSlug: string;
  currentPlan: string;
  requestedPlan: string;
  requestedByName: string;
  requestedByEmail: string;
  phone: string;
  adminUrl: string;
}): Promise<boolean> {
  const subject = `Upgrade request: ${singleLine(input.requestedByName)} wants ${singleLine(input.requestedPlan)}`;
  const html = `
<!DOCTYPE html>
<html lang="en"><body style="font-family: sans-serif; color: #0f172a;">
  <p><strong>${escapeHtml(input.requestedByName)}</strong> (${escapeHtml(input.requestedByEmail)}) asked to move <strong>${escapeHtml(input.clinicName)}</strong> from ${escapeHtml(input.currentPlan)} to <strong>${escapeHtml(input.requestedPlan)}</strong>.</p>
  <p>Clinic code: ${escapeHtml(input.clinicSlug)}<br/>Mobile: ${escapeHtml(input.phone || "not set")}</p>
  <p>Open the clinic in admin and press Accept. The plan stays unchanged until you accept.</p>
  <p><a href="${escapeHtml(input.adminUrl)}">Review this request</a></p>
</body></html>`.trim();
  const text = `${input.requestedByName} (${input.requestedByEmail}) asked to move ${input.clinicName} (${input.clinicSlug}) from ${input.currentPlan} to ${input.requestedPlan}. Mobile: ${input.phone || "not set"}. Accept it in admin: ${input.adminUrl}`;
  return dispatchMail({
    liftSuppression: true,
    clinicId: null,
    to: input.to,
    subject,
    template: "plan_request",
    html,
    text,
    storeHtml: true,
  });
}

export async function sendPlanDecisionEmail(input: {
  to: string;
  name: string;
  clinicName: string;
  plan: string;
  accepted: boolean;
}): Promise<boolean> {
  const subject = input.accepted
    ? `ClinicTurn accepted the ${singleLine(input.plan)} plan for ${singleLine(input.clinicName)}`
    : `ClinicTurn did not change the plan for ${singleLine(input.clinicName)}`;
  const html = input.accepted
    ? `<p>Hello ${escapeHtml(input.name)},</p><p>${escapeHtml(input.clinicName)} is now on the <strong>${escapeHtml(input.plan)}</strong> plan. Sign in to the clinic desk to use it.</p>`
    : `<p>Hello ${escapeHtml(input.name)},</p><p>The request to change ${escapeHtml(input.clinicName)} was not accepted. The current plan stays as it is. You can send another request from Settings.</p>`;
  const text = input.accepted
    ? `Hello ${input.name}, ${input.clinicName} is now on the ${input.plan} plan.`
    : `Hello ${input.name}, the plan change for ${input.clinicName} was not accepted.`;
  return dispatchMail({
    liftSuppression: true,
    clinicId: null,
    to: input.to,
    subject,
    template: "general",
    html,
    text,
    storeHtml: true,
  });
}

export async function sendTrialEndingEmail(input: {
  to: string;
  audience: "owner" | "admin";
  clinicName: string;
  ownerName: string;
  ownerEmail: string;
  phone: string;
  days: 1 | 2;
  endsOn: string;
  adminUrl: string;
}): Promise<boolean> {
  const when = input.days === 1 ? "tomorrow" : "in 2 days";
  const subject = input.audience === "admin"
    ? `${singleLine(input.clinicName)} trial ends ${when}`
    : `Your ClinicTurn trial ends ${when}`;
  const html = input.audience === "admin"
    ? `<p><strong>${escapeHtml(input.clinicName)}</strong> trial ends ${when} (${escapeHtml(input.endsOn)}).</p><p>Owner: ${escapeHtml(input.ownerName)} (${escapeHtml(input.ownerEmail)})<br/>Mobile: ${escapeHtml(input.phone || "not set")}</p><p>Renew, upgrade, and downgrade stay with you. Accept the request in admin after they ask.</p><p><a href="${escapeHtml(input.adminUrl)}">Open this clinic</a></p>`
    : `<p>Hello ${escapeHtml(input.ownerName)},</p><p>The free trial for <strong>${escapeHtml(input.clinicName)}</strong> ends ${when} (${escapeHtml(input.endsOn)}).</p><p>Open Settings in the clinic desk and ask to renew, upgrade, or downgrade. ClinicTurn will email you when it is accepted.</p>`;
  const text = input.audience === "admin"
    ? `${input.clinicName} trial ends ${when} (${input.endsOn}). Owner ${input.ownerName} <${input.ownerEmail}>, mobile ${input.phone || "not set"}. ${input.adminUrl}`
    : `Hello ${input.ownerName}, the free trial for ${input.clinicName} ends ${when} (${input.endsOn}). Ask from Settings to renew, upgrade, or downgrade.`;
  return dispatchMail({
    clinicId: null,
    to: input.to,
    subject,
    template: "trial_reminder",
    html,
    text,
    storeHtml: true,
  });
}

export async function sendPlanEndingEmail(input: {
  to: string;
  name: string;
  clinicName: string;
  planLabel: string;
  days: number;
  endsOn: string;
  payUrl: string | null;
  /** A dental lab renews for a month or a year: both links, with their prices. */
  yearly?: { payUrl: string; monthlyPrice: number; annualPrice: number } | null;
}): Promise<boolean> {
  const when =
    input.days < 0 ? "has ended" : input.days === 0 ? "ends today" : input.days === 1 ? "ends tomorrow" : `ends in ${input.days} days`;
  const rupees = (value: number) => `₹${value.toLocaleString("en-IN")}`;
  const payLine = input.payUrl && input.yearly
    ? `<p><a href="${escapeHtml(input.yearly.payUrl)}">Renew for a year (${rupees(input.yearly.annualPrice)})</a> or <a href="${escapeHtml(input.payUrl)}">for a month (${rupees(input.yearly.monthlyPrice)})</a>. The new period starts when the current one ends, so paying early loses nothing.</p>`
    : input.payUrl
      ? `<p><a href="${escapeHtml(input.payUrl)}">Renew online for one month</a>. Your clinic stays open as soon as the payment goes through.</p>`
      : "<p>Open Settings in the clinic desk and ask to renew. ClinicTurn will email you when it is accepted.</p>";
  return dispatchMail({
    clinicId: null,
    to: input.to,
    subject: `Your ClinicTurn ${singleLine(input.planLabel)} plan ${when}`,
    template: "plan_reminder",
    html: `<p>Hello ${escapeHtml(input.name)},</p><p>The ${escapeHtml(input.planLabel)} plan for <strong>${escapeHtml(input.clinicName)}</strong> ${when} (${escapeHtml(input.endsOn)}).</p>${payLine}`,
    text: `Hello ${input.name}, the ${input.planLabel} plan for ${input.clinicName} ${when} (${input.endsOn}). ${input.payUrl && input.yearly ? `Renew for a year: ${input.yearly.payUrl} or a month: ${input.payUrl}` : input.payUrl ? `Renew online: ${input.payUrl}` : "Ask to renew from Settings."}`,
    // The stored copy would keep a working payment link.
    storeHtml: false,
  });
}

export async function sendDailySummaryEmail(input: {
  to: string;
  name: string;
  clinicName: string;
  dateLabel: string;
  currencySymbol: string;
  totals: {
    total: number;
    done: number;
    noShow: number;
    cancelled: number;
    walkIns: number;
    whatsapp: number;
    collected: number;
    collectedByMode: Record<string, number>;
    bookedNextDay: number;
    avgWaitMinutes?: number | null;
    peakHour?: number | null;
    peakArrivals?: number | null;
    doctors?: Array<{ name: string; seen: number; collected: number }>;
  };
}): Promise<boolean> {
  const { totals, currencySymbol: sym } = input;
  const modes = Object.entries(totals.collectedByMode)
    .map(([mode, amount]) => `${mode.toUpperCase()} ${sym}${amount.toLocaleString("en-IN")}`)
    .join(", ");
  const peakLabel =
    totals.peakHour != null
      ? `${((totals.peakHour + 11) % 12) + 1}${totals.peakHour >= 12 ? " pm" : " am"} (${totals.peakArrivals ?? 0} arrivals)`
      : null;
  const doctorLines = (totals.doctors ?? [])
    .filter((row) => row.seen > 0 || row.collected > 0)
    .map((row) => `${row.name}: ${row.seen} seen, ${sym}${row.collected.toLocaleString("en-IN")}`);
  const lines = [
    `Patients: ${totals.total} (${totals.walkIns} walk-in, ${totals.whatsapp} WhatsApp)`,
    `Seen: ${totals.done}`,
    `No-shows: ${totals.noShow}`,
    `Cancelled: ${totals.cancelled}`,
    `Fees marked paid: ${sym}${totals.collected.toLocaleString("en-IN")}${modes ? ` (${modes})` : ""}`,
    ...(totals.avgWaitMinutes != null && totals.avgWaitMinutes > 0
      ? [`Average wait: ${totals.avgWaitMinutes} min`]
      : []),
    ...(peakLabel ? [`Busiest hour: ${peakLabel}`] : []),
    `Booked for tomorrow: ${totals.bookedNextDay}`,
    ...doctorLines.map((line) => `Doctor — ${line}`),
  ];
  return dispatchMail({
    clinicId: null,
    to: input.to,
    subject: `${singleLine(input.clinicName)} today: ${totals.done} seen, ${sym}${totals.collected.toLocaleString("en-IN")} collected`,
    template: "daily_summary",
    html: `<p>Hello ${escapeHtml(input.name)},</p><p>Here is <strong>${escapeHtml(input.clinicName)}</strong> for ${escapeHtml(input.dateLabel)}.</p><ul>${lines.map((line) => `<li>${escapeHtml(line)}</li>`).join("")}</ul><p>You can turn this mail off in Settings → Messages.</p>`,
    text: `${input.clinicName}, ${input.dateLabel}\n${lines.join("\n")}\nYou can turn this mail off in Settings → Messages.`,
    storeHtml: false,
  });
}

/** Enterprise: last week's numbers for the owner, every Monday morning. */
export async function sendWeeklyReportEmail(input: {
  to: string;
  name: string;
  clinicName: string;
  rangeLabel: string;
  currencySymbol: string;
  totals: {
    total: number;
    done: number;
    noShow: number;
    cancelled: number;
    whatsapp: number;
    walkIns: number;
    collected: number;
    newPatients: number;
    busiestDay: { label: string; visits: number } | null;
    doctors: Array<{ name: string; seen: number }>;
  };
}): Promise<boolean> {
  const { totals } = input;
  const sym = input.currencySymbol;
  // Only visits that are over count: came (done) or did not (no-show).
  const showRate = totals.done + totals.noShow > 0 ? Math.round((totals.done / (totals.done + totals.noShow)) * 100) : 100;
  const lines = [
    `Visits: ${totals.total} (${totals.whatsapp} booked on WhatsApp, ${totals.walkIns} walk-in)`,
    `Seen: ${totals.done} · No-shows: ${totals.noShow} · Cancelled: ${totals.cancelled}`,
    `Turn-up rate: ${showRate}%`,
    `New patients: ${totals.newPatients}`,
    `Fees marked paid: ${sym}${totals.collected.toLocaleString("en-IN")}`,
    ...(totals.busiestDay ? [`Busiest day: ${totals.busiestDay.label} (${totals.busiestDay.visits} visits)`] : []),
  ];
  const doctorLines = totals.doctors.map((doctor) => `${doctor.name}: ${doctor.seen} seen`);
  const html = `<p>Hello ${escapeHtml(input.name)},</p><p>Here is how <strong>${escapeHtml(input.clinicName)}</strong> did last week (${escapeHtml(input.rangeLabel)}).</p><ul>${lines.map((line) => `<li>${escapeHtml(line)}</li>`).join("")}</ul>${doctorLines.length ? `<p><strong>By doctor</strong></p><ul>${doctorLines.map((line) => `<li>${escapeHtml(line)}</li>`).join("")}</ul>` : ""}<p>You can turn this report off in Settings → Automation.</p>`;
  return dispatchMail({
    clinicId: null,
    to: input.to,
    subject: `${singleLine(input.clinicName)} last week: ${totals.done} seen, ${showRate}% turned up`,
    template: "daily_summary",
    html,
    text: `${input.clinicName}, ${input.rangeLabel}\n${lines.join("\n")}${doctorLines.length ? `\n\nBy doctor\n${doctorLines.join("\n")}` : ""}\nTurn this report off in Settings → Automation.`,
    storeHtml: false,
  });
}

export async function sendSystemAlertEmail(input: { to: string; subject: string; detail: string }): Promise<boolean> {
  const htmlBody = escapeHtml(input.detail).replace(/\n/g, "<br/>");
  return dispatchMail({
    clinicId: null,
    to: input.to,
    subject: `[ClinicTurn alert] ${singleLine(input.subject)}`,
    template: "system_alert",
    html: `<div style="font-family:ui-sans-serif,system-ui,sans-serif;line-height:1.5;font-size:14px">${htmlBody}</div>`,
    text: input.detail,
    storeHtml: true,
  });
}

/** Tells the owner WhatsApp credits are low or used up, with where to add more. */
/** Own WhatsApp number: the Meta balance (our estimate) is low, or Meta stopped sending for payment. */
export async function sendMetaFundsAlertEmail(input: {
  to: string;
  clinicId: string;
  clinicName: string;
  level: "first" | "last" | "blocked";
  leftInr: number;
  settingsUrl: string;
}): Promise<boolean> {
  const name = singleLine(input.clinicName);
  const subject =
    input.level === "blocked"
      ? `${name}: WhatsApp messages stopped, Meta payment needed`
      : input.level === "last"
        ? `${name}: WhatsApp balance almost empty`
        : `${name}: WhatsApp balance running low`;
  const line =
    input.level === "blocked"
      ? "Meta stopped sending your clinic's WhatsApp messages because of a payment problem. Add money or fix the payment method (and tax details) in Meta Business Settings → WhatsApp → Payments. Reminders and turn alerts are not reaching patients until then."
      : `About ₹${Math.max(0, Math.round(input.leftInr))} is left in your Meta WhatsApp balance (our estimate from messages sent). Add money in Meta Business Settings → WhatsApp → Payments so patients keep getting messages, then note the amount in ClinicTurn Settings.`;
  const text = `${line}\nSettings: ${input.settingsUrl}`;
  const html = `<p>${escapeHtml(line)}</p><p><a href="${escapeHtml(input.settingsUrl)}">Open Settings</a></p>`;
  return dispatchMail({ clinicId: input.clinicId, to: input.to, subject, template: "general", html, text, storeHtml: true });
}

/** The own-WhatsApp setup guide, read once and sent as a PDF attachment. */
let setupGuidePdf: string | null = null;
function whatsAppSetupGuide(): MailAttachment | null {
  try {
    setupGuidePdf ??= readFileSync(fileURLToPath(new URL("../../assets/whatsapp-setup-guide.pdf", import.meta.url))).toString("base64");
    return { filename: "ClinicTurn-WhatsApp-setup-guide.pdf", content: setupGuidePdf };
  } catch {
    console.error("[EMAIL SERVICE] WhatsApp setup guide PDF is missing");
    return null;
  }
}

/**
 * Once a month to owners who can use their own WhatsApp number but have not connected it: how to
 * do it themselves (guide attached), or ask Sandeep to set it up with them.
 */
export async function sendWhatsAppSetupGuideEmail(input: {
  to: string;
  clinicId: string;
  ownerName: string;
  clinicName: string;
  settingsUrl: string;
  /** The number is saved but Meta has not approved every template yet. */
  started: boolean;
}): Promise<boolean> {
  const name = singleLine(input.ownerName.split(" ")[0] || input.ownerName);
  const clinic = singleLine(input.clinicName);
  const subject = input.started
    ? `${clinic}: finish connecting your own WhatsApp number`
    : `${clinic}: send WhatsApp messages from your clinic's own number`;
  const guide = whatsAppSetupGuide();
  const opening = input.started
    ? `Your clinic's own WhatsApp number is saved in ClinicTurn, but Meta has not approved all your message templates yet, so messages still go from the ClinicTurn number. Open Messages → Message templates and send any that are not approved.`
    : `Your ClinicTurn plan lets ${clinic} send every booking, reminder and prescription from your clinic's own WhatsApp number, with your clinic's name on every chat. Patients just say "Hi"; no booking code to type.`;
  const steps = [
    "Create a Meta Business account and add your clinic's number in WhatsApp Manager.",
    "Add a payment card in Meta and share the account with ClinicTurn (full control).",
    "In ClinicTurn, open Settings → WhatsApp, paste the two IDs, check the connection and save.",
    "Send the message templates for approval. You go live by yourself once all are approved.",
  ];
  const help = "Prefer help? Sandeep Prajapati will set it up with you on a call: call or WhatsApp +91 99092 28051.";
  const text = [
    `Hello ${name},`,
    "",
    opening,
    "",
    "You can do it yourself in about an hour, using the step-by-step guide attached to this email (8 pages, simple English):",
    ...steps.map((step, index) => `${index + 1}. ${step}`),
    "",
    `The guide is also in ClinicTurn: Settings → WhatsApp → Setup guide. ${input.settingsUrl}`,
    "",
    help,
    "",
    "You get this email once a month until your own number is connected.",
    "ClinicTurn",
  ].join("\n");
  const html = `
<p>Hello ${escapeHtml(name)},</p>
<p>${escapeHtml(opening)}</p>
<p>You can do it yourself in about an hour, using the step-by-step guide attached to this email (8 pages, simple English):</p>
<ol>${steps.map((step) => `<li>${escapeHtml(step)}</li>`).join("")}</ol>
<p>The guide is also in ClinicTurn: <a href="${escapeHtml(input.settingsUrl)}">Settings → WhatsApp → Setup guide</a>.</p>
<p><b>Prefer help?</b> Sandeep Prajapati will set it up with you on a call: call or WhatsApp <b>+91 99092 28051</b>.</p>
<p style="color:#56706a;font-size:12px">You get this email once a month until your own number is connected.</p>
<p>ClinicTurn</p>`;
  return dispatchMail({
    clinicId: input.clinicId,
    to: input.to,
    subject,
    template: "whatsapp_setup",
    html,
    text,
    storeHtml: true,
    ...(guide ? { attachments: [guide] } : {}),
  });
}

/**
 * A clinic owner verified their email but stopped before the clinic could take bookings: what is
 * left (plan, address, hours, first doctor) and a link back in. Sent 1 hour and 24 hours after signup.
 */
export async function sendSetupReminderEmail(input: {
  to: string;
  clinicId: string;
  ownerName: string;
  clinicName: string;
  kind: "clinic" | "lab";
  gaps: Array<"plan" | "address" | "hours" | "doctor">;
  loginUrl: string;
  /** "first" at 1 hour, "second" at 24 hours. */
  round: "first" | "second";
}): Promise<boolean> {
  const name = singleLine(input.ownerName.split(" ")[0] || input.ownerName);
  const clinic = singleLine(input.clinicName);
  const place = input.kind === "lab" ? "lab" : "clinic";
  const words: Record<(typeof input.gaps)[number], string> = {
    plan: "Choose a plan. Solo, Starter and Pro are free for 2 months, no card needed.",
    address: `Add your ${place}'s address.`,
    hours: `Set your ${place}'s opening hours.`,
    doctor: input.kind === "lab" ? "Set your lab hours so patients can book tests." : "Add your first doctor, with their days and fee.",
  };
  const steps = input.gaps.map((gap) => words[gap]);
  const subject =
    input.round === "first"
      ? `${clinic}: 2 minutes left to finish your ClinicTurn setup`
      : `${clinic}: your ${place} is almost ready for bookings`;
  const lead =
    input.round === "first"
      ? `Thank you for signing up ${clinic} on ClinicTurn. Your setup is not finished yet, so patients cannot book.`
      : `Your ${place} is still not taking bookings on ClinicTurn. It takes about 2 minutes to finish.`;
  const help = "Prefer help? Sandeep Prajapati will set it up with you on a call: call or WhatsApp +91 99092 28051.";
  const text = [
    `Hello ${name},`,
    "",
    lead,
    "",
    "What is left:",
    ...steps.map((step, index) => `${index + 1}. ${step}`),
    "",
    `Sign in to continue where you left off: ${input.loginUrl}`,
    "",
    help,
    "ClinicTurn",
  ].join("\n");
  const html = `
<p>Hello ${escapeHtml(name)},</p>
<p>${escapeHtml(lead)}</p>
<p><b>What is left:</b></p>
<ol>${steps.map((step) => `<li>${escapeHtml(step)}</li>`).join("")}</ol>
<p><a href="${escapeHtml(input.loginUrl)}" style="display:inline-block;background:#0f6e66;color:#ffffff;text-decoration:none;font-weight:600;padding:10px 16px;border-radius:8px">Finish setup</a></p>
<p><b>Prefer help?</b> Sandeep Prajapati will set it up with you on a call: call or WhatsApp <b>+91 99092 28051</b>.</p>
<p>ClinicTurn</p>`;
  return dispatchMail({ clinicId: input.clinicId, to: input.to, subject, template: "setup_reminder", html, text, storeHtml: true });
}

export async function sendCreditAlertEmail(input: {
  to: string;
  clinicId: string;
  clinicName: string;
  empty: boolean;
  left: number;
  settingsUrl: string;
}): Promise<boolean> {
  const subject = input.empty
    ? `${singleLine(input.clinicName)}: WhatsApp credits used up`
    : `${singleLine(input.clinicName)}: WhatsApp credits running low`;
  const line = input.empty
    ? "Your clinic has used all its WhatsApp credits for this month. Reminders, turn alerts and other automatic messages are paused until you add credits or the month resets."
    : `Your clinic has ${input.left} WhatsApp credits left this month.`;
  const text = `${line}\nAdd credits in Settings: ${input.settingsUrl}`;
  const html = `<p>${escapeHtml(line)}</p><p><a href="${escapeHtml(input.settingsUrl)}">Add credits in Settings</a></p>`;
  return dispatchMail({
    clinicId: input.clinicId,
    to: input.to,
    subject,
    template: "general",
    html,
    text,
    storeHtml: true,
  });
}

/**
 * A dental lab's note to a clinic (a case moved, an invoice is ready) or a clinic's note to its lab
 * (a new order, a payment). Sent when the lab has no live WhatsApp number of its own.
 */
/** Oracle takes mails up to 2 MB, and a file grows by about 37% inside a mail. */
const MAX_MAIL_FILE_BYTES = 1_400_000;

export async function sendDentalLabEmail(input: {
  to: string;
  /** The lab or clinic the mail is about, for the outbox log. */
  clinicId: string | null;
  subject: string;
  greeting: string;
  lines: string[];
  link?: { label: string; url: string } | null;
  signOff: string;
  attachment?: { filename: string; content: Buffer } | null;
}): Promise<boolean> {
  const subject = singleLine(input.subject).slice(0, 160);
  const lines = input.lines.map((line) => singleLine(line)).filter(Boolean);
  const button = input.link
    ? `<p><a href="${escapeHtml(input.link.url)}" style="display:inline-block;background:#0f766e;color:#ffffff;text-decoration:none;padding:12px 18px;border-radius:8px;font-weight:600;">${escapeHtml(input.link.label)}</a></p>`
    : "";
  const html = `
<!DOCTYPE html>
<html lang="en"><body style="font-family: sans-serif; color: #0f172a;">
  <p>${escapeHtml(singleLine(input.greeting))}</p>
  ${lines.map((line) => `<p>${escapeHtml(line)}</p>`).join("\n  ")}
  ${button}
  <p style="color:#64748b;font-size:13px;">${escapeHtml(singleLine(input.signOff))}</p>
</body></html>`.trim();
  const text = [singleLine(input.greeting), ...lines, input.link ? `${input.link.label}: ${input.link.url}` : "", singleLine(input.signOff)].filter(Boolean).join("\n");
  return dispatchMail({
    clinicId: input.clinicId,
    to: input.to,
    subject,
    template: "general",
    html,
    text,
    storeHtml: false,
    // A very big file (a heavy logo) would make the mail server refuse the mail. The button opens the same paper.
    ...(input.attachment && !(input.link && input.attachment.content.length > MAX_MAIL_FILE_BYTES) ? { attachments: [{ filename: input.attachment.filename, content: input.attachment.content.toString("base64") }] } : {}),
  });
}
