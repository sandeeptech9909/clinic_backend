import { createHmac, randomInt } from "node:crypto";
import { collection, mongoOptions } from "../../db/database.ts";
import { safeEqual } from "../../lib/crypto.ts";
import { AppError } from "../../lib/errors.ts";
import { toE164 } from "../../lib/phone.ts";
import { signPhoneProof } from "../../lib/rebook-link.ts";
import { findClinicBySlug } from "../../repositories/clinic.repository.ts";
import { isMissingTemplateError } from "../../whatsapp/cloud.ts";
import type { NotificationService } from "../whatsapp/notification.service.ts";

const CODE_MS = 10 * 60 * 1000;
const RESEND_MS = 30 * 1000;
const MAX_TRIES = 5;

type OtpDoc = { _id: string; codeHash: string; expiresAt: string; tries: number; sentAt: string };

function hash(code: string, key: string) {
  return createHmac("sha256", `booking-otp:${process.env.SESSION_SECRET ?? "local-only"}`).update(`${key}:${code}`).digest("base64url");
}

/**
 * The booking page sends a 6-digit code to the WhatsApp number before it books, so nobody books
 * in another person's name or number. The code lasts 10 minutes and allows 5 tries.
 */
export function createBookingOtpService(notifications: NotificationService, options: { production: boolean }) {
  async function clinicFor(slug: string) {
    const clinic = await findClinicBySlug(slug.trim().toLowerCase());
    if (!clinic || clinic.deletedAt) throw new AppError(404, "We could not find this clinic.");
    return clinic;
  }

  function phoneOf(input: string, country: "IN" | string) {
    const digits = input.replace(/\D/g, "").replace(/^91(?=\d{10}$)/, "");
    if (!/^[6-9]\d{9}$/.test(digits)) throw new AppError(400, "Enter a 10-digit mobile number that has WhatsApp.");
    return toE164(digits, country as "IN");
  }

  return {
    async send(slug: string, phoneInput: string) {
      const clinic = await clinicFor(slug);
      const phone = phoneOf(phoneInput, clinic.country || "IN");
      const key = `${clinic.id}:${phone}`;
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
      try {
        await notifications.sendOtp(clinic.id, phone, code);
      } catch (error) {
        // Until Meta approves the code template, booking still works; the desk sees "not verified".
        if (isMissingTemplateError(error)) {
          await rows.deleteOne({ _id: key }, mongoOptions());
          return { sent: false as const, proof: signPhoneProof({ clinicId: clinic.id, phone, verified: false }) };
        }
        throw new AppError(502, "We could not send the code on WhatsApp just now. Please try again, or book on WhatsApp.");
      }
      // Local and test runs have no real WhatsApp: the page shows the code so the flow can be tried.
      return { sent: true as const, ...(options.production ? {} : { devCode: code }) };
    },

    async verify(slug: string, phoneInput: string, codeInput: string) {
      const clinic = await clinicFor(slug);
      const phone = phoneOf(phoneInput, clinic.country || "IN");
      const key = `${clinic.id}:${phone}`;
      const rows = collection<OtpDoc>("booking_otps");
      const row = await rows.findOne({ _id: key }, mongoOptions());
      if (!row || new Date(row.expiresAt).getTime() < Date.now()) throw new AppError(400, "This code has expired. Please ask for a new one.");
      if (row.tries >= MAX_TRIES) throw new AppError(429, "Too many wrong codes. Please ask for a new one.");
      const code = codeInput.replace(/\D/g, "");
      if (code.length !== 6 || !safeEqual(hash(code, key), row.codeHash)) {
        await rows.updateOne({ _id: key }, { $inc: { tries: 1 } }, mongoOptions());
        const left = MAX_TRIES - row.tries - 1;
        throw new AppError(400, left > 0 ? `That code is not right. ${left} ${left === 1 ? "try" : "tries"} left.` : "Too many wrong codes. Please ask for a new one.");
      }
      await rows.deleteOne({ _id: key }, mongoOptions());
      return { proof: signPhoneProof({ clinicId: clinic.id, phone, verified: true }) };
    },
  };
}
