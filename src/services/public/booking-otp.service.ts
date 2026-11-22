import { createHmac, randomInt } from "node:crypto";
import { collection, mongoOptions } from "../../db/database.ts";
import { safeEqual } from "../../lib/crypto.ts";
import { AppError } from "../../lib/errors.ts";
import { toE164 } from "../../lib/phone.ts";
import { normalizeEmail, signEmailProof, signPhoneProof } from "../../lib/rebook-link.ts";
import { findClinicBySlug } from "../../repositories/clinic.repository.ts";
import { isMissingTemplateError } from "../../whatsapp/cloud.ts";
import { sendBookingCodeEmail } from "../email/mail.service.ts";
import type { NotificationService } from "../whatsapp/notification.service.ts";
import { bookingCodeChannel, setOtpTemplateApproved, type CodeChannel } from "./otp-channel.ts";

const CODE_MS = 10 * 60 * 1000;
const RESEND_MS = 30 * 1000;
const MAX_TRIES = 5;
const EMAIL_RE = /^[^\s@]+@[^\s@]+\.[^\s@]{2,}$/;

type OtpDoc = { _id: string; codeHash: string; expiresAt: string; tries: number; sentAt: string };
type Contact = { phone?: string | null; email?: string | null };

function hash(code: string, key: string) {
  return createHmac("sha256", `booking-otp:${process.env.SESSION_SECRET ?? "local-only"}`).update(`${key}:${code}`).digest("base64url");
}

/**
 * The booking page's 6-digit code, so nobody books in another person's name or number. Once Meta
 * approves booking_otp on the ClinicTurn account it goes to the WhatsApp number, always from the
 * ClinicTurn number; until then it goes by email. The code lasts 10 minutes and allows 5 tries.
 */
export function createBookingOtpService(
  notifications: Pick<NotificationService, "sendOtp">,
  options: { production: boolean; sendEmail?: typeof sendBookingCodeEmail; channel?: () => Promise<CodeChannel> },
) {
  const sendEmail = options.sendEmail ?? sendBookingCodeEmail;
  const channelNow = options.channel ?? (() => bookingCodeChannel());

  async function clinicFor(slug: string) {
    const clinic = await findClinicBySlug(slug.trim().toLowerCase());
    if (!clinic || clinic.deletedAt) throw new AppError(404, "We could not find this clinic.");
    return clinic;
  }

  function phoneOf(input: string | null | undefined, country: string) {
    const digits = (input ?? "").replace(/\D/g, "").replace(/^91(?=\d{10}$)/, "");
    if (!/^[6-9]\d{9}$/.test(digits)) throw new AppError(400, "Enter a 10-digit mobile number that has WhatsApp.");
    return toE164(digits, country as "IN");
  }

  function emailOf(input: string | null | undefined) {
    const email = normalizeEmail(input);
    if (!EMAIL_RE.test(email) || email.length > 120) throw new AppError(400, "Enter your email. The booking code goes there.");
    return email;
  }

  /** Saves a fresh code for this contact, or refuses when one was sent seconds ago. */
  async function newCode(key: string) {
    const rows = collection<OtpDoc>("booking_otps");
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
    return code;
  }

  const devCode = (code: string) => (options.production ? {} : { devCode: code });

  return {
    /** Where the code goes right now, for the booking page. */
    channel: () => channelNow(),

    async send(slug: string, contact: Contact) {
      const clinic = await clinicFor(slug);
      const rows = collection<OtpDoc>("booking_otps");
      if ((await channelNow()) === "whatsapp") {
        const phone = phoneOf(contact.phone, clinic.country || "IN");
        const key = `${clinic.id}:wa:${phone}`;
        const code = await newCode(key);
        try {
          await notifications.sendOtp(phone, code);
          return { sent: true as const, by: "whatsapp" as const, ...devCode(code) };
        } catch (error) {
          await rows.deleteOne({ _id: key }, mongoOptions());
          // Meta paused or removed the template: the page switches to email and asks for it.
          if (isMissingTemplateError(error)) {
            setOtpTemplateApproved(false);
            return { sent: false as const, by: "email" as const };
          }
          throw new AppError(502, "We could not send the code on WhatsApp just now. Please try again.");
        }
      }
      const email = emailOf(contact.email);
      const key = `${clinic.id}:em:${email}`;
      const code = await newCode(key);
      const delivered = await sendEmail({ to: email, clinicId: clinic.id, clinicName: clinic.name, code });
      // With no mail service (local runs) the page shows the code; on the live site it must arrive.
      if (!delivered && options.production) {
        await rows.deleteOne({ _id: key }, mongoOptions());
        throw new AppError(502, "We could not send the code to this email just now. Check the address and try again.");
      }
      return { sent: true as const, by: "email" as const, ...devCode(code) };
    },

    async verify(slug: string, input: Contact & { by: CodeChannel; code: string }) {
      const clinic = await clinicFor(slug);
      const phone = input.by === "whatsapp" ? phoneOf(input.phone, clinic.country || "IN") : null;
      const email = input.by === "email" ? emailOf(input.email) : null;
      const key = phone ? `${clinic.id}:wa:${phone}` : `${clinic.id}:em:${email}`;
      const rows = collection<OtpDoc>("booking_otps");
      const row = await rows.findOne({ _id: key }, mongoOptions());
      if (!row || new Date(row.expiresAt).getTime() < Date.now()) throw new AppError(400, "This code has expired. Please ask for a new one.");
      if (row.tries >= MAX_TRIES) throw new AppError(429, "Too many wrong codes. Please ask for a new one.");
      const code = input.code.replace(/\D/g, "");
      if (code.length !== 6 || !safeEqual(hash(code, key), row.codeHash)) {
        await rows.updateOne({ _id: key }, { $inc: { tries: 1 } }, mongoOptions());
        const left = MAX_TRIES - row.tries - 1;
        throw new AppError(400, left > 0 ? `That code is not right. ${left} ${left === 1 ? "try" : "tries"} left.` : "Too many wrong codes. Please ask for a new one.");
      }
      await rows.deleteOne({ _id: key }, mongoOptions());
      return {
        proof: phone ? signPhoneProof({ clinicId: clinic.id, phone }) : signEmailProof({ clinicId: clinic.id, email: email! }),
        by: input.by,
      };
    },
  };
}
