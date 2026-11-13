import { randomUUID } from "node:crypto";
import { currentPricing } from "../pricing/pricing.service.ts";
import {
  PLAN_LIMITS,
  TRIAL_DAYS,
  type ClinicAutomation,
  type ClinicPlan,
  type StaffRecord,
} from "../../domain.ts";
import { onlinePaymentAvailable } from "./payment.service.ts";
import { transaction } from "../../db/database.ts";
import { clinicOf } from "../../lib/access.ts";
import { AppError } from "../../lib/errors.ts";
import { hashPassword, verifyDecoyPassword, verifyPasswordAsync } from "../../lib/password.ts";
import { readToken, signSetupToken, signToken } from "../../lib/token.ts";
import { detectCountryFromPhone, getCountryDefaults, toE164 } from "../../lib/phone.ts";
import { isValidTimeZone } from "../../lib/dates.ts";
import { clinicPasswordError } from "../../lib/validation.ts";
import { clinicBookingLink } from "../../lib/booking-link.ts";
import { opsEmail } from "../../lib/ops-email.ts";
import {
  findClinicById,
  findClinicByPhone,
  findClinicBySlug,
  findClinicByWhatsappPhoneNumberId,
  insertClinic,
  isClinicPhoneTaken,
  updateClinic,
} from "../../repositories/clinic.repository.ts";
import { consumeEmailCode, consumeEmailVerification, hasDeliveredPendingVerification, hasPendingEmailVerification, issueEmailVerification, markVerificationDelivered } from "../../repositories/email-verification.repository.ts";
import { consumePasswordReset, issuePasswordReset } from "../../repositories/password-reset.repository.ts";
import { findStaffByEmail, findStaffById, insertStaff, listDirectory, rotatePassword } from "../../repositories/staff.repository.ts";
import { listDoctors } from "../../repositories/doctor.repository.ts";
import { sendClinicOpenedEmail, sendClinicVerifyEmail, sendClinicWelcomeEmail, sendPasswordResetEmail, sendPlanRequestEmail } from "../email/mail.service.ts";
import {
  daysUntilPlanEnd,
  getEffectiveSubscriptionStatus,
  getTrialDaysRemaining,
  isTrialExpired,
  planAccessBlockedMessage,
} from "../../lib/subscription.ts";

/** The platform's shared WhatsApp line routes every clinic's patients, so no clinic may claim it. */
function isSharedWhatsAppPhone(phone: string) {
  const shared = (process.env.WHATSAPP_SHARED_PHONE || "").replace(/\D/g, "");
  return shared.length > 0 && phone.replace(/\D/g, "") === shared;
}

export function createAuthService(secret: string) {
  return {
    async login(email: string, password: string) {
      const staff = await findStaffByEmail(email.trim(), { includeDeleted: true });
      if (!staff) {
        // Keep timing close to a real password check so missing emails are not free.
        await verifyDecoyPassword(password);
        throw new AppError(401, "Email or password is wrong");
      }
      // Check the password before saying anything about the account, so the answers below
      // cannot be used to find out which emails are registered.
      const passwordOk = staff.passwordHash ? await verifyPasswordAsync(password, staff.passwordHash) : false;
      if (!passwordOk) {
        if (!staff.passwordHash) await verifyDecoyPassword(password);
        throw new AppError(401, "Email or password is wrong");
      }
      if (staff.deletedAt) {
        throw new AppError(403, "This login has been removed. Ask ClinicTurn to restore it.");
      }
      if (!staff.passwordSet) {
        throw new AppError(403, "Finish clinic setup. Open the verification link in the clinic email, then choose a password.");
      }
      if (staff.role !== "superadmin" && staff.clinicId) {
        const clinic = await findClinicById(staff.clinicId);
        if (clinic && clinic.status !== "active") {
          const statusWord = clinic.deletedAt ? "archived" : clinic.status === "suspended" ? "suspended" : "inactive";
          const reason = clinic.statusReason ? `: ${clinic.statusReason}` : ". Please contact your administrator.";
          throw new AppError(403, `This clinic account is currently ${statusWord}${reason}`);
        }
        if (clinic && isTrialExpired(clinic)) {
          throw new AppError(403, planAccessBlockedMessage(clinic));
        }
        if (staff.deletedAt) {
          throw new AppError(403, "This login has been removed. Ask ClinicTurn to restore it.");
        }
        if (staff.role === "receptionist" && !PLAN_LIMITS[clinic?.plan || "starter"].allowReceptionistLogins) {
          throw new AppError(403, "Reception logins need Pro or Enterprise. This clinic is on Starter.");
        }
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
      const payload = readToken(token, secret);
      const staff = await findStaffById(payload.staffId);
      if (!staff) throw new AppError(401, "Sign in again");
      if ((payload.v ?? 0) !== staff.tokenVersion) throw new AppError(401, "Sign in again");
      if (payload.purpose === "setup") throw new AppError(401, "Choose a password to finish clinic setup");
      if (staff.deletedAt) throw new AppError(401, "Sign in again");
      // A suspended or deactivated clinic must lose access to tokens it already holds,
      // not only the ability to sign in again.
      if (staff.role !== "superadmin" && staff.clinicId) {
        const clinic = await findClinicById(staff.clinicId);
        if (!clinic || clinic.deletedAt) throw new AppError(401, "Sign in again");
        if (clinic.status !== "active") {
          const statusWord = clinic.status === "suspended" ? "suspended" : "inactive";
          throw new AppError(403, `This clinic account is currently ${statusWord}. Please contact your administrator.`);
        }
        if (isTrialExpired(clinic)) {
          throw new AppError(403, planAccessBlockedMessage(clinic));
        }
        if (staff.role === "receptionist" && !PLAN_LIMITS[clinic.plan || "starter"].allowReceptionistLogins) {
          throw new AppError(403, "Reception logins need Pro or Enterprise. This clinic is on Starter.");
        }
      }
      return staff;
    },
    publicStaff,
    async changePassword(staff: StaffRecord, currentPassword: string, nextPassword: string) {
      if (currentPassword === nextPassword) {
        throw new AppError(400, "Choose a password that is different from the current one");
      }
      const problem = clinicPasswordError(nextPassword);
      if (problem) throw new AppError(400, problem);
      const latest = await findStaffById(staff.id);
      if (!latest) throw new AppError(401, "Sign in again");
      const currentOk = await verifyPasswordAsync(currentPassword, latest.passwordHash);
      if (!currentOk) throw new AppError(401, "Current password is wrong");
      const tokenVersion = await rotatePassword(latest.id, hashPassword(nextPassword));
      return { token: signToken(latest.id, secret, tokenVersion), staff: publicStaff(latest) };
    },
    async requestPasswordReset(email: string) {
      const staff = await findStaffByEmail(email.trim());
      if (!staff) {
        await verifyDecoyPassword(email);
        return { ok: true as const };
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
      const tokenVersion = await rotatePassword(staff.id, hashPassword(nextPassword));
      return { token: signToken(staff.id, secret, tokenVersion), staff: publicStaff(staff) };
    },
    async requestPlanChange(staff: StaffRecord, plan: ClinicPlan) {
      if (staff.role !== "owner") throw new AppError(403, "Only the owner can request a plan change");
      const clinic = await findClinicById(clinicOf(staff));
      if (!clinic) throw new AppError(404, "Clinic not found");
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
      const directory = await listDirectory();
      const adminUrl = (process.env.ADMIN_APP_URL || "http://localhost:3003").replace(/\/$/, "");
      const recipients = new Set<string>([opsEmail()]);
      for (const admin of directory) {
        if (admin.role === "superadmin" && admin.email) recipients.add(admin.email.trim().toLowerCase());
      }
      await Promise.all(
        [...recipients].map((to) =>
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
        name: string;
        address: string | null;
        phone: string | null;
        turnAlertAhead: number;
        googleMapsUrl?: string | null;
        googleReviewUrl?: string | null;
        deskUpiVpa?: string | null;
        operatingHours?: string | null;
        facilities?: string | null;
        emergencyPhone?: string | null;
        whatsappDisplayPhone?: string | null;
        whatsappPhoneNumberId?: string | null;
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
      if (input.turnAlertAhead < 1 || input.turnAlertAhead > 5) {
        throw new AppError(400, "Turn alert must be between 1 and 5");
      }
      const clinicId = clinicOf(staff);
      const existing = await findClinicById(clinicId);
      if (!existing) throw new AppError(404, "Clinic not found");
      const targetCountry = input.country || existing.country || "IN";
      if (input.timezone !== undefined && !isValidTimeZone(input.timezone)) {
        throw new AppError(400, "Unknown time zone");
      }

      const limits = PLAN_LIMITS[existing.plan || "starter"];
      const nextPhone = input.phone?.trim() ? toE164(input.phone, targetCountry) : null;
      if (nextPhone && (await isClinicPhoneTaken(nextPhone, clinicId))) {
        throw new AppError(409, "This mobile number already belongs to another ClinicTurn clinic.");
      }
      if (nextPhone && isSharedWhatsAppPhone(nextPhone)) {
        throw new AppError(409, "This is the shared ClinicTurn WhatsApp number. Use the clinic's own number.");
      }
      const updates: Parameters<typeof updateClinic>[1] = {
        name: input.name.trim(),
        turnAlertAhead: input.turnAlertAhead,
        address: input.address?.trim() || null,
        phone: nextPhone,
      };
      // Optional fields: omitted means "keep what is stored"; null or empty means "clear".
      const text = (value: string | null | undefined) => value?.trim() || null;
      if (input.googleMapsUrl !== undefined) updates.googleMapsUrl = text(input.googleMapsUrl);
      if (input.googleReviewUrl !== undefined) {
        updates.googleReviewUrl = limits.allowGoogleReview ? text(input.googleReviewUrl) : null;
      } else if (!limits.allowGoogleReview) {
        updates.googleReviewUrl = null;
      }
      if (input.deskUpiVpa !== undefined) {
        const vpa = text(input.deskUpiVpa);
        if (vpa && !/^[a-zA-Z0-9.\-_]{2,256}@[a-zA-Z][a-zA-Z0-9.\-]{1,63}$/.test(vpa)) {
          throw new AppError(400, "Enter a valid UPI ID (example: yourclinic@oksbi)");
        }
        updates.deskUpiVpa = limits.allowDeskUpi ? vpa : null;
      } else if (!limits.allowDeskUpi) {
        updates.deskUpiVpa = null;
      }
      if (input.operatingHours !== undefined) updates.operatingHours = text(input.operatingHours);
      if (input.facilities !== undefined) updates.facilities = text(input.facilities);
      if (input.emergencyPhone !== undefined) updates.emergencyPhone = text(input.emergencyPhone);

      if (input.logoUrl !== undefined) updates.logoUrl = text(input.logoUrl);
      if (input.bannerUrl !== undefined) updates.bannerUrl = text(input.bannerUrl);
      if (input.country !== undefined) updates.country = input.country;
      if (input.currency !== undefined) updates.currency = input.currency;
      if (input.currencySymbol !== undefined) updates.currencySymbol = input.currencySymbol;
      if (input.dateFormat !== undefined) updates.dateFormat = input.dateFormat;
      if (input.timezone !== undefined) updates.timezone = input.timezone;
      if (input.phoneCountryCode !== undefined) updates.phoneCountryCode = input.phoneCountryCode;
      if (input.automation !== undefined) updates.automation = { ...existing.automation, ...input.automation };

      // Dedicated WhatsApp trunk only on Pro / Enterprise.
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
          // Inbound messages route by this id, so claiming someone else's line would take their patients.
          if (phoneNumberId) {
            const holder = await findClinicByWhatsappPhoneNumberId(phoneNumberId);
            if ((holder && holder.id !== clinicId) || phoneNumberId === process.env.WHATSAPP_PHONE_NUMBER_ID) {
              throw new AppError(409, "That WhatsApp Phone Number ID is already in use.");
            }
          }
          updates.whatsappPhoneNumberId = phoneNumberId;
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
      const activeDoctorCount = rawDoctors.filter((d) => d.isActive).length;
      const limits = PLAN_LIMITS[clinic.plan || "starter"];
      const pricing = await currentPricing();
      const maxDoctors = limits.maxDoctors;
      const isDowngradedExceeded = activeDoctorCount > maxDoctors;

      const effectiveSubscriptionStatus = getEffectiveSubscriptionStatus(clinic);
      const trialExpired = isTrialExpired(clinic);
      const trialDaysRemaining = getTrialDaysRemaining(clinic);
      const planDaysRemaining = daysUntilPlanEnd(clinic);

      return {
        ...publicStaff(staff),
        clinic: {
          id: clinic.id,
          slug: clinic.slug,
          name: clinic.name,
          address: clinic.address,
          phone: clinic.phone,
          turnAlertAhead: clinic.turnAlertAhead,
          plan: clinic.plan || "starter",
          status: clinic.status || "active",
          statusReason: clinic.statusReason ?? null,
          maxDoctors,
          activeDoctorCount,
          isDowngradedExceeded,
          logoUrl: clinic.logoUrl ?? null,
          bannerUrl: clinic.bannerUrl ?? null,
          bookingLink: clinicBookingLink(clinic),
          whatsappChannelType: clinic.whatsappChannelType ?? "shared",
          // Meta phone-number credentials stay owner-only — reception/doctor sessions don't need them.
          whatsappPhoneNumberId: staff.role === "owner" ? clinic.whatsappPhoneNumberId ?? null : null,
          whatsappBusinessAccountId: staff.role === "owner" ? clinic.whatsappBusinessAccountId ?? null : null,
          whatsappDisplayPhone: clinic.whatsappDisplayPhone ?? null,
          googleMapsUrl: clinic.googleMapsUrl ?? null,
          googleReviewUrl: clinic.googleReviewUrl ?? null,
          deskUpiVpa: clinic.deskUpiVpa ?? null,
          operatingHours: clinic.operatingHours ?? null,
          facilities: clinic.facilities ?? null,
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
          needsPlanChoice: clinic.needsPlanChoice,
          allowDedicatedWhatsApp: limits.allowDedicatedWhatsApp,
          allowTvDisplay: limits.allowTvDisplay,
          allowGoogleReview: limits.allowGoogleReview,
          allowDigitalRx: limits.allowDigitalRx,
          allowDeskUpi: limits.allowDeskUpi,
          allowDeskCard: limits.allowDeskCard,
          allowPrioritySupport: limits.allowPrioritySupport,
          allowStaffInbox: limits.allowStaffInbox,
          allowReceptionistLogins: limits.allowReceptionistLogins,
          monthlyPrice: pricing.plans[clinic.plan || "starter"].monthly,
          planPrices: {
            starter: pricing.plans.starter.monthly,
            pro: pricing.plans.pro.monthly,
            enterprise: pricing.plans.enterprise.monthly,
          },
          planMessages: {
            starter: pricing.plans.starter.messages,
            pro: pricing.plans.pro.messages,
            enterprise: pricing.plans.enterprise.messages,
          },
          lastPaymentAt: clinic.lastPaymentAt,
          lastPaymentPlan: clinic.lastPaymentPlan,
          lastPaymentAmount: clinic.lastPaymentAmount,
          lastPaymentRef: clinic.lastPaymentRef,
          planRequest: clinic.planRequest,
          automation: clinic.automation,
          onlinePaymentAvailable: onlinePaymentAvailable(clinic),
        },
      };
    },
    async registerClinic(input: {
      clinicName: string;
      slug: string;
      ownerName: string;
      ownerEmail: string;
      phone: string;
      specialty?: string | null;
      address?: string | null;
      country?: "IN";
      currency?: "INR";
      currencySymbol?: string;
      dateFormat?: "DD/MM/YYYY";
      timezone?: string;
      phoneCountryCode?: string;
      plan?: ClinicPlan;
    }) {
      const slug = input.slug.trim().toLowerCase().replace(/[^a-z0-9-]+/g, "-").replace(/^-|-$/g, "");
      if (slug.length < 2) {
        throw new AppError(400, "Clinic WhatsApp slug must be at least 2 characters");
      }
      if (await findClinicBySlug(slug)) {
        throw new AppError(409, `The WhatsApp code "${slug}" is already taken. Please choose another.`);
      }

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
      // Self-serve register is always a Pro trial — never trust a client-sent starter/enterprise unlock.
      const plan: ClinicPlan = "pro";
      const trialDays = TRIAL_DAYS;
      const trialEndsAt = new Date(Date.now() + trialDays * 24 * 60 * 60 * 1000).toISOString();

      await transaction(async () => {
        await insertClinic({
          id: clinicId,
          slug,
          name: input.clinicName.trim(),
          address: input.address?.trim() || null,
          phone: normalizedPhone,
          plan,
          status: "active",
          subscriptionStatus: "trialing",
          trialEndsAt,
          trialDays,
          planExpiresAt: null,
          billingPeriodMonths: null,
          planChosenAt: new Date().toISOString(),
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

      const clinic = await findClinicById(clinicId);
      if (!clinic) throw new AppError(500, "Clinic creation could not be verified");

      const issued = await issueEmailVerification(ownerId);
      const appBase = (process.env.CLINIC_APP_URL || "http://localhost:3002").replace(/\/$/, "");
      let verificationEmailSent = false;
      try {
        verificationEmailSent = await sendClinicVerifyEmail({
          to: email,
          clinicName: clinic.name,
          verifyUrl: `${appBase}/verify-email?token=${encodeURIComponent(issued.token)}`,
        });
        if (verificationEmailSent) await markVerificationDelivered(ownerId);
      } catch (err) {
        console.error("[AUTH SERVICE] Could not dispatch verification email:", err);
      }

      return {
        verificationRequired: true as const,
        email,
        clinicName: clinic.name,
        verificationEmailSent,
        plan: clinic.plan || plan,
        slug: clinic.slug,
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
      return this.afterEmailConfirmed(staff);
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
        return this.finishPassword(staff, password);
      }
      return this.afterEmailConfirmed(staff);
    },
    afterEmailConfirmed(staff: StaffRecord) {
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
      return this.finishPassword(staff, password);
    },
    async finishPassword(staff: StaffRecord, password: string) {
      const tokenVersion = await rotatePassword(staff.id, hashPassword(password));
      const latest = await findStaffById(staff.id);
      if (!latest) throw new AppError(401, "Send a new verification link and try again.");
      const clinic = latest.clinicId ? await findClinicById(latest.clinicId) : undefined;
      if (clinic) {
        try {
          if (clinic.plan === "pro" && clinic.subscriptionStatus === "trialing") {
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
      const issued = await issueEmailVerification(staff.id);
      const appBase = (process.env.CLINIC_APP_URL || "http://localhost:3002").replace(/\/$/, "");
      const sent = await sendClinicVerifyEmail({
        to: staff.email,
        clinicName: clinic?.name || "your clinic",
        verifyUrl: `${appBase}/verify-email?token=${encodeURIComponent(issued.token)}`,
      });
      if (sent) await markVerificationDelivered(staff.id);
      return { ok: true as const, sent };
    },
    async choosePlan(staff: StaffRecord, plan: ClinicPlan) {
      if (staff.role !== "owner") throw new AppError(403, "Only the clinic owner can choose a plan");
      const clinic = await findClinicById(clinicOf(staff));
      if (!clinic) throw new AppError(404, "Clinic not found");
      if (!clinic.needsPlanChoice) return this.settings(staff);
      await updateClinic(clinic.id, { planChosenAt: new Date().toISOString() });
      if (plan === "pro") {
        try {
          await sendClinicWelcomeEmail({
            clinic,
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
      return this.requestPlanChange(staff, plan);
    },
  };
}

export function publicStaff(staff: StaffRecord) {
  return {
    id: staff.id,
    name: staff.name,
    role: staff.role,
    clinicId: staff.clinicId,
    doctorId: staff.doctorId,
  };
}
