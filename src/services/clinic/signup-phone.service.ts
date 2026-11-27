import { createHmac, randomInt } from "node:crypto";
import { collection, mongoOptions } from "../../db/database.ts";
import { safeEqual } from "../../lib/crypto.ts";
import { AppError } from "../../lib/errors.ts";
import { readToken } from "../../lib/token.ts";
import { findClinicById } from "../../repositories/clinic.repository.ts";
import { findStaffById } from "../../repositories/staff.repository.ts";
import { isMissingTemplateError } from "../../whatsapp/cloud.ts";
import { bookingCodeChannel, setOtpTemplateApproved, type CodeChannel } from "../public/otp-channel.ts";
import type { NotificationService } from "../whatsapp/notification.service.ts";

const CODE_MS = 10 * 60 * 1000;
const RESEND_MS = 30 * 1000;
const MAX_TRIES = 5;

type CodeDoc = { _id: string; codeHash: string; expiresAt: string; tries: number; sentAt: string };
type DoneDoc = { _id: string; clinicId: string; phone: string; verifiedAt: string };

const codeKey = (clinicId: string) => `signup-phone:${clinicId}`;
const hash = (code: string, key: string) => createHmac("sha256", `signup-phone:${process.env.SESSION_SECRET ?? "local-only"}`).update(`${key}:${code}`).digest("base64url");

/**
 * The clinic mobile's own check at signup: a 6-digit code on WhatsApp, after the email code.
 * It needs Meta's booking_otp template, so it switches itself on the day Meta approves it and
 * stays off until then (signup then goes on with the email code alone, as before).
 */
export async function signupPhoneRequired(channel: () => Promise<CodeChannel> = () => bookingCodeChannel()) {
  return (await channel()) === "whatsapp";
}

/** The mobile on this clinic was confirmed with its code. */
export async function signupPhoneVerified(clinicId: string, phone: string) {
  const row = await collection<DoneDoc>("signup_phone_checks").findOne({ _id: clinicId }, mongoOptions());
  return Boolean(row && row.phone === phone);
}

export function createSignupPhoneService(
  notifications: Pick<NotificationService, "sendOtp">,
  options: { secret: string; production: boolean; channel?: () => Promise<CodeChannel> },
) {
  const channel = options.channel ?? (() => bookingCodeChannel());

  async function clinicFromSetup(setupToken: string) {
    const payload = readToken(setupToken, options.secret);
    if (payload.purpose !== "setup") throw new AppError(401, "This step has expired. Start again from the email code.");
    const staff = await findStaffById(payload.staffId);
    if (!staff || (payload.v ?? 0) !== staff.tokenVersion || !staff.clinicId) throw new AppError(401, "This step has expired. Start again from the email code.");
    if (staff.passwordSet) throw new AppError(409, "This clinic already has a password. Sign in.");
    const clinic = await findClinicById(staff.clinicId);
    if (!clinic?.phone) throw new AppError(404, "Clinic not found.");
    return clinic;
  }

  const masked = (phone: string) => `+91 ••••• ${phone.slice(-5)}`;

  return {
    /** Whether this signup needs the mobile code, and where it would go. */
    async status(setupToken: string) {
      const clinic = await clinicFromSetup(setupToken);
      const required = await signupPhoneRequired(channel);
      return { required, verified: await signupPhoneVerified(clinic.id, clinic.phone!), phone: masked(clinic.phone!) };
    },

    async send(setupToken: string) {
      const clinic = await clinicFromSetup(setupToken);
      if (!(await signupPhoneRequired(channel))) return { sent: false as const, required: false as const };
      const key = codeKey(clinic.id);
      const rows = collection<CodeDoc>("booking_otps");
      const existing = await rows.findOne({ _id: key }, mongoOptions());
      if (existing && Date.now() - new Date(existing.sentAt).getTime() < RESEND_MS) {
        throw new AppError(429, "A code was just sent. Please wait a few seconds before asking again.");
      }
      const code = String(randomInt(100000, 1000000));
      await rows.updateOne(
        { _id: key },
        { $set: { codeHash: hash(code, key), expiresAt: new Date(Date.now() + CODE_MS).toISOString(), tries: 0, sentAt: new Date().toISOString() } },
        { upsert: true, ...mongoOptions() },
      );
      try {
        await notifications.sendOtp(clinic.phone!, code);
      } catch (error) {
        await rows.deleteOne({ _id: key }, mongoOptions());
        // Meta paused or removed the template: the step turns itself off and signup carries on.
        if (isMissingTemplateError(error)) {
          setOtpTemplateApproved(false);
          return { sent: false as const, required: false as const };
        }
        throw new AppError(502, "We could not send the code on WhatsApp just now. Please try again.");
      }
      return { sent: true as const, required: true as const, phone: masked(clinic.phone!), ...(options.production ? {} : { devCode: code }) };
    },

    async verify(setupToken: string, input: string) {
      const clinic = await clinicFromSetup(setupToken);
      const key = codeKey(clinic.id);
      const rows = collection<CodeDoc>("booking_otps");
      const row = await rows.findOne({ _id: key }, mongoOptions());
      if (!row || new Date(row.expiresAt).getTime() < Date.now()) throw new AppError(400, "This code has expired. Please ask for a new one.");
      if (row.tries >= MAX_TRIES) throw new AppError(429, "Too many wrong codes. Please ask for a new one.");
      const code = input.replace(/\D/g, "");
      if (code.length !== 6 || !safeEqual(hash(code, key), row.codeHash)) {
        await rows.updateOne({ _id: key }, { $inc: { tries: 1 } }, mongoOptions());
        const left = MAX_TRIES - row.tries - 1;
        throw new AppError(400, left > 0 ? `That code is not right. ${left} ${left === 1 ? "try" : "tries"} left.` : "Too many wrong codes. Please ask for a new one.");
      }
      await rows.deleteOne({ _id: key }, mongoOptions());
      await collection<DoneDoc>("signup_phone_checks").updateOne(
        { _id: clinic.id },
        { $set: { clinicId: clinic.id, phone: clinic.phone!, verifiedAt: new Date().toISOString() } },
        { upsert: true, ...mongoOptions() },
      );
      return { verified: true as const };
    },
  };
}
