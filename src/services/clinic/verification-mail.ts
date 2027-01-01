import { INVITE_TTL_MS, issueEmailVerification, markVerificationDelivered } from "../../repositories/email-verification.repository.ts";
import { sendClinicInviteEmail, sendClinicVerifyEmail } from "../email/mail.service.ts";
import { mailProviderConfigured } from "../email/smtp-mail.ts";

/**
 * Local development has no mail provider. There the code and link go to the API console and the
 * flow carries on, so registration can be tried end to end. Production never takes this path.
 */
export function mailPreviewMode() {
  return !mailProviderConfigured() && process.env.NODE_ENV !== "production";
}

function clinicAppBase() {
  return (process.env.CLINIC_APP_URL || "http://localhost:3002").replace(/\/$/, "");
}

export type DeliveredVerification = {
  sent: boolean;
  /** Only in local development (no mail provider): what the email would have carried. */
  preview?: { code: string; url: string };
};

/** Issues a fresh code and link for this staff member and emails them. */
export async function deliverVerification(input:
  | { kind: "signup"; staffId: string; to: string; clinicName: string }
  | { kind: "invite"; staffId: string; to: string; clinicName: string; ownerName: string; planLabel: string },
): Promise<DeliveredVerification> {
  const issued = await issueEmailVerification(input.staffId, input.kind === "invite" ? INVITE_TTL_MS : undefined);
  const url = `${clinicAppBase()}/verify-email?token=${encodeURIComponent(issued.token)}`;
  let sent = false;
  try {
    sent =
      input.kind === "invite"
        ? await sendClinicInviteEmail({ to: input.to, ownerName: input.ownerName, clinicName: input.clinicName, inviteUrl: url, planLabel: input.planLabel })
        : await sendClinicVerifyEmail({ to: input.to, clinicName: input.clinicName, verifyUrl: url, code: issued.code });
  } catch (error) {
    console.error(`[AUTH] verification email failed: ${error instanceof Error ? error.message : "unknown"}`);
  }
  let preview: DeliveredVerification["preview"];
  if (!sent && mailPreviewMode()) {
    // Development only. Never logged where a real provider is configured.
    console.log(`[AUTH] (dev, no mail provider) ${input.kind} for ${input.to}: ${input.kind === "signup" ? `code ${issued.code}` : url}`);
    sent = true;
    preview = { code: issued.code, url };
  }
  if (sent) await markVerificationDelivered(input.staffId);
  return { sent, preview };
}
