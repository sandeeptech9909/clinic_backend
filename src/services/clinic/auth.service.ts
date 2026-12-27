import {roleOf as dentalRole} from "../dental-lab/production.ts";
import { effectivePermissions } from "../../lib/permissions.ts";
import { isSharedWhatsAppPhone, ownLineLive } from "../../lib/whatsapp-line.ts";
import { signupPhoneRequired, signupPhoneVerified } from "./signup-phone.service.ts";
import { emailProblem, isGoogleMapsLink, nameProblem } from "../../lib/signup-checks.ts";
import { cleanCareTools, effectiveCareTools, recommendedCareTools } from "../../lib/care-tools.ts";
import { cachedLogin, forgetCachedLogins, rememberLogin } from "../../lib/login-cache.ts";
import { doctorSeatsHere, orgSeatUse } from "../../lib/seat-use.ts";
import { createHmac, randomUUID } from "node:crypto";
import { safeEqual } from "../../lib/crypto.ts";
import { currentPricing, plansFor } from "../pricing/pricing.service.ts";
import { planHasTrial, TRIAL_DAYS, type ClinicAutomation, type ClinicPlan, type StaffRecord, type ClinicKind, DENTAL_LAB_PRICES, PLAN_LIMITS, planLimitsFor } from "../../domain.ts";
import { applyPlanCompliance } from "../../lib/plan-compliance.ts";
import { createPaymentLink, onlinePaymentAvailable } from "./payment.service.ts";
import { assertPlanFitsClinic } from "./plan-fit.ts";
export { assertPlanFitsClinic };
import { clinicHasRazorpay, clinicRazorpayWebhookUrl } from "./clinic-razorpay.service.ts";
import { isDuplicateKey, transaction } from "../../db/database.ts";
import { clinicOf } from "../../lib/access.ts";
import { AppError } from "../../lib/errors.ts";
import { hashPassword, verifyDecoyPassword, verifyPasswordAsync } from "../../lib/password.ts";
import { readToken, signSetupToken, signToken } from "../../lib/token.ts";
import { detectCountryFromPhone, getCountryDefaults, toE164 } from "../../lib/phone.ts";
import { isValidTimeZone } from "../../lib/dates.ts";
import { clinicPasswordError } from "../../lib/validation.ts";
import { clinicBookingLink, clinicCheckInLink, clinicBookingPageUrl, clinicBookingWhatsAppDigits } from "../../lib/booking-link.ts";
import { clinicLocation, type ClinicLocationInput } from "../../lib/location.ts";
import { deliverVerification } from "./verification-mail.ts";
import { hardDeleteClinic } from "../../repositories/clinic-lifecycle.repository.ts";
import { opsRecipients } from "../../lib/ops-email.ts";
import { pushAdminInbox } from "./inbox-notify.service.ts";
import {
  claimPlanChoice,
  findClinicById,
  findClinicByPhone,
  findClinicBySlug,
  findClinicByWhatsappPhoneNumberId,
  insertClinic,
  isClinicPhoneTaken,
  updateClinic,
} from "../../repositories/clinic.repository.ts";
import { consumeEmailCode, consumeEmailVerification, hasDeliveredPendingVerification, hasPendingEmailVerification } from "../../repositories/email-verification.repository.ts";
import { consumePasswordReset, issuePasswordReset } from "../../repositories/password-reset.repository.ts";
import {
  findStaffByEmail,
  findStaffById,
  insertStaff,
  listClinicStaff,
  listDirectory,
  rotatePassword,
  setStaffClinicId,
} from "../../repositories/staff.repository.ts";
import { recoverOwnerClinicId } from "../../lib/org-branches.ts";
import { listDoctors } from "../../repositories/doctor.repository.ts";
import {
  sendClinicOpenedEmail,
  sendClinicWelcomeEmail,
  sendNewClinicSignupOpsEmail,
  sendPasswordResetEmail,
  sendPlanRequestEmail,
} from "../email/mail.service.ts";
import { PLATFORM_APPROVAL_CONTACT } from "../../domain.ts";
import {
  daysUntilPlanEnd,
  getEffectiveSubscriptionStatus,
  getTrialDaysRemaining,
  isTrialExpired,
  requiresAdminApproval as clinicNeedsAdminApproval,
  planAccessBlockedMessage,
} from "../../lib/subscription.ts";

/** Long enough to finish email verify + password; cron also purges abandoned signups after this. */
const CANCEL_WINDOW_MS = 7 * 24 * 60 * 60 * 1000;
export const UNVERIFIED_SIGNUP_TTL_MS = CANCEL_WINDOW_MS;
export const AWAITING_EMAIL_REASON = "Awaiting email verification";

export function slugFrom(text: string) {
  return text
    .toLowerCase()
    .normalize("NFKD")
    .replace(/[^a-z0-9\s-]+/g, "")
    .trim()
    .replace(/[\s_-]+/g, "-")
    .replace(/^-+|-+$/g, "")
    .slice(0, 36)
    .replace(/-+$/g, "");
}

/** The clinic's WhatsApp booking code: from its name, with -2, -3… when that code is taken. */
export async function uniqueSlug(preferred: string) {
  const base = slugFrom(preferred).length >= 2 ? slugFrom(preferred) : "clinic";
  if (!(await findClinicBySlug(base))) return base;
  for (let n = 2; n <= 50; n += 1) {
    const candidate = `${base}-${n}`;
    if (!(await findClinicBySlug(candidate))) return candidate;
  }
  return `${base}-${randomUUID().slice(0, 4)}`;
}

function signRegistrationCancel(clinicId: string, secret: string, now = Date.now()) {
  const body = Buffer.from(JSON.stringify({ c: clinicId, e: now + CANCEL_WINDOW_MS })).toString("base64url");
  return `${body}.${createHmac("sha256", `register-cancel:${secret}`).update(body).digest("base64url")}`;
}

function readRegistrationCancel(token: string, secret: string): string | null {
  const [body, signature] = token.split(".");
  if (!body || !signature) return null;
  const expected = createHmac("sha256", `register-cancel:${secret}`).update(body).digest("base64url");
  if (!safeEqual(signature, expected)) return null;
  try {
    const payload = JSON.parse(Buffer.from(body, "base64url").toString()) as { c?: string; e?: number };
    return payload.c && payload.e && payload.e > Date.now() ? payload.c : null;
  } catch {
    return null;
  }
}



export function createAuthService(secret: string) {

  /** Checks a sign-in token from scratch: the staff record, the clinic, seats. Used when not cached. */
  async function resolveStaff(token: string): Promise<StaffRecord> {
      // Seat limits saved in Admin → Pricing load with the price list (cached for 30 seconds).
      await currentPricing();
      const payload = readToken(token, secret);
      let staff = await findStaffById(payload.staffId);
      if (!staff) throw new AppError(401, "Sign in again");
      if ((payload.v ?? 0) !== staff.tokenVersion) throw new AppError(401, "Sign in again");
      if (payload.purpose === "setup") throw new AppError(401, "Choose a password to finish clinic setup");
      if (staff.deletedAt) throw new AppError(401, "Sign in again");
      // A suspended or deactivated clinic must lose access to tokens it already holds,
      // not only the ability to sign in again.
      if (staff.role !== "superadmin" && staff.clinicId) {
        let clinic = await findClinicById(staff.clinicId);
        if (staff.role === "owner" && (!clinic || clinic.deletedAt || clinic.status !== "active")) {
          const recoveredId = await recoverOwnerClinicId(staff.clinicId);
          if (recoveredId && recoveredId !== staff.clinicId) {
            await setStaffClinicId(staff.id, recoveredId);
            staff = (await findStaffById(staff.id)) ?? { ...staff, clinicId: recoveredId, doctorId: null };
            clinic = await findClinicById(recoveredId);
          }
        }
        if (!clinic || clinic.deletedAt) throw new AppError(401, "Sign in again");
        if (clinic.status !== "active") {
          const statusWord = clinic.status === "suspended" ? "suspended" : "inactive";
          throw new AppError(403, `This clinic account is currently ${statusWord}. Please contact your administrator.`);
        }
        if (clinic.orgFrozen && staff.role !== "owner") {
          throw new AppError(
            403,
            "This branch is frozen on the current plan. Ask the owner to switch or upgrade.",
          );
        }
        if (isTrialExpired(clinic)) {
          throw new AppError(403, planAccessBlockedMessage(clinic));
        }
        if (staff.role === "receptionist") await assertReceptionSeat(clinic);
        if (staff.role === "collector" && (clinic.kind !== "lab" || !planLimitsFor(clinic).allowHomeCollection)) {
          throw new AppError(403, "Collector logins are for labs with home collection.");
        }
        if (staff.role === "collector" && clinic) await assertCollectorSeat(clinic);
        if (staff.role === "doctor" && clinic.kind === "dental_lab") throw new AppError(403, "A dental lab has no doctor logins.");
        staff = { ...staff, accountKind: clinic.kind };
        // The clinic's own role defaults travel with the login, so every check uses them.
        if (staff.role === "doctor") return { ...staff, roleAccess: clinic.roleAccess, soloDesk: await runsDeskAlone(clinic.id) };
        if (staff.role === "receptionist") return { ...staff, roleAccess: clinic.roleAccess };
      }
      return staff;
  }

  return {
    async login(email: string, password: string) {
      let staff = await findStaffByEmail(email.trim(), { includeDeleted: true });
      if (!staff) {
        // Keep timing close to a real password check so missing emails are not free.
        await verifyDecoyPassword(password);
        throw new AppError(401, "Email or password is wrong");
      }
      // Unfinished signup uses a random hash the owner never chose — do not pretend the password is wrong.
      if (!staff.passwordSet) {
        await verifyDecoyPassword(password);
        throw new AppError(
          403,
          "Finish clinic setup. Verify the clinic email, then choose a password.",
          "registration_pending",
        );
      }
      const passwordOk = staff.passwordHash ? await verifyPasswordAsync(password, staff.passwordHash) : false;
      if (!passwordOk) {
        if (!staff.passwordHash) await verifyDecoyPassword(password);
        throw new AppError(401, "Email or password is wrong");
      }
      // Only someone who knows the password learns that the login was removed.
      if (staff.deletedAt) {
        throw new AppError(403, "This login has been removed. Ask ClinicTurn to restore it.");
      }
      if (staff.role !== "superadmin" && staff.clinicId) {
        let clinic = await findClinicById(staff.clinicId);
        // Owner whose active branch was archived: land on another live sibling instead of locking them out.
        if (
          staff.role === "owner" &&
          (!clinic || clinic.deletedAt || clinic.status !== "active")
        ) {
          const recoveredId = await recoverOwnerClinicId(staff.clinicId);
          if (recoveredId && recoveredId !== staff.clinicId) {
            await setStaffClinicId(staff.id, recoveredId);
            staff = (await findStaffById(staff.id)) ?? { ...staff, clinicId: recoveredId, doctorId: null };
            clinic = await findClinicById(recoveredId);
          }
        }
        if (clinic && clinic.status !== "active") {
          const statusWord = clinic.deletedAt ? "archived" : clinic.status === "suspended" ? "suspended" : "inactive";
          const reason = clinic.statusReason ? `: ${clinic.statusReason}` : ". Please contact your administrator.";
          throw new AppError(403, `This clinic account is currently ${statusWord}${reason}`);
        }
        // Frozen extra branch: owner may still sign in to switch; desk roles cannot.
        if (clinic?.orgFrozen && staff.role !== "owner") {
          throw new AppError(
            403,
            "This branch is frozen on the current plan. Ask the owner to switch or upgrade.",
          );
        }
        if (clinic && isTrialExpired(clinic)) {
          // A dental lab's owner, with the right password, gets the payment links to open the lab again.
          if (clinic.kind === "dental_lab" && staff.role === "owner" && onlinePaymentAvailable(clinic)) {
            const customer = { name: staff.name, email: staff.email };
            const [payMonthlyUrl, payYearlyUrl] = await Promise.all([
              createPaymentLink(clinic, clinic.plan, 1, customer).catch(() => null),
              createPaymentLink(clinic, clinic.plan, 12, customer).catch(() => null),
            ]);
            throw new AppError(403, planAccessBlockedMessage(clinic), "plan_payment_required", {
              payMonthlyUrl,
              payYearlyUrl,
              monthly: DENTAL_LAB_PRICES.monthly,
              annual: DENTAL_LAB_PRICES.annual,
            });
          }
          throw new AppError(403, planAccessBlockedMessage(clinic));
        }
        if (staff.deletedAt) {
          throw new AppError(403, "This login has been removed. Ask ClinicTurn to restore it.");
        }
        if (staff.role === "receptionist" && clinic) await assertReceptionSeat(clinic);
        if (staff.role === "collector" && (clinic?.kind !== "lab" || !planLimitsFor(clinic).allowHomeCollection)) {
          throw new AppError(403, "Collector logins are for labs with home collection.");
        }
        if (staff.role === "collector" && clinic) await assertCollectorSeat(clinic);
        if (await hasDeliveredPendingVerification(staff.id)) {
          throw new AppError(403, "Verify the clinic email before signing in. Open the link we sent, or send a new one from registration.");
        }
      }
      return { token: signToken(staff.id, secret, staff.tokenVersion), staff: publicStaff(staff) };
    },
    async requireStaff(header: string | undefined): Promise<StaffRecord> {
      let token = "";
      if (header?.startsWith("Bearer ")) {
        token = header.slice(7).trim();
      } else if (header) {
        const match = header.match(/(?:^|;\s*)clinic-token=([^;]+)/);
        if (match) {
          try {
            token = decodeURIComponent(match[1]);
          } catch {
            token = match[1];
          }
        } else if (!header.includes(" ") && !header.includes("=")) {
          token = header.trim();
        }
      }
      if (!token) throw new AppError(401, "Sign in again");
      // The same login asks many times a minute (queue, sync, lists). Checking it costs several
      // database round trips (staff, clinic, seats), so a passed check is reused for a few seconds.
      const cached = cachedLogin(token);
      if (cached) return cached;
      const staff = await resolveStaff(token);
      rememberLogin(token, staff);
      return staff;
    },
    publicStaff,
    async changePassword(staff: StaffRecord, currentPassword: string, nextPassword: string) {
      // Reception cannot self-serve passwords — the owner resets from Team and shares the new one.
      if (staff.role === "receptionist" || staff.role === "collector") {
        throw new AppError(403, "Reception cannot change password. Ask the clinic owner to reset your login from Team.");
      }
      if (currentPassword === nextPassword) {
        throw new AppError(400, "Choose a password that is different from the current one");
      }
      const problem = clinicPasswordError(nextPassword);
      if (problem) throw new AppError(400, problem);
      const latest = await findStaffById(staff.id);
      if (!latest) throw new AppError(401, "Sign in again");
      const currentOk = await verifyPasswordAsync(currentPassword, latest.passwordHash);
      if (!currentOk) throw new AppError(401, "Current password is wrong");
      forgetCachedLogins(latest.id);
      const tokenVersion = await rotatePassword(latest.id, hashPassword(nextPassword));
      return { token: signToken(latest.id, secret, tokenVersion), staff: publicStaff(latest) };
    },
    async requestPasswordReset(email: string) {
      const staff = await findStaffByEmail(email.trim());
      if (!staff) {
        await verifyDecoyPassword(email);
        return { ok: true as const };
      }
      // Owner and doctor may email-reset. Reception must ask the owner (Team → Reset login).
      if (staff.role === "receptionist" || staff.role === "collector") {
        throw new AppError(
          403,
          "Reception logins cannot reset password by email. Ask the clinic owner to reset your login from Team.",
        );
      }
      const token = await issuePasswordReset(staff.id);
      const appBase =
        staff.role === "superadmin"
          ? process.env.ADMIN_APP_URL || "http://localhost:3003"
          : process.env.CLINIC_APP_URL || "http://localhost:3002";
      await sendPasswordResetEmail({
        to: staff.email,
        name: staff.name,
        resetUrl: `${appBase.replace(/\/$/, "")}/reset-password?token=${encodeURIComponent(token)}`,
      });
      return { ok: true as const };
    },
    async resetPassword(token: string, nextPassword: string) {
      const problem = clinicPasswordError(nextPassword);
      if (problem) throw new AppError(400, problem);
      const staffId = await consumePasswordReset(token);
      if (!staffId) throw new AppError(400, "This reset link is invalid or has expired");
      const staff = await findStaffById(staffId);
      if (!staff) throw new AppError(400, "This reset link is invalid or has expired");
      if (staff.role === "receptionist" || staff.role === "collector") {
        throw new AppError(
          403,
          "Reception logins cannot reset password by email. Ask the clinic owner to reset your login from Team.",
        );
      }
      forgetCachedLogins(staff.id);
      const tokenVersion = await rotatePassword(staff.id, hashPassword(nextPassword));
      return { token: signToken(staff.id, secret, tokenVersion), staff: publicStaff(staff) };
    },
    async requestPlanChange(staff: StaffRecord, plan: ClinicPlan, options?: { fromSignup?: boolean }) {
      if (staff.role !== "owner") throw new AppError(403, "Only the owner can request a plan change");
      const clinic = await findClinicById(clinicOf(staff));
      if (!clinic) throw new AppError(404, "Clinic not found");
      await assertPlanFitsClinic(clinic, plan);
      const alreadyPaid = clinic.plan === plan && clinic.subscriptionStatus === "active" && !isTrialExpired(clinic);
      if (alreadyPaid) throw new AppError(400, "The clinic is already on that plan");
      if (clinic.planRequest?.plan === plan) {
        return this.settings(staff);
      }
      await updateClinic(clinic.id, {
        planRequest: {
          plan,
          requestedAt: new Date().toISOString(),
          requestedByName: staff.name,
          requestedByEmail: staff.email,
        },
      });
      // Signup already sent the ops "new clinic" mail — do not also send a confusing "upgrade pending" mail.
      if (options?.fromSignup) {
        return this.settings(staff);
      }
      const adminUrl = (process.env.ADMIN_APP_URL || "http://localhost:3003").replace(/\/$/, "");
      await Promise.all(
        (await opsRecipients()).map((to) =>
          sendPlanRequestEmail({
            to,
            clinicName: clinic.name,
            clinicSlug: clinic.slug,
            currentPlan: clinic.plan || "starter",
            requestedPlan: plan,
            requestedByName: staff.name,
            requestedByEmail: staff.email,
            phone: clinic.phone || "",
            adminUrl: `${adminUrl}/clinics/${clinic.id}`,
          }),
        ),
      );
      return this.settings(staff);
    },
    async updateSettings(
      staff: StaffRecord,
      input: {
        name?: string;
        address?: string | null;
        /** Structured address. When sent, it replaces `address` with the one-line form. */
        location?: ClinicLocationInput;
        phone?: string | null;
        specialty?: string | null;
        turnAlertAhead?: number;
        googleMapsUrl?: string | null;
        googleReviewUrl?: string | null;
        deskUpiVpa?: string | null;
        webBookingHoldEnabled?: boolean;
        webBookingHoldAmountInr?: number | null;
        defaultWalkInPaymentStatus?: "free" | "pending" | "paid";
        gstin?: string | null;
        legalName?: string | null;
        invoicePrefix?: string | null;
        gstRatePercent?: number | null;
        operatingHours?: string | null;
        clinicOpenTime?: string;
        clinicCloseTime?: string;
        clinicWeeklyHours?: Array<{
          weekday: number;
          closed: boolean;
          open24Hours?: boolean;
          openTime?: string;
          closeTime?: string;
          shifts?: Array<{ openTime: string; closeTime: string }>;
        }>;
        clinicHolidays?: Array<{
          date: string;
          closed: boolean;
          open24Hours?: boolean;
          openTime?: string;
          closeTime?: string;
          label?: string;
          shifts?: Array<{ openTime: string; closeTime: string }>;
        }>;
        facilities?: string | null;
        careTools?: string[] | null;
        emergencyPhone?: string | null;
        whatsappDisplayPhone?: string | null;
        whatsappPhoneNumberId?: string | null;
        whatsappBusinessAccountId?: string | null;
        logoUrl?: string | null;
        bannerUrl?: string | null;
        country?: "IN";
        currency?: "INR";
        currencySymbol?: string;
        dateFormat?: "DD/MM/YYYY";
        timezone?: string;
        phoneCountryCode?: string;
        automation?: Partial<ClinicAutomation>;
      },
    ) {
      if (staff.role !== "owner") throw new AppError(403, "Only the owner can change clinic settings");
      if (input.turnAlertAhead !== undefined && (input.turnAlertAhead < 1 || input.turnAlertAhead > 5)) {
        throw new AppError(400, "Turn alert must be between 1 and 5");
      }
      const clinicId = clinicOf(staff);
      const existing = await findClinicById(clinicId);
      if (!existing) throw new AppError(404, "Clinic not found");
      const targetCountry = input.country || existing.country || "IN";
      if (input.timezone !== undefined && !isValidTimeZone(input.timezone)) {
        throw new AppError(400, "Unknown time zone");
      }

      const limits = planLimitsFor(existing);
      const nextPhone = input.phone?.trim() ? toE164(input.phone, targetCountry) : null;
      if (nextPhone && (await isClinicPhoneTaken(nextPhone, clinicId))) {
        throw new AppError(409, "This mobile number already belongs to another ClinicTurn clinic.");
      }
      if (nextPhone && isSharedWhatsAppPhone(nextPhone)) {
        throw new AppError(409, "This is the shared ClinicTurn WhatsApp number. Use the clinic's own number.");
      }
      const updates: Parameters<typeof updateClinic>[1] = {};
      if (input.name !== undefined) updates.name = input.name.trim();
      if (input.turnAlertAhead !== undefined) updates.turnAlertAhead = input.turnAlertAhead;
      if (input.phone !== undefined) updates.phone = nextPhone;
      if (input.address !== undefined) updates.address = input.address?.trim() || null;
      if (input.address === null && !input.location) {
        Object.assign(updates, { addressLine: null, city: null, state: null, pincode: null });
      }
      if (input.location) {
        const location = clinicLocation(input.location);
        Object.assign(updates, {
          address: location.address,
          addressLine: location.addressLine,
          city: location.city,
          state: location.state,
          pincode: location.pincode,
        });
      }
      // Optional fields: omitted means "keep what is stored"; null or empty means "clear".
      const text = (value: string | null | undefined) => value?.trim() || null;
      if (input.specialty !== undefined) updates.specialty = text(input.specialty);
      if (input.googleMapsUrl !== undefined) {
        const maps = text(input.googleMapsUrl);
        if (maps && !isGoogleMapsLink(maps)) {
          throw new AppError(400, "That is not a Google Maps link. In Google Maps, open your clinic, tap Share, and paste the link (maps.app.goo.gl/…).", "invalid_maps_link");
        }
        updates.googleMapsUrl = maps;
      }
      if (input.googleReviewUrl !== undefined) {
        updates.googleReviewUrl = limits.allowGoogleReview ? text(input.googleReviewUrl) : null;
      }
      if (input.deskUpiVpa !== undefined) {
        const vpa = text(input.deskUpiVpa);
        if (vpa && !/^[a-zA-Z0-9.\-_]{2,256}@[a-zA-Z][a-zA-Z0-9.\-]{1,63}$/.test(vpa)) {
          throw new AppError(400, "Enter a valid UPI ID (example: yourclinic@oksbi)");
        }
        updates.deskUpiVpa = limits.allowDeskUpi ? vpa : null;
      }
      if (input.webBookingHoldEnabled !== undefined) {
        updates.webBookingHoldEnabled = limits.allowDeskUpi ? Boolean(input.webBookingHoldEnabled) : false;
      }
      if (input.gstin !== undefined) {
        const raw = text(input.gstin)?.toUpperCase() ?? null;
        if (raw && !/^[0-9]{2}[A-Z]{5}[0-9]{4}[A-Z][1-9A-Z]Z[0-9A-Z]$/.test(raw)) {
          throw new AppError(400, "Enter a valid 15-character GSTIN.");
        }
        updates.gstin = raw;
      }
      if (input.legalName !== undefined) updates.legalName = text(input.legalName)?.slice(0, 120) ?? null;
      if (input.invoicePrefix !== undefined) {
        const prefix = text(input.invoicePrefix)?.replace(/[^A-Za-z0-9-]/g, "").slice(0, 12) ?? null;
        updates.invoicePrefix = prefix;
      }
      if (input.gstRatePercent !== undefined) {
        const rate = input.gstRatePercent == null ? 0 : Number(input.gstRatePercent);
        if (![0, 5, 12, 18, 28].includes(rate)) {
          throw new AppError(400, "GST rate must be 0, 5, 12, 18, or 28%.");
        }
        updates.gstRatePercent = rate;
      }
      if (input.webBookingHoldAmountInr !== undefined) {
        const raw = input.webBookingHoldAmountInr;
        if (raw == null || raw === 0) updates.webBookingHoldAmountInr = null;
        else if (!Number.isFinite(raw) || raw < 1 || raw > 100_000) {
          throw new AppError(400, "Advance amount must be between ₹1 and ₹1,00,000.");
        } else updates.webBookingHoldAmountInr = Math.round(raw);
      }
      if (input.defaultWalkInPaymentStatus !== undefined) {
        updates.defaultWalkInPaymentStatus = input.defaultWalkInPaymentStatus;
      }
      if (input.operatingHours !== undefined) updates.operatingHours = text(input.operatingHours);
      if (input.clinicWeeklyHours !== undefined) {
        const rows = input.clinicWeeklyHours;
        const toMin = (value: string) => {
          const [h, m] = value.split(":").map(Number);
          return (h ?? 0) * 60 + (m ?? 0);
        };
        if (!Array.isArray(rows) || rows.length === 0) {
          throw new AppError(400, "Set clinic hours for the week.");
        }
        const openDays = rows.filter((row) => !row.closed);
        if (openDays.length === 0) throw new AppError(400, "Turn on at least one working day.");
        const normalized = rows.map((row) => {
          if (row.closed) {
            return {
              weekday: row.weekday,
              closed: true,
              open24Hours: false,
              shifts: [] as Array<{ openTime: string; closeTime: string }>,
              openTime: "09:00",
              closeTime: "21:00",
            };
          }
          if (row.open24Hours) {
            return {
              weekday: row.weekday,
              closed: false,
              open24Hours: true,
              shifts: [{ openTime: "00:00", closeTime: "23:59" }],
              openTime: "00:00",
              closeTime: "23:59",
            };
          }
          const shifts =
            Array.isArray(row.shifts) && row.shifts.length > 0
              ? row.shifts
              : row.openTime && row.closeTime
                ? [{ openTime: row.openTime, closeTime: row.closeTime }]
                : [];
          if (shifts.length === 0) {
            throw new AppError(400, "Each open day needs at least one time window, or mark 24 hours.");
          }
          for (let i = 0; i < shifts.length; i += 1) {
            const shift = shifts[i]!;
            if (!/^\d{2}:\d{2}$/.test(shift.openTime) || !/^\d{2}:\d{2}$/.test(shift.closeTime)) {
              throw new AppError(400, "Clinic hours must look like 09:00.");
            }
            if (toMin(shift.closeTime) <= toMin(shift.openTime)) {
              throw new AppError(400, "Each window must close after it opens.");
            }
            if (i > 0 && toMin(shift.openTime) < toMin(shifts[i - 1]!.closeTime)) {
              throw new AppError(400, "Time windows on the same day cannot overlap.");
            }
          }
          return {
            weekday: row.weekday,
            closed: false,
            open24Hours: false,
            shifts,
            openTime: shifts[0]!.openTime,
            closeTime: shifts[shifts.length - 1]!.closeTime,
          };
        });
        let open = "23:59";
        let close = "00:00";
        let has24 = false;
        for (const day of normalized.filter((row) => !row.closed)) {
          if (day.open24Hours) {
            has24 = true;
            continue;
          }
          for (const shift of day.shifts) {
            if (toMin(shift.openTime) < toMin(open)) open = shift.openTime;
            if (toMin(shift.closeTime) > toMin(close)) close = shift.closeTime;
          }
        }
        if (has24) {
          open = "00:00";
          close = "23:59";
        }
        updates.clinicWeeklyHours = normalized;
        updates.clinicOpenTime = open;
        updates.clinicCloseTime = close;
        updates.clinicHoursConfigured = true;
        updates.operatingHours = has24 ? "24 hours" : `${open}–${close}`;
      } else if (input.clinicOpenTime !== undefined || input.clinicCloseTime !== undefined) {
        const open = input.clinicOpenTime ?? existing.clinicOpenTime ?? "09:00";
        const close = input.clinicCloseTime ?? existing.clinicCloseTime ?? "21:00";
        const toMin = (value: string) => {
          const [h, m] = value.split(":").map(Number);
          return (h ?? 0) * 60 + (m ?? 0);
        };
        if (!/^\d{2}:\d{2}$/.test(open) || !/^\d{2}:\d{2}$/.test(close)) {
          throw new AppError(400, "Clinic hours must look like 09:00.");
        }
        if (toMin(close) <= toMin(open)) {
          throw new AppError(400, "Clinic close time must be after open time.");
        }
        updates.clinicOpenTime = open;
        updates.clinicCloseTime = close;
        updates.operatingHours = `${open}–${close}`;
      }
      if (input.clinicHolidays !== undefined) {
        const toMin = (value: string) => {
          const [h, m] = value.split(":").map(Number);
          return (h ?? 0) * 60 + (m ?? 0);
        };
        const today = new Date().toLocaleDateString("en-CA", { timeZone: existing.timezone || "Asia/Kolkata" });
        const byDate = new Map<
          string,
          {
            date: string;
            closed: boolean;
            open24Hours: boolean;
            shifts: Array<{ openTime: string; closeTime: string }>;
            openTime: string;
            closeTime: string;
            label?: string;
          }
        >();
        for (const row of input.clinicHolidays) {
          if (!/^\d{4}-\d{2}-\d{2}$/.test(row.date)) throw new AppError(400, "Holiday dates must look like 2026-11-15.");
          // Drop past dates quietly so older holidays never block a settings save.
          if (row.date < today) continue;
          const label = row.label?.trim().slice(0, 80) || undefined;
          if (row.closed) {
            byDate.set(row.date, {
              date: row.date,
              closed: true,
              open24Hours: false,
              shifts: [],
              openTime: "09:00",
              closeTime: "13:00",
              label,
            });
            continue;
          }
          if (row.open24Hours) {
            byDate.set(row.date, {
              date: row.date,
              closed: false,
              open24Hours: true,
              shifts: [{ openTime: "00:00", closeTime: "23:59" }],
              openTime: "00:00",
              closeTime: "23:59",
              label,
            });
            continue;
          }
          const shifts =
            Array.isArray(row.shifts) && row.shifts.length > 0
              ? row.shifts
              : row.openTime && row.closeTime
                ? [{ openTime: row.openTime, closeTime: row.closeTime }]
                : [];
          if (shifts.length === 0) {
            throw new AppError(400, "Custom holiday days need at least one open window.");
          }
          for (let i = 0; i < shifts.length; i += 1) {
            const shift = shifts[i]!;
            if (!/^\d{2}:\d{2}$/.test(shift.openTime) || !/^\d{2}:\d{2}$/.test(shift.closeTime)) {
              throw new AppError(400, "Holiday hours must look like 09:00.");
            }
            if (toMin(shift.closeTime) <= toMin(shift.openTime)) {
              throw new AppError(400, "Each holiday window must close after it opens.");
            }
            if (i > 0 && toMin(shift.openTime) < toMin(shifts[i - 1]!.closeTime)) {
              throw new AppError(400, "Holiday time windows cannot overlap.");
            }
          }
          byDate.set(row.date, {
            date: row.date,
            closed: false,
            open24Hours: false,
            shifts,
            openTime: shifts[0]!.openTime,
            closeTime: shifts[shifts.length - 1]!.closeTime,
            label,
          });
        }
        updates.clinicHolidays = [...byDate.values()].sort((a, b) => a.date.localeCompare(b.date));
        updates.clinicHoursConfigured = true;
      }
      if (input.facilities !== undefined) updates.facilities = text(input.facilities);
      if (input.careTools !== undefined) updates.careTools = cleanCareTools(input.careTools);
      if (input.emergencyPhone !== undefined) updates.emergencyPhone = text(input.emergencyPhone);

      if (input.logoUrl !== undefined) updates.logoUrl = text(input.logoUrl);
      if (input.bannerUrl !== undefined) updates.bannerUrl = text(input.bannerUrl);
      if (input.country !== undefined) updates.country = input.country;
      if (input.currency !== undefined) updates.currency = input.currency;
      if (input.currencySymbol !== undefined) updates.currencySymbol = input.currencySymbol;
      if (input.dateFormat !== undefined) updates.dateFormat = input.dateFormat;
      if (input.timezone !== undefined) updates.timezone = input.timezone;
      if (input.phoneCountryCode !== undefined) updates.phoneCountryCode = input.phoneCountryCode;
      if (input.automation !== undefined) {
        // Starter keeps WhatsApp templates fixed, but may turn the free evening email on/off.
        if (!limits.allowChooseAutomation) {
          const patch = input.automation;
          const keys = Object.keys(patch).filter((key) => (patch as Record<string, unknown>)[key] !== undefined);
          if (keys.length !== 1 || keys[0] !== "dailySummary") {
            throw new AppError(403, "Choosing which WhatsApp messages go out is part of the Pro plan. Starter sends the essential visit messages.");
          }
          updates.automation = { ...existing.automation, dailySummary: Boolean(patch.dailySummary) };
        } else {
          updates.automation = { ...existing.automation, ...input.automation };
        }
      }

      // Dedicated WhatsApp trunk only on Pro / Enterprise.
      if (input.whatsappDisplayPhone !== undefined || input.whatsappPhoneNumberId !== undefined || input.whatsappBusinessAccountId !== undefined) {
        if (limits.allowDedicatedWhatsApp) {
          if (input.whatsappDisplayPhone !== undefined) {
            const display = input.whatsappDisplayPhone?.trim()
              ? toE164(input.whatsappDisplayPhone, targetCountry)
              : null;
            if (display && (await isClinicPhoneTaken(display, clinicId))) {
              throw new AppError(409, "This WhatsApp display number already belongs to another ClinicTurn clinic.");
            }
            if (display && isSharedWhatsAppPhone(display)) {
              throw new AppError(409, "This is the shared ClinicTurn WhatsApp number. Use the clinic's own number.");
            }
            updates.whatsappDisplayPhone = display;
          }
          if (input.whatsappPhoneNumberId !== undefined) {
            const phoneNumberId = text(input.whatsappPhoneNumberId);
            if (phoneNumberId && !/^\d{6,30}$/.test(phoneNumberId)) {
              throw new AppError(400, "The WhatsApp Phone Number ID is digits only.");
            }
            // A new own number needs Pro or Enterprise; a clinic that already has one keeps it.
            if (phoneNumberId && phoneNumberId !== existing.whatsappPhoneNumberId && !limits.allowOwnWhatsAppNumber) {
              throw new AppError(403, "Connecting the clinic's own WhatsApp number is part of the Pro and Enterprise plans.");
            }
            // Inbound messages route by this id, so claiming someone else's line would take their patients.
            if (phoneNumberId) {
              const holder = await findClinicByWhatsappPhoneNumberId(phoneNumberId);
              if ((holder && holder.id !== clinicId) || phoneNumberId === process.env.WHATSAPP_PHONE_NUMBER_ID) {
                throw new AppError(409, "That WhatsApp Phone Number ID is already in use.");
              }
            }
            updates.whatsappPhoneNumberId = phoneNumberId;
          }
          if (input.whatsappBusinessAccountId !== undefined) {
            const businessAccountId = text(input.whatsappBusinessAccountId);
            if (businessAccountId && !/^\d{6,30}$/.test(businessAccountId)) {
              throw new AppError(400, "The WhatsApp Business Account ID is digits only.");
            }
            if (businessAccountId && businessAccountId === process.env.WHATSAPP_BUSINESS_ACCOUNT_ID?.trim()) {
              throw new AppError(409, "This is ClinicTurn's shared WhatsApp Business Account. Use the clinic's own.");
            }
            updates.whatsappBusinessAccountId = businessAccountId;
          }
          const finalPhoneId =
            input.whatsappPhoneNumberId !== undefined ? text(input.whatsappPhoneNumberId) : existing.whatsappPhoneNumberId;
          const finalDisplay =
            updates.whatsappDisplayPhone !== undefined ? updates.whatsappDisplayPhone : existing.whatsappDisplayPhone;
          updates.whatsappChannelType = finalPhoneId && finalDisplay ? "dedicated" : "shared";
        } else {
          updates.whatsappChannelType = "shared";
          updates.whatsappPhoneNumberId = null;
          updates.whatsappBusinessAccountId = null;
          updates.whatsappDisplayPhone = null;
        }
      }

      await updateClinic(clinicId, updates);
      return this.settings(staff);
    },
    async settings(staff: StaffRecord) {
      if (staff.role === "superadmin") {
        return { ...publicStaff(staff), clinic: null };
      }
      const clinic = await findClinicById(clinicOf(staff));
      if (!clinic) throw new AppError(404, "Clinic not found");
      const rawDoctors = await listDoctors(clinic.id);
      // A lab's collection counters are not doctor seats.
      // Doctor seats are shared by every branch of the owner.
      const seatUse = await orgSeatUse(clinic);
      const activeDoctorCount = seatUse.doctors;
      const limits = planLimitsFor(clinic);
      const pricing = await currentPricing();
      const maxDoctors = limits.maxDoctors;
      // Asked per branch, so choosing here always settles it: the other branches choose their own.
      const seatsHere = doctorSeatsHere(limits, seatUse, clinic.id);
      const isDowngradedExceeded = (seatUse.byClinic.get(clinic.id)?.doctors ?? 0) > seatsHere;
      // A clinic cannot take a booking without its address, its hours, and a doctor. Asked once, in
      // that order, before the desk opens. A clinic that already has a doctor is never sent back.
      const locationDone = Boolean(clinic.addressLine && clinic.city && clinic.state && clinic.pincode);
      const hoursDone = clinic.clinicHoursConfigured || (clinic.clinicWeeklyHours ?? []).length > 0;
      const setupStep: "clinic" | "doctor" | null =
        // Any doctor, even one switched off, means the clinic is past first-run setup. A dental lab has no doctors or hours to set.
        clinic.kind === "dental_lab" || rawDoctors.length > 0 ? null : !locationDone || !hoursDone ? "clinic" : "doctor";

      const effectiveSubscriptionStatus = getEffectiveSubscriptionStatus(clinic);
      const trialExpired = isTrialExpired(clinic);
      const trialDaysRemaining = getTrialDaysRemaining(clinic);
      const planDaysRemaining = daysUntilPlanEnd(clinic);

      return {
        ...publicStaff(staff),
        ...(clinic.kind === "dental_lab" ? {dentalRole:await dentalRole(staff)} : {}),
        clinic: {
          id: clinic.id,
          slug: clinic.slug,
          name: clinic.name,
          address: clinic.address,
          addressLine: clinic.addressLine ?? null,
          city: clinic.city ?? null,
          state: clinic.state ?? null,
          pincode: clinic.pincode ?? null,
          phone: clinic.phone,
          specialty: clinic.specialty ?? null,
          turnAlertAhead: clinic.turnAlertAhead,
          plan: clinic.plan || "starter",
          status: clinic.status || "active",
          statusReason: clinic.statusReason ?? null,
          maxDoctors,
          activeDoctorCount,
          doctorSeatsHere: seatsHere,
          receptionInUse: seatUse.reception,
          isDowngradedExceeded,
          logoUrl: clinic.logoUrl ?? null,
          bannerUrl: clinic.bannerUrl ?? null,
          bookingLink: clinicBookingLink(clinic),
          // The waiting-room QR: patients check themselves in ("HERE clinic-code").
          checkInLink: clinicCheckInLink(clinic),
          bookingPageUrl: clinicBookingPageUrl(clinic),
          bookingWhatsAppPhone: clinicBookingWhatsAppDigits(clinic) || null,
          whatsappChannelType: clinic.whatsappChannelType ?? "shared",
          // Meta phone-number credentials stay owner-only — reception/doctor sessions don't need them.
          whatsappPhoneNumberId: staff.role === "owner" ? clinic.whatsappPhoneNumberId ?? null : null,
          whatsappBusinessAccountId: staff.role === "owner" ? clinic.whatsappBusinessAccountId ?? null : null,
          whatsappDisplayPhone: clinic.whatsappDisplayPhone ?? null,
          /** Every message goes from the clinic's own number (Meta approved all its templates). */
          whatsappOwnLineLive: ownLineLive(clinic),
          googleMapsUrl: clinic.googleMapsUrl ?? null,
          googleReviewUrl: clinic.googleReviewUrl ?? null,
          deskUpiVpa: clinic.deskUpiVpa ?? null,
          webBookingHoldEnabled: clinic.webBookingHoldEnabled === true,
          webBookingHoldAmountInr: clinic.webBookingHoldAmountInr ?? null,
          gstin: clinic.gstin ?? null,
          legalName: clinic.legalName ?? null,
          invoicePrefix: clinic.invoicePrefix ?? null,
          gstRatePercent: clinic.gstRatePercent ?? 0,
          razorpayConnected: clinicHasRazorpay(clinic),
          razorpayKeyId: staff.role === "owner" && clinicHasRazorpay(clinic) ? clinic.razorpayKeyId : null,
          razorpayWebhookConfigured: Boolean(clinic.razorpayWebhookSecret),
          razorpayWebhookUrl: clinicRazorpayWebhookUrl(),
          defaultWalkInPaymentStatus: clinic.defaultWalkInPaymentStatus ?? "paid",
          operatingHours: clinic.operatingHours ?? null,
          clinicOpenTime: clinic.clinicOpenTime ?? "09:00",
          clinicCloseTime: clinic.clinicCloseTime ?? "21:00",
          clinicWeeklyHours: clinic.clinicWeeklyHours ?? [],
          clinicHolidays: clinic.clinicHolidays ?? [],
          clinicHoursConfigured: clinic.clinicHoursConfigured ?? false,
          kind: clinic.kind,
          facilities: clinic.facilities ?? null,
          careTools: effectiveCareTools(clinic),
          careToolsRecommended: recommendedCareTools(clinic.specialty, clinic.kind),
          careToolsCustom: Array.isArray(clinic.careTools),
          emergencyPhone: clinic.emergencyPhone ?? null,
          country: clinic.country,
          currency: clinic.currency,
          currencySymbol: clinic.currencySymbol,
          dateFormat: clinic.dateFormat,
          timezone: clinic.timezone,
          phoneCountryCode: clinic.phoneCountryCode,
          subscriptionStatus: effectiveSubscriptionStatus,
          trialEndsAt: clinic.trialEndsAt,
          trialDays: clinic.trialDays,
          planExpiresAt: clinic.planExpiresAt,
          billingPeriodMonths: clinic.billingPeriodMonths,
          isTrialExpired: trialExpired,
          trialDaysRemaining,
          planDaysRemaining: planDaysRemaining === null ? null : Math.max(0, planDaysRemaining),
          requiresAdminApproval: clinicNeedsAdminApproval(clinic),
          approvalContact: clinicNeedsAdminApproval(clinic)
            ? { name: PLATFORM_APPROVAL_CONTACT.name, phone: PLATFORM_APPROVAL_CONTACT.phone, phoneDisplay: PLATFORM_APPROVAL_CONTACT.phoneDisplay }
            : null,
          needsPlanChoice: clinic.needsPlanChoice,
          setupStep,
          allowDedicatedWhatsApp: limits.allowDedicatedWhatsApp,
          chatRepliesAllowed: limits.allowDedicatedWhatsApp && clinic.chatRepliesAllowed,
          allowTvDisplay: limits.allowTvDisplay,
          allowGoogleReview: limits.allowGoogleReview,
          allowDigitalRx: limits.allowDigitalRx,
          allowDeskUpi: limits.allowDeskUpi,
          allowDeskCard: limits.allowDeskCard,
          allowPrioritySupport: limits.allowPrioritySupport,
          allowOwnWhatsAppNumber: limits.allowOwnWhatsAppNumber,
          allowAdvancedAutomation: limits.allowAdvancedAutomation,
          allowChooseAutomation: limits.allowChooseAutomation,
          allowReports: limits.allowReports,
          allowReportsCsv: limits.allowReportsCsv,
          allowHomeCollection: limits.allowHomeCollection,
          maxCollectors: limits.maxCollectors,
          maxBranches: limits.maxBranches,
          orgId: clinic.orgId,
          orgPrimary: clinic.orgPrimary,
          orgFrozen: clinic.orgFrozen,
          allowStaffInbox: limits.allowStaffInbox,
          allowReceptionistLogins: limits.allowReceptionistLogins,
          maxReceptionists: limits.maxReceptionists,
          // Seats agreed with this clinic in Admin instead of the plan's.
          customSeats: Boolean(clinic.seatOverrides),
          monthlyPrice: plansFor(pricing, clinic.kind)[clinic.plan || "starter"].monthly,
          planPrices: {
            solo: plansFor(pricing, clinic.kind).solo.monthly,
            starter: plansFor(pricing, clinic.kind).starter.monthly,
            pro: plansFor(pricing, clinic.kind).pro.monthly,
            enterprise: plansFor(pricing, clinic.kind).enterprise.monthly,
          },
          planAnnualPrices: {
            solo: plansFor(pricing, clinic.kind).solo.annual,
            starter: plansFor(pricing, clinic.kind).starter.annual,
            pro: plansFor(pricing, clinic.kind).pro.annual,
            enterprise: plansFor(pricing, clinic.kind).enterprise.annual,
          },
          // Seats on every plan for this clinic or lab (Admin → Pricing), for the plan cards.
          planSeats: Object.fromEntries(
            (["solo", "starter", "pro", "enterprise"] as const).map((plan) => {
              const seats = planLimitsFor({ plan, kind: clinic.kind });
              return [plan, { doctors: seats.maxDoctors, reception: seats.maxReceptionists, collectors: seats.maxCollectors, branches: seats.maxBranches }];
            }),
          ) as Record<ClinicPlan, { doctors: number; reception: number; collectors: number; branches: number }>,
          planMessages: {
            solo: plansFor(pricing, clinic.kind).solo.messages,
            starter: plansFor(pricing, clinic.kind).starter.messages,
            pro: plansFor(pricing, clinic.kind).pro.messages,
            enterprise: plansFor(pricing, clinic.kind).enterprise.messages,
          },
          lastPaymentAt: clinic.lastPaymentAt,
          lastPaymentPlan: clinic.lastPaymentPlan,
          lastPaymentAmount: clinic.lastPaymentAmount,
          lastPaymentRef: clinic.lastPaymentRef,
          planRequest: clinic.planRequest,
          automation: clinic.automation,
          onlinePaymentAvailable: onlinePaymentAvailable(clinic),
          // Shows Lab orders in a clinic's menu once ClinicTurn links it to a dental lab.
        },
      };
    },
    async registerClinic(input: {
      kind?: ClinicKind;
      clinicName: string;
      /** A preferred booking code. Optional: it is made from the clinic name and kept unique. */
      slug?: string;
      ownerName: string;
      ownerEmail: string;
      phone: string;
      specialty?: string | null;
      /** Usually omitted: the owner adds the address from the clinic profile after signup. */
      location?: ClinicLocationInput;
      country?: "IN";
      currency?: "INR";
      currencySymbol?: string;
      dateFormat?: "DD/MM/YYYY";
      timezone?: string;
      phoneCountryCode?: string;
      plan?: ClinicPlan;
    }) {
      // Made-up names and throwaway inboxes are refused before anything is created.
      const clinicNameProblem = nameProblem(input.clinicName, "clinic");
      if (clinicNameProblem) throw new AppError(400, clinicNameProblem, "invalid_name");
      const ownerNameProblem = nameProblem(input.ownerName, "person");
      if (ownerNameProblem) throw new AppError(400, ownerNameProblem, "invalid_name");
      const ownerEmailProblem = emailProblem(input.ownerEmail);
      if (ownerEmailProblem) throw new AppError(400, ownerEmailProblem, "invalid_email");
      // When a location is sent, check it first: a typo in the PIN should not cost a booking code check.
      const location = input.location ? clinicLocation(input.location) : null;
      let slug = await uniqueSlug(input.slug?.trim() || input.clinicName);

      const email = input.ownerEmail.trim().toLowerCase();
      const existing = await findStaffByEmail(email, { includeDeleted: true });
      if (existing) {
        if (existing.deletedAt) {
          throw new AppError(
            409,
            "This email already opened a ClinicTurn clinic. One trial per email — sign in if you still have access, or contact support to reopen it.",
            "account_ready",
          );
        }
        if (existing.passwordSet) {
          throw new AppError(409, "This clinic email is already set up. Sign in with it.", "account_ready");
        }
        throw new AppError(409, "This clinic email is waiting for its verification link.", "verification_pending");
      }

      const detectedCountry = detectCountryFromPhone(input.phone);
      const country = input.country || detectedCountry;
      const defaults = getCountryDefaults(country);
      const normalizedPhone = toE164(input.phone, country);
      if (await findClinicByPhone(normalizedPhone)) {
        throw new AppError(409, "This mobile number already has a ClinicTurn clinic. Each mobile number can open one clinic. Sign in with that account.");
      }
      if (isSharedWhatsAppPhone(normalizedPhone)) {
        throw new AppError(409, "This is the shared ClinicTurn WhatsApp number. Use the clinic's own number.");
      }
      const currency = input.currency || defaults.currency;
      const currencySymbol = input.currencySymbol || defaults.currencySymbol;
      const dateFormat = input.dateFormat || defaults.dateFormat;
      const timezone = input.timezone || defaults.timezone;
      const phoneCountryCode = input.phoneCountryCode || defaults.phoneCountryCode;

      const clinicId = randomUUID();
      const ownerId = randomUUID();
      // Every signup starts on a Pro trial; the owner picks the real plan as the last step (choosePlan).
      const plan: ClinicPlan = "pro";
      const trialDays = TRIAL_DAYS;
      const trialEndsAt = new Date(Date.now() + trialDays * 24 * 60 * 60 * 1000).toISOString();

      // Two signups can pick the same free code at once; the unique index catches the loser,
      // which simply takes the next free code.
      for (let attempt = 0; ; attempt += 1) {
        try {
      await transaction(async () => {
        await insertClinic({
          id: clinicId,
          kind: input.kind === "lab" ? "lab" : "clinic",
          slug,
          name: input.clinicName.trim(),
          address: location?.address ?? null,
          addressLine: location?.addressLine ?? null,
          city: location?.city ?? null,
          state: location?.state ?? null,
          pincode: location?.pincode ?? null,
          specialty: input.specialty?.trim() || null,
          phone: normalizedPhone,
          plan,
          // Not bookable / not messaged until the owner proves the email.
          status: "inactive",
          statusReason: AWAITING_EMAIL_REASON,
          subscriptionStatus: "trialing",
          trialEndsAt,
          trialDays,
          planExpiresAt: null,
          billingPeriodMonths: null,
          // Self-serve register: they can verify email and sign in, but the desk stays locked
          // until ClinicTurn admin Approves on Clinics / Labs.
          requiresAdminApproval: true,
          // The plan is the owner's last signup step, after the password: the desk asks for it
          // then. Until they choose, the clinic runs on the Pro trial.
          planChosenAt: null,
          country,
          currency,
          currencySymbol,
          dateFormat,
          timezone,
          phoneCountryCode,
        });

        await insertStaff({
          id: ownerId,
          clinicId,
          role: "owner",
          name: input.ownerName.trim(),
          email,
          passwordHash: hashPassword(randomUUID()),
          passwordSet: false,
        });
      });
          break;
        } catch (error) {
          if (attempt >= 3 || !isDuplicateKey(error) || !(await findClinicBySlug(slug))) throw error;
          slug = await uniqueSlug(slug);
        }
      }

      const clinic = await findClinicById(clinicId);
      if (!clinic) throw new AppError(500, "Clinic creation could not be verified");

      // No email, no clinic: an owner who never gets the code would be locked out of their own
      // email and phone ("already registered"), so undo everything and say what to fix.
      const delivery = await deliverVerification({ kind: "signup", staffId: ownerId, to: email, clinicName: clinic.name });
      if (!delivery.sent) {
        await hardDeleteClinic(clinicId);
        throw new AppError(
          503,
          `We could not send the verification email to ${email}. Check the address for a typo, or try again in a minute. Nothing was saved.`,
          "email_failed",
        );
      }

      // Tell ClinicTurn admin right away, in the admin console inbox: the clinic shows under
      // Clinics → Awaiting approval from this moment.
      await pushAdminInbox({
        clinicId,
        type: "plan",
        title: `New registration: ${clinic.name}`,
        body: `${input.ownerName.trim()} · ${email} · ${normalizedPhone}. Email not verified yet; Approve unlocks once they verify.`,
        href: `/clinics/${clinicId}`,
      });

      return {
        verificationRequired: true as const,
        email,
        clinicName: clinic.name,
        verificationEmailSent: true as const,
        plan: clinic.plan || plan,
        slug: clinic.slug,
        // Lets this browser undo its own unverified signup ("wrong email"), and nobody else's.
        cancelToken: signRegistrationCancel(clinicId, secret),
        ...(delivery.preview ? { devCode: delivery.preview.code } : {}),
      };
    },
    async verifyEmailCode(email: string, code: string) {
      const staff = await findStaffByEmail(email.trim());
      if (!staff) {
        await verifyDecoyPassword(code);
        throw new AppError(400, "That code is not correct.");
      }
      const result = await consumeEmailCode(staff.id, code.replace(/\D/g, ""));
      if (result === "expired") throw new AppError(400, "That code has expired. Send a new one.");
      if (result === "locked") throw new AppError(429, "Too many tries. Send a new code.");
      if (result !== "ok") throw new AppError(400, "That code is not correct.");
      return await this.afterEmailConfirmed(staff);
    },
    async verifyEmail(token: string, password?: string) {
      if (password !== undefined) {
        const problem = clinicPasswordError(password);
        if (problem) throw new AppError(400, problem);
      }
      const staffId = await consumeEmailVerification(token);
      if (!staffId) throw new AppError(400, "This verification link is invalid or has expired");
      const staff = await findStaffById(staffId);
      if (!staff) throw new AppError(400, "This verification link is invalid or has expired");
      if (password !== undefined) {
        if (staff.passwordSet) throw new AppError(409, "This clinic already has a password. Sign in.");
        await this.afterEmailConfirmed(staff);
        return this.finishPassword(staff, password);
      }
      return await this.afterEmailConfirmed(staff);
    },
    async afterEmailConfirmed(staff: StaffRecord) {
      if (staff.clinicId) {
        const clinic = await findClinicById(staff.clinicId);
        if (clinic && clinic.status === "inactive" && clinic.statusReason === AWAITING_EMAIL_REASON) {
          await updateClinic(clinic.id, { status: "active", statusReason: null });
        }
      }
      if (!staff.passwordSet) {
        return {
          passwordRequired: true as const,
          setupToken: signSetupToken(staff.id, secret, staff.tokenVersion),
          email: staff.email,
        };
      }
      return { token: signToken(staff.id, secret, staff.tokenVersion), staff: publicStaff(staff) };
    },
    async setupPassword(setupToken: string, password: string) {
      const problem = clinicPasswordError(password);
      if (problem) throw new AppError(400, problem);
      const payload = readToken(setupToken, secret);
      if (payload.purpose !== "setup") throw new AppError(401, "This setup link is not valid. Send a new verification link.");
      const staff = await findStaffById(payload.staffId);
      if (!staff || (payload.v ?? 0) !== staff.tokenVersion) throw new AppError(401, "Send a new verification link and try again.");
      if (staff.passwordSet) throw new AppError(409, "This clinic already has a password. Sign in.");
      // Once Meta approves booking_otp, the clinic mobile is confirmed too before the account opens.
      const clinic = staff.clinicId ? await findClinicById(staff.clinicId) : undefined;
      if (clinic?.phone && (await signupPhoneRequired()) && !(await signupPhoneVerified(clinic.id, clinic.phone))) {
        throw new AppError(409, "Confirm the clinic mobile with the WhatsApp code first.", "phone_unverified");
      }
      return this.finishPassword(staff, password);
    },
    async finishPassword(staff: StaffRecord, password: string) {
      forgetCachedLogins(staff.id);
      const tokenVersion = await rotatePassword(staff.id, hashPassword(password));
      const latest = await findStaffById(staff.id);
      if (!latest) throw new AppError(401, "Send a new verification link and try again.");
      const clinic = latest.clinicId ? await findClinicById(latest.clinicId) : undefined;
      // A self-serve owner still has to pick the plan; that step sends the right welcome email.
      if (clinic && !clinic.needsPlanChoice) {
        try {
          if (planHasTrial(clinic.plan) && clinic.subscriptionStatus === "trialing") {
            await sendClinicWelcomeEmail({
              clinic,
              ownerName: latest.name,
              ownerEmail: latest.email,
              phone: clinic.phone || "",
              trialEndsAt: clinic.trialEndsAt || new Date(Date.now() + TRIAL_DAYS * 24 * 60 * 60 * 1000).toISOString(),
            });
          } else {
            const appBase = (process.env.CLINIC_APP_URL || "http://localhost:3002").replace(/\/$/, "");
            await sendClinicOpenedEmail({
              to: latest.email,
              clinicName: clinic.name,
              slug: clinic.slug,
              plan: clinic.plan === "enterprise" ? "enterprise" : "starter",
              loginUrl: `${appBase}/login`,
            });
          }
        } catch (err) {
          console.error("[AUTH SERVICE] Could not dispatch the clinic email:", err);
        }
      }
      return { token: signToken(latest.id, secret, tokenVersion), staff: publicStaff(latest) };
    },
    /** Removes a signup that was never verified, for the browser that started it. */
    async cancelRegistration(token: string) {
      const clinicId = readRegistrationCancel(token, secret);
      if (!clinicId) throw new AppError(400, "This signup can no longer be changed. Start again with a new email.");
      return this.deleteUnfinishedClinic(clinicId);
    },
    /**
     * Public email-only abandon is intentionally a no-op.
     * Hard-delete of an unfinished signup must use the emailed `cancelToken`
     * (`cancelRegistration`) — otherwise anyone who knows an invite email could wipe a clinic.
     */
    async abandonPendingRegistration(email: string) {
      await verifyDecoyPassword(email);
      return { ok: true as const };
    },
    async deleteUnfinishedClinic(clinicId: string) {
      const owner = (await listDirectory()).find((row) => row.clinicId === clinicId && row.role === "owner");
      const record = owner ? await findStaffById(owner.id) : undefined;
      if (!record) return { ok: true as const };
      if (record.passwordSet) throw new AppError(409, "This clinic is already set up. Sign in instead.");
      await hardDeleteClinic(clinicId);
      return { ok: true as const };
    },
    /** Lets the signup form say "taken" while the person types, before anything is created. */
    async registerAvailability(input: { slug?: string; phone?: string }) {
      const result: { slug?: { available: boolean; suggestion: string | null }; phone?: { available: boolean } } = {};
      if (input.slug !== undefined) {
        const slug = input.slug.trim().toLowerCase().replace(/[^a-z0-9-]+/g, "-").replace(/^-|-$/g, "");
        const available = slug.length >= 2 && !(await findClinicBySlug(slug));
        let suggestion: string | null = null;
        if (!available && slug.length >= 2) {
          for (let n = 2; n <= 20 && !suggestion; n += 1) {
            if (!(await findClinicBySlug(`${slug}-${n}`))) suggestion = `${slug}-${n}`;
          }
        }
        result.slug = { available, suggestion };
      }
      if (input.phone !== undefined) {
        let available = false;
        try {
          const phone = toE164(input.phone, "IN");
          available = !(await findClinicByPhone(phone)) && !isSharedWhatsAppPhone(phone);
        } catch {
          available = false;
        }
        result.phone = { available };
      }
      return result;
    },
    async registrationStatus(email: string) {
      const staff = await findStaffByEmail(email.trim(), { includeDeleted: true });
      if (!staff) return { state: "new" as const };
      if (staff.deletedAt) return { state: "archived" as const };
      if (staff.passwordSet) return { state: "ready" as const };
      return { state: "pending" as const };
    },
    async resendVerification(email: string) {
      const staff = await findStaffByEmail(email.trim());
      const pending = staff ? await hasPendingEmailVerification(staff.id) : false;
      if (!staff || staff.deletedAt || (staff.passwordSet && !pending)) {
        await verifyDecoyPassword(email);
        return { ok: true as const, sent: false };
      }
      const clinic = staff.clinicId ? await findClinicById(staff.clinicId) : undefined;
      const delivery = await deliverVerification({ kind: "signup", staffId: staff.id, to: staff.email, clinicName: clinic?.name || "your clinic" });
      return {
        ok: true as const,
        sent: delivery.sent,
        // Never mint cancelToken here — unauthenticated callers must not obtain wipe rights.
        // The browser keeps the token from the original register response.
        ...(delivery.preview ? { devCode: delivery.preview.code } : {}),
      };
    },
    async choosePlan(staff: StaffRecord, plan: ClinicPlan) {
      if (staff.role !== "owner") throw new AppError(403, "Only the clinic owner can choose a plan");
      const clinic = await findClinicById(clinicOf(staff));
      if (!clinic) throw new AppError(404, "Clinic not found");
      if (!clinic.needsPlanChoice) return this.settings(staff);
      await assertPlanFitsClinic(clinic, plan);
      // Password is already set before this step — only then do we treat signup as submitted.
      if (!staff.passwordSet) {
        throw new AppError(400, "Choose a password before picking a plan.");
      }
      // Atomic claim: double-tap must not send two ops mails.
      const claimed = await claimPlanChoice(clinic.id);
      if (!claimed) return this.settings(staff);
      const adminUrl = `${(process.env.ADMIN_APP_URL || "http://localhost:3003").replace(/\/$/, "")}/clinics/${clinic.id}`;
      const startsTrial = planHasTrial(plan) && clinic.subscriptionStatus === "trialing";
      // Solo, Starter and Pro all begin with the free trial that started at signup, on their own limits.
      if (startsTrial && clinic.plan !== plan) {
        await updateClinic(clinic.id, { plan, planRequest: null });
        await applyPlanCompliance(clinic.id);
      }
      const opsStatus = startsTrial ? ("trial_started" as const) : ("plan_requested" as const);
      const needsApproval = clinic.requiresAdminApproval === true;
      const planLabel = PLAN_LIMITS[plan].label;
      // The admin console inbox too, so a signup is seen even if the mail is lost.
      await pushAdminInbox({
        clinicId: clinic.id,
        type: "plan",
        title: needsApproval ? `New signup to approve: ${clinic.name}` : `New signup: ${clinic.name}`,
        body: needsApproval
          ? `${staff.name} chose ${planLabel}. The desk stays locked until you press Approve.`
          : `${staff.name} chose ${planLabel}.`,
        href: `/clinics/${clinic.id}`,
      });
      // Ops team and superadmins only: never tell the owner this mail was sent.
      try {
        await Promise.all(
          (await opsRecipients()).map((to) =>
            sendNewClinicSignupOpsEmail({
              to,
              clinicName: clinic.name,
              clinicSlug: clinic.slug,
              clinicId: clinic.id,
              ownerName: staff.name,
              ownerEmail: staff.email,
              phone: clinic.phone || "",
              plan,
              status: opsStatus,
              needsApproval,
              adminUrl,
            }),
          ),
        );
      } catch (err) {
        console.error("[AUTH SERVICE] Could not dispatch ops new-clinic email:", err);
      }
      if (startsTrial) {
        try {
          await sendClinicWelcomeEmail({
            clinic: { ...clinic, plan },
            ownerName: staff.name,
            ownerEmail: staff.email,
            phone: clinic.phone || "",
            trialEndsAt: clinic.trialEndsAt || new Date(Date.now() + TRIAL_DAYS * 24 * 60 * 60 * 1000).toISOString(),
          });
        } catch (err) {
          console.error("[AUTH SERVICE] Could not dispatch trial email:", err);
        }
        return this.settings(staff);
      }
      return this.requestPlanChange(staff, plan, { fromSignup: true });
    },
  };
}

export function publicStaff(staff: StaffRecord) {
  return {
    id: staff.id,
    name: staff.name,
    email: staff.email,
    role: staff.role,
    clinicId: staff.clinicId,
    doctorId: staff.doctorId,
    soloDesk: staff.soloDesk === true,
    // What the menu shows and the API lets through; null for the owner (everything).
    permissions: effectivePermissions(staff),
  };
}

/** Reception logins over the plan's seats (after a downgrade) stop working until the owner removes extras in Team. */
async function assertReceptionSeat(clinic: { id: string; orgId?: string | null; plan?: ClinicPlan | null; kind?: ClinicKind | null }) {
  // Seats count across all branches, and include extra and free seats (read from the stored clinic).
  const stored = (await findClinicById(clinic.id)) ?? clinic;
  const limits = planLimitsFor(stored);
  const seats = (await orgSeatUse({ id: clinic.id, orgId: stored.orgId ?? clinic.orgId ?? null })).reception;
  if (seats > limits.maxReceptionists) {
    throw new AppError(
      403,
      `The ${limits.label} plan includes ${limits.maxReceptionists} reception login${limits.maxReceptionists === 1 ? "" : "s"} across all branches; there are ${seats}. Ask the owner to add an extra reception seat in Settings → Plan, or remove a login in Team.`,
    );
  }
}

/** Collector logins over the lab's seats (after a downgrade) stop working until the owner adds a seat or removes one. */
async function assertCollectorSeat(clinic: { id: string; orgId?: string | null; plan?: ClinicPlan | null; kind?: ClinicKind | null }) {
  const stored = (await findClinicById(clinic.id)) ?? clinic;
  const limits = planLimitsFor(stored);
  const seats = (await orgSeatUse({ id: clinic.id, orgId: stored.orgId ?? clinic.orgId ?? null })).collectors;
  if (seats > limits.maxCollectors) {
    throw new AppError(
      403,
      `The ${limits.label} plan includes ${limits.maxCollectors} collector login${limits.maxCollectors === 1 ? "" : "s"} across all branches; there are ${seats}. Ask the owner to add an extra collector seat in Settings → Plan, or remove a login in Team.`,
    );
  }
}

/** One active doctor and no reception login: that doctor runs the desk too. */
/** A doctor with no reception login who is the clinic's only active doctor also runs the desk. */
export async function runsDeskAlone(clinicId: string) {
  const reception = (await listClinicStaff(clinicId)).some((person) => person.role === "receptionist");
  if (reception) return false;
  return (await listDoctors(clinicId)).filter((doctor) => doctor.isActive).length === 1;
}
