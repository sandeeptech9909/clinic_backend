import { assertOwnWhatsAppLine } from "../../lib/whatsapp-line.ts";
import { needsCall, signupStage } from "../../lib/signup-stage.ts";
import { assertSeatFree } from "../../lib/seat-use.ts";
import { randomUUID } from "node:crypto";
import { isValidUpiVpa } from "../../lib/upi-pay.ts";
import { DENTAL_LAB_TRIAL_DAYS, PLAN_LIMITS, planHasTrial, TRIAL_DAYS, isBillingPeriodMonths, planExpiresAtFromMonths, type BillingPeriodMonths, type ClinicPlan, type ClinicStatus, type StaffRecord, planLimitsFor } from "../../domain.ts";
import { isDuplicateKey, transaction } from "../../db/database.ts";
import { AppError } from "../../lib/errors.ts";
import { AWAITING_EMAIL_REASON } from "../clinic/auth.service.ts";
import { applyPlanCompliance } from "../../lib/plan-compliance.ts";
import { daysUntilPlanEnd, getEffectiveSubscriptionStatus, getTrialDaysRemaining, isTrialExpired } from "../../lib/subscription.ts";
import { hashPassword, temporaryPassword } from "../../lib/password.ts";
import { toE164 } from "../../lib/phone.ts";
import { formatClinicDate, getClinicToday, isValidIsoDate, isValidTimeZone, overlappingShiftDay, timeToMinutes } from "../../lib/dates.ts";
import { countVisitsByClinic, listDoctorBookedFrom } from "../../repositories/appointment.repository.ts";
import type { createDoctorService } from "../clinic/doctor.service.ts";
import { sendDoctorLoginEmail, sendPlanDecisionEmail } from "../email/mail.service.ts";
import { applyPaidPlan, paidPeriodStart } from "../clinic/plan-activation.ts";
import {
  findClinicById,
  findClinicBySlug,
  findClinicByWhatsappPhoneNumberId,
  insertClinic,
  isClinicPhoneTaken,
  listClinics,
  updateClinic,
} from "../../repositories/clinic.repository.ts";
import { deleteLeave, findDoctor, insertDoctor, insertDoctorForStaff, insertLeave, findLeave, listAllDoctors, listDoctors, replaceSchedules, updateDoctor, schedulesAndLeavesFor } from "../../repositories/doctor.repository.ts";
import {
  findDeletedStaffByEmail,
  findStaffByEmail,
  findStaffById,
  insertStaff,
  listClinicStaff,
  listDirectory,
  restoreStaffLogin,
  rotatePassword,
} from "../../repositories/staff.repository.ts";
import { deliverVerification } from "../clinic/verification-mail.ts";
import { pushClinicInbox } from "../inbox.notify.ts";
import { writeAudit } from "../../repositories/audit.repository.ts";
import { startDentalLabProfile } from "../../repositories/dental-lab.repository.ts";
import { clinicLocation, type ClinicLocationInput } from "../../lib/location.ts";
import {
  applyClinicAccessHold,
  hardDeleteClinic,
  hardDeleteDoctor,
  hardDeleteStaff,
  restoreClinic,
  restoreDoctor,
  restoreStaff,
  softDeleteClinic,
  softDeleteDoctor,
  softDeleteStaff,
} from "../../repositories/clinic-lifecycle.repository.ts";

const slugPattern = /^[a-z0-9]+(?:-[a-z0-9]+)*$/;

/** The same day of the month, this many months on (the last day when that month is shorter). */
export function addMonthsIso(from: Date, months: number) {
  const end = new Date(from.getTime());
  const day = end.getUTCDate();
  end.setUTCDate(1);
  end.setUTCMonth(end.getUTCMonth() + months);
  const lastDay = new Date(Date.UTC(end.getUTCFullYear(), end.getUTCMonth() + 1, 0)).getUTCDate();
  end.setUTCDate(Math.min(day, lastDay));
  return end.toISOString();
}

export function requireSuperadmin(staff: StaffRecord) {
  if (staff.role !== "superadmin") throw new AppError(403, "Only a superadmin can do that");
}

/** Support acts for the clinic with the owner's rules, so patients are told exactly as they would be. */
function asOwnerOf(staff: StaffRecord, clinicId: string): StaffRecord {
  return { ...staff, role: "owner", clinicId };
}

export function createAdminClinicService(doctors?: ReturnType<typeof createDoctorService>) {
  return {
    async clinics(staff: StaffRecord) {
      requireSuperadmin(staff);
      return { clinics: await clinicRows() };
    },
    /** Owners, reception and lab collectors across all clinics (doctors have their own list). */
    async staffDirectory(staff: StaffRecord) {
      requireSuperadmin(staff);
      const [people, clinics] = await Promise.all([listDirectory({ includeArchived: true }), listClinics()]);
      const clinicMap = new Map(clinics.map((row) => [row.id, row]));
      const rows = people.flatMap((person) => {
        if (!person.clinicId || (person.role !== "owner" && person.role !== "receptionist" && person.role !== "collector")) return [];
        const clinic = clinicMap.get(person.clinicId);
        if (!clinic) return [];
        return [
          {
            id: person.id,
            name: person.name,
            email: person.email,
            role: person.role as "owner" | "receptionist" | "collector",
            clinicId: clinic.id,
            clinicName: clinic.name,
            clinicSlug: clinic.slug,
            clinicKind: clinic.kind,
            clinicPlan: clinic.plan || "starter",
            passwordSet: person.passwordSet,
            deletedAt: person.deletedAt,
            createdAt: person.createdAt,
          },
        ];
      });
      return { staff: rows };
    },
    async doctors(staff: StaffRecord) {
      requireSuperadmin(staff);
      // A lab's collection counters are not doctors: they stay out of the doctor directory.
      const [allDoctors, clinics] = await Promise.all([
        listAllDoctors({ includeArchived: true }).then((rows) => rows.filter((row) => !row.labCounter)),
        listClinics(),
      ]);
      const clinicMap = new Map(clinics.map((c) => [c.id, c]));
      const hours = await schedulesAndLeavesFor(allDoctors.map((doc) => doc.id));
      const enrichedDoctors = await Promise.all(
        allDoctors.map(async (doc) => {
          const clinic = clinicMap.get(doc.clinicId);
          const schedules = hours.schedules.get(doc.id) ?? [];
          const leaves = hours.leaves.get(doc.id) ?? [];
          return {
            id: doc.id,
            clinicId: doc.clinicId,
            clinicName: clinic?.name ?? "Unknown Clinic",
            clinicKind: clinic?.kind ?? ("clinic" as const),
            createdAt: doc.createdAt ?? null,
            clinicSlug: clinic?.slug ?? "unknown",
            clinicPlan: clinic?.plan ?? "starter",
            clinicCountry: clinic?.country ?? "IN",
            clinicCurrencySymbol: clinic?.currencySymbol ?? "₹",
            name: doc.name,
            specialty: doc.specialty,
            isActive: doc.isActive,
            onDuty: doc.onDuty,
            avgConsultMinutes: doc.avgConsultMinutes ?? 8,
            whatsappPhone: doc.whatsappPhone ?? null,
            qualification: doc.qualification ?? null,
            experienceYears: doc.experienceYears ?? null,
            registrationNumber: doc.registrationNumber ?? null,
            consultationFee: doc.consultationFee ?? null,
            followUpFee: doc.followUpFee ?? null,
            roomNumber: doc.roomNumber ?? null,
            bio: doc.bio ?? null,
            photoUrl: doc.photoUrl ?? null,
            deletedAt: doc.deletedAt,
            schedules,
            leaves,
          };
        }),
      );
      return { doctors: enrichedDoctors };
    },
    async createDoctor(
      staff: StaffRecord,
      clinicId: string,
      input: {
        name: string;
        email?: string | null;
        specialty: string | null;
        avgConsultMinutes: number;
        whatsappPhone?: string | null;
        qualification?: string | null;
        experienceYears?: number | null;
        registrationNumber?: string | null;
        consultationFee?: number | null;
        followUpFee?: number | null;
        roomNumber?: string | null;
        bio?: string | null;
        photoUrl?: string | null;
      },
    ) {
      requireSuperadmin(staff);
      const clinic = await findClinicById(clinicId);
      if (!clinic) throw new AppError(404, "Clinic not found");
      // Same seat rule as the owner: shared by all branches, with extra and free seats.
      await assertSeatFree(clinicId, "doctors");
      const id = randomUUID();
      const phone = input.whatsappPhone?.trim() ? toE164(input.whatsappPhone, clinic.country || "IN") : null;
      const email = input.email?.trim().toLowerCase() || null;

      if (email) {
        if (await findStaffByEmail(email)) {
          throw new AppError(409, "This email already has a ClinicTurn login. Use the doctor's own email.");
        }
        const deletedLogin = await findDeletedStaffByEmail(email);
        if (deletedLogin && (deletedLogin.clinicId !== clinicId || deletedLogin.role !== "doctor")) {
          throw new AppError(409, "This email already has a ClinicTurn login. Use the doctor's own email.");
        }
        const password = temporaryPassword();
        const staffId = deletedLogin?.id ?? randomUUID();
        await transaction(async () => {
          if (deletedLogin) {
            await restoreStaffLogin(staffId, {
              name: input.name.trim(),
              passwordHash: hashPassword(password),
            });
          } else {
            await insertStaff({
              id: staffId,
              clinicId,
              role: "doctor",
              name: input.name.trim(),
              email,
              passwordHash: hashPassword(password),
              passwordSet: true,
            });
          }
          await insertDoctorForStaff({
            id,
            clinicId,
            staffId,
            name: input.name.trim(),
            specialty: input.specialty,
            avgConsultMinutes: input.avgConsultMinutes || 8,
            whatsappPhone: phone,
            qualification: input.qualification?.trim() || null,
            experienceYears: input.experienceYears ?? null,
            registrationNumber: input.registrationNumber?.trim() || null,
            consultationFee: input.consultationFee ?? null,
            followUpFee: input.followUpFee ?? null,
            roomNumber: input.roomNumber?.trim() || null,
            bio: input.bio?.trim() || null,
            photoUrl: input.photoUrl?.trim() || null,
          });
        });
        const loginUrl = `${(process.env.CLINIC_APP_URL || "http://localhost:3002").replace(/\/$/, "")}/login`;
        const passwordSent = await sendDoctorLoginEmail({
          to: email,
          doctorName: input.name.trim(),
          clinicName: clinic.name || "your clinic",
          password,
          loginUrl,
        });
        return { id, loginEmail: email, passwordSent, temporaryPassword: password };
      }

      await insertDoctor({
        id,
        clinicId,
        name: input.name.trim(),
        specialty: input.specialty,
        avgConsultMinutes: input.avgConsultMinutes || 8,
        whatsappPhone: phone,
        qualification: input.qualification?.trim() || null,
        experienceYears: input.experienceYears ?? null,
        registrationNumber: input.registrationNumber?.trim() || null,
        consultationFee: input.consultationFee ?? null,
        followUpFee: input.followUpFee ?? null,
        roomNumber: input.roomNumber?.trim() || null,
        bio: input.bio?.trim() || null,
        photoUrl: input.photoUrl?.trim() || null,
      });
      return { id };
    },
    async saveDoctorSchedule(
      staff: StaffRecord,
      clinicId: string,
      doctorId: string,
      rows: Array<{ weekday: number; startTime: string; endTime: string; maxTokens: number }>,
    ) {
      requireSuperadmin(staff);
      const doctor = await findDoctor(clinicId, doctorId);
      if (!doctor) throw new AppError(404, "Doctor not found in clinic");
      for (const row of rows) {
        if (row.weekday < 0 || row.weekday > 6) throw new AppError(400, "Weekday must be 0 (Sunday) through 6");
        if (row.maxTokens < 1) throw new AppError(400, "Max tokens must be at least 1");
        if (timeToMinutes(row.endTime) <= timeToMinutes(row.startTime)) {
          throw new AppError(400, "A shift must end after it starts");
        }
      }
      // Delete-then-insert must be all or nothing, otherwise a failure leaves the doctor with no schedule.
      if (overlappingShiftDay(rows) !== null) throw new AppError(400, "Two shifts on the same day cannot overlap");
      // The clinic's own rules: inside clinic hours, and booked patients on dropped days are told.
      if (doctors) {
        await doctors.saveSchedule(asOwnerOf(staff, clinicId), doctorId, rows);
        return { ok: true as const };
      }
      await transaction(() => replaceSchedules(doctorId, rows));
      return { ok: true as const };
    },
    async addDoctorLeave(staff: StaffRecord, clinicId: string, doctorId: string, leaveDate: string, reason: string | null) {
      requireSuperadmin(staff);
      const doctor = await findDoctor(clinicId, doctorId);
      if (!doctor) throw new AppError(404, "Doctor not found in clinic");
      if (!isValidIsoDate(leaveDate)) throw new AppError(400, "Enter a valid date");
      // Same as the owner adding it: no past dates, and booked patients get the leave notice.
      if (doctors) {
        await doctors.addLeave(asOwnerOf(staff, clinicId), doctorId, leaveDate, reason);
        const added = await findLeave(doctorId, leaveDate);
        if (!added) throw new AppError(500, "Leave was not saved");
        return { id: added.id };
      }
      const id = await insertLeave(doctorId, leaveDate, reason);
      return { id };
    },
    async deleteDoctorLeave(staff: StaffRecord, clinicId: string, doctorId: string, leaveDate: string) {
      requireSuperadmin(staff);
      const doctor = await findDoctor(clinicId, doctorId);
      if (!doctor) throw new AppError(404, "Doctor not found in clinic");
      if (doctors) {
        await doctors.deleteLeave(asOwnerOf(staff, clinicId), doctorId, leaveDate);
        return { ok: true as const };
      }
      await deleteLeave(doctorId, leaveDate);
      return { ok: true as const };
    },
    async clinic(staff: StaffRecord, clinicId: string) {
      requireSuperadmin(staff);
      // Only this clinic's row, not the whole platform's.
      const clinic = (await clinicRows(clinicId))[0];
      if (!clinic) throw new AppError(404, "Clinic not found");
      const directory = await listDirectory({ includeArchived: true });
      const rawDoctors = await listDoctors(clinicId, { includeArchived: true });
      const hours = await schedulesAndLeavesFor(rawDoctors.map((doctor) => doctor.id));
      const doctors = await Promise.all(
        rawDoctors.map(async (doctor) => {
          const schedules = hours.schedules.get(doctor.id) ?? [];
          const leaves = hours.leaves.get(doctor.id) ?? [];
          return {
            id: doctor.id,
            name: doctor.name,
            specialty: doctor.specialty,
            isActive: doctor.isActive,
            onDuty: doctor.onDuty,
            whatsappPhone: doctor.whatsappPhone ?? null,
            qualification: doctor.qualification ?? null,
            experienceYears: doctor.experienceYears ?? null,
            registrationNumber: doctor.registrationNumber ?? null,
            consultationFee: doctor.consultationFee ?? null,
            followUpFee: doctor.followUpFee ?? null,
            roomNumber: doctor.roomNumber ?? null,
            bio: doctor.bio ?? null,
            photoUrl: doctor.photoUrl ?? null,
            deletedAt: doctor.deletedAt,
            schedules,
            leaves,
          };
        }),
      );
      return {
        clinic,
        staff: directory
          .filter((row) => row.clinicId === clinicId && row.role !== "superadmin")
          .map((row) => ({
            id: row.id,
            name: row.name,
            email: row.email,
            role: row.role as "owner" | "receptionist" | "doctor" | "collector",
            deletedAt: row.deletedAt,
            passwordSet: row.passwordSet,
          })),
        doctors,
      };
    },
    async updateClinic(
      staff: StaffRecord,
      clinicId: string,
      input: {
        name: string;
        address: string | null;
        /** Structured address; when sent it is checked and becomes `address`. */
        location?: ClinicLocationInput;
        phone: string | null;
        turnAlertAhead: number;
        plan?: "solo" | "starter" | "pro" | "enterprise";
        status?: ClinicStatus;
        statusReason?: string | null;
        /** Required when changing plan or renewing — 1 month or 12 months. */
        billingMonths?: BillingPeriodMonths;
        googleMapsUrl?: string | null;
        googleReviewUrl?: string | null;
        operatingHours?: string | null;
        facilities?: string | null;
        emergencyPhone?: string | null;
        whatsappChannelType?: "shared" | "dedicated";
        whatsappPhoneNumberId?: string | null;
        whatsappBusinessAccountId?: string | null;
        whatsappDisplayPhone?: string | null;
        logoUrl?: string | null;
        bannerUrl?: string | null;
        country?: "IN";
        currency?: "INR";
        currencySymbol?: string;
        dateFormat?: "DD/MM/YYYY";
        timezone?: string;
        phoneCountryCode?: string;
      },
    ) {
      requireSuperadmin(staff);
      const existingClinic = await findClinicById(clinicId);
      if (!existingClinic) throw new AppError(404, "Clinic not found");
      if (existingClinic.deletedAt) throw new AppError(409, "Restore this clinic before changing it");
      if (input.turnAlertAhead < 1 || input.turnAlertAhead > 5) throw new AppError(400, "Turn alert must be between 1 and 5");
      if (input.whatsappPhoneNumberId?.trim()) {
        const existing = await findClinicByWhatsappPhoneNumberId(input.whatsappPhoneNumberId.trim());
        if (existing && existing.id !== clinicId) {
          throw new AppError(409, "That WhatsApp Phone Number ID is already assigned to another clinic");
        }
      }
      if (input.timezone !== undefined && !isValidTimeZone(input.timezone)) throw new AppError(400, "Unknown time zone");
      const location = input.location ? clinicLocation(input.location) : null;
      const targetCountry = input.country || existingClinic.country || "IN";
      const phone = input.phone?.trim() ? toE164(input.phone, targetCountry) : null;
      const emergencyPhone = input.emergencyPhone?.trim() ? toE164(input.emergencyPhone, targetCountry) : null;
      const whatsappDisplayPhone = input.whatsappDisplayPhone?.trim() ? toE164(input.whatsappDisplayPhone, targetCountry) : null;
      if (phone && (await isClinicPhoneTaken(phone, clinicId))) {
        throw new AppError(409, "This mobile number already belongs to another ClinicTurn clinic.");
      }
      if (whatsappDisplayPhone && (await isClinicPhoneTaken(whatsappDisplayPhone, clinicId))) {
        throw new AppError(409, "This WhatsApp display number already belongs to another ClinicTurn clinic.");
      }

      // Plan downgrade: force shared WA channel when dedicated is not allowed.
      const nextPlan = input.plan || existingClinic.plan || "starter";
      const planChanged = Boolean(input.plan) && nextPlan !== (existingClinic.plan || "starter");
      const renewing = Boolean(input.billingMonths);
      if ((planChanged || renewing) && (input.billingMonths === undefined || !isBillingPeriodMonths(input.billingMonths))) {
        throw new AppError(400, "Pick a billing period — 1 month or 1 year — when approving or changing a plan.");
      }
      const planLimits = planLimitsFor({ plan: nextPlan, kind: existingClinic.kind });
      let finalWaChannel = input.whatsappChannelType;
      if (!planLimits.allowDedicatedWhatsApp) {
        finalWaChannel = "shared";
      } else {
        assertOwnWhatsAppLine({
          channel: finalWaChannel ?? existingClinic.whatsappChannelType,
          phoneNumberId: input.whatsappPhoneNumberId !== undefined ? input.whatsappPhoneNumberId : existingClinic.whatsappPhoneNumberId,
          businessAccountId:
            input.whatsappBusinessAccountId !== undefined ? input.whatsappBusinessAccountId : existingClinic.whatsappBusinessAccountId,
          displayPhone: input.whatsappDisplayPhone !== undefined ? whatsappDisplayPhone : existingClinic.whatsappDisplayPhone,
        });
      }

      const paidPeriod =
        planChanged || renewing
          ? {
              subscriptionStatus: "active" as const,
              trialEndsAt: null,
              trialDays: 0,
              billingPeriodMonths: input.billingMonths as BillingPeriodMonths,
              // Paying during the free trial keeps the rest of the trial.
              planExpiresAt: planExpiresAtFromMonths(input.billingMonths as BillingPeriodMonths, paidPeriodStart(existingClinic, nextPlan).from),
              planRequest: null as null,
            }
          : {};

      await updateClinic(clinicId, {
        name: input.name.trim(),
        address: location?.address ?? (input.address?.trim() || null),
        ...(location
          ? { addressLine: location.addressLine, city: location.city, state: location.state, pincode: location.pincode }
          : {}),
        phone,
        turnAlertAhead: input.turnAlertAhead,
        plan: input.plan,
        planRequest: planChanged || renewing ? null : existingClinic.planRequest,
        ...paidPeriod,
        status: input.status,
        statusReason: input.statusReason !== undefined ? (input.statusReason?.trim() || null) : undefined,
        // Omitted means "keep"; null or empty means "clear".
        googleMapsUrl: input.googleMapsUrl !== undefined ? input.googleMapsUrl?.trim() || null : undefined,
        googleReviewUrl: !planLimits.allowGoogleReview
          ? null
          : input.googleReviewUrl !== undefined
            ? input.googleReviewUrl?.trim() || null
            : undefined,
        operatingHours: input.operatingHours !== undefined ? input.operatingHours?.trim() || null : undefined,
        facilities: input.facilities !== undefined ? input.facilities?.trim() || null : undefined,
        emergencyPhone: input.emergencyPhone !== undefined ? emergencyPhone : undefined,
        whatsappChannelType: finalWaChannel,
        whatsappPhoneNumberId: !planLimits.allowDedicatedWhatsApp
          ? null
          : input.whatsappPhoneNumberId !== undefined
            ? input.whatsappPhoneNumberId?.trim() || null
            : undefined,
        whatsappBusinessAccountId: !planLimits.allowDedicatedWhatsApp
          ? null
          : input.whatsappBusinessAccountId !== undefined
            ? input.whatsappBusinessAccountId?.trim() || null
            : undefined,
        whatsappDisplayPhone: !planLimits.allowDedicatedWhatsApp
          ? null
          : input.whatsappDisplayPhone !== undefined
            ? whatsappDisplayPhone
            : undefined,
        logoUrl: input.logoUrl !== undefined ? (input.logoUrl?.trim() || null) : undefined,
        bannerUrl: input.bannerUrl !== undefined ? (input.bannerUrl?.trim() || null) : undefined,
        country: input.country,
        currency: input.currency,
        currencySymbol: input.currencySymbol,
        dateFormat: input.dateFormat,
        timezone: input.timezone,
        phoneCountryCode: input.phoneCountryCode,
      });

      // Strip Pro/Enterprise-only setup so the clinic engine matches the new plan.
      await applyPlanCompliance(clinicId);
      if (input.status && input.status !== existingClinic.status) {
        await applyClinicAccessHold(clinicId, input.status, existingClinic.status);
      }

      return this.clinic(staff, clinicId);
    },
    async archiveClinic(actor: StaffRecord, clinicId: string, reason: string) {
      requireSuperadmin(actor);
      const clinic = await findClinicById(clinicId);
      if (!clinic) throw new AppError(404, "Clinic not found");
      await softDeleteClinic(clinicId, reason);
      return this.clinic(actor, clinicId);
    },
    async restoreArchivedClinic(actor: StaffRecord, clinicId: string) {
      requireSuperadmin(actor);
      await restoreClinic(clinicId);
      return this.clinic(actor, clinicId);
    },
    async destroyClinic(actor: StaffRecord, clinicId: string, confirmName: string) {
      requireSuperadmin(actor);
      const clinic = await findClinicById(clinicId);
      if (!clinic) throw new AppError(404, "Clinic not found");
      if (confirmName.trim() !== clinic.name) throw new AppError(400, "Type the clinic name exactly to delete it");
      await hardDeleteClinic(clinicId);
      return { ok: true as const };
    },
    async archiveDoctor(actor: StaffRecord, clinicId: string, doctorId: string) {
      requireSuperadmin(actor);
      await softDeleteDoctor(clinicId, doctorId);
      return { ok: true as const };
    },
    async restoreArchivedDoctor(actor: StaffRecord, clinicId: string, doctorId: string) {
      requireSuperadmin(actor);
      const clinic = await findClinicById(clinicId);
      if (!clinic) throw new AppError(404, "Clinic not found");
      if (clinic.deletedAt) throw new AppError(409, "Restore the clinic first");
      await restoreDoctor(clinicId, doctorId);
      return { ok: true as const };
    },
    async destroyDoctor(actor: StaffRecord, clinicId: string, doctorId: string) {
      requireSuperadmin(actor);
      await hardDeleteDoctor(clinicId, doctorId);
      return { ok: true as const };
    },
    async archiveStaff(actor: StaffRecord, clinicId: string, staffId: string) {
      requireSuperadmin(actor);
      await softDeleteStaff(clinicId, staffId);
      return { ok: true as const };
    },
    async destroyStaff(actor: StaffRecord, clinicId: string, staffId: string) {
      requireSuperadmin(actor);
      await hardDeleteStaff(clinicId, staffId);
      return { ok: true as const };
    },
    async restoreArchivedStaff(actor: StaffRecord, clinicId: string, staffId: string) {
      requireSuperadmin(actor);
      const clinic = await findClinicById(clinicId);
      if (!clinic) throw new AppError(404, "Clinic not found");
      if (clinic.deletedAt) throw new AppError(409, "Restore the clinic first");
      await restoreStaff(clinicId, staffId);
      return { ok: true as const };
    },
    async resetStaffPassword(actor: StaffRecord, clinicId: string, staffId: string) {
      requireSuperadmin(actor);
      const clinic = await findClinicById(clinicId);
      if (!clinic) throw new AppError(404, "Clinic not found");
      if (clinic.deletedAt) throw new AppError(409, "Restore the clinic before resetting a login");
      const target = await findStaffById(staffId);
      if (!target || target.clinicId !== clinicId) throw new AppError(404, "Staff not found");
      if (target.deletedAt) throw new AppError(409, "Restore this staff login before resetting the password");
      if (target.role === "superadmin") throw new AppError(403, "Superadmin passwords are managed separately");
      const password = temporaryPassword();
      await rotatePassword(target.id, hashPassword(password));
      return { id: target.id, email: target.email, password };
    },
    async acceptPlanRequest(staff: StaffRecord, clinicId: string, billingMonths: BillingPeriodMonths) {
      requireSuperadmin(staff);
      const clinic = await findClinicById(clinicId);
      if (!clinic?.planRequest) throw new AppError(400, "This clinic has no plan request");
      if (!isBillingPeriodMonths(billingMonths)) {
        throw new AppError(400, "Pick 1 month or 1 year when approving a plan.");
      }
      const plan = clinic.planRequest.plan;
      const askedBy = clinic.planRequest.requestedByName;
      return this.activatePaidPlan(staff, clinicId, plan, billingMonths, askedBy);
    },
    /** Approve / renew any plan with a paid period — works with or without a clinic plan request. */
    async approvePlan(
      staff: StaffRecord,
      clinicId: string,
      input: { plan: ClinicPlan; billingMonths: BillingPeriodMonths },
    ) {
      requireSuperadmin(staff);
      if (!isBillingPeriodMonths(input.billingMonths)) {
        throw new AppError(400, "Pick 1 month or 1 year when approving a plan.");
      }
      const clinic = await findClinicById(clinicId);
      if (!clinic) throw new AppError(404, "Clinic not found");
      if (clinic.deletedAt) throw new AppError(409, "Restore this clinic before approving a plan");
      const askedBy = clinic.planRequest?.requestedByName || "ClinicTurn admin";
      return this.activatePaidPlan(staff, clinicId, input.plan, input.billingMonths, askedBy);
    },
    /**
     * Opens a self-serve register (or other) clinic / diagnostic lab that was waiting for
     * ClinicTurn admin. Does not change the trial / paid plan — only unlocks the desk.
     */
    async approveAccess(staff: StaffRecord, clinicId: string) {
      requireSuperadmin(staff);
      const clinic = await findClinicById(clinicId);
      if (!clinic) throw new AppError(404, "Clinic not found");
      if (clinic.kind === "dental_lab") throw new AppError(400, "Approve dental labs from Dental labs.");
      if (clinic.deletedAt) throw new AppError(409, "Restore this clinic before approving access.");
      if (!clinic.requiresAdminApproval) return this.clinic(staff, clinicId);
      // Approving would make an unproven signup live (booking page, messages). Wait for the email.
      if (clinic.status === "inactive" && clinic.statusReason === AWAITING_EMAIL_REASON) {
        throw new AppError(
          409,
          "This signup has not verified its email yet. Approve it after the owner enters the email code.",
          "email_not_verified",
        );
      }
      await updateClinic(clinic.id, { requiresAdminApproval: false, status: "active", statusReason: null });
      await writeAudit({
        clinicId: clinic.id,
        actor: staff.id,
        action: "plan.admin_approved",
        entity: "clinic",
        entityId: clinic.id,
        detail: "Desk opened by ClinicTurn admin (registration approval)",
      });
      const owner = (await listDirectory({ includeArchived: true })).find(
        (row) => row.clinicId === clinic.id && row.role === "owner",
      );
      if (owner?.email) {
        await sendPlanDecisionEmail({
          to: owner.email,
          name: owner.name,
          clinicName: clinic.name,
          plan: clinic.kind === "lab" ? "the lab desk (ClinicTurn admin approved access)" : "the clinic desk (ClinicTurn admin approved access)",
          accepted: true,
        }).catch(() => false);
      }
      await pushClinicInbox({
        clinicId: clinic.id,
        type: "plan",
        title: "Access approved",
        body: "ClinicTurn admin approved your account. You can open the desk and finish setup.",
        href: clinic.kind === "lab" ? "/app" : "/app",
      });
      return this.clinic(staff, clinicId);
    },
    async activatePaidPlan(
      staff: StaffRecord,
      clinicId: string,
      plan: ClinicPlan,
      billingMonths: BillingPeriodMonths,
      askedBy: string,
    ) {
      // Its callers check too, but this opens a paid plan, so it must not rely on them.
      requireSuperadmin(staff);
      if (plan === "solo") {
        const target = await findClinicById(clinicId);
        if (target?.kind === "lab" || target?.kind === "dental_lab") throw new AppError(400, "Solo is for a doctor working alone. A lab needs Starter, Pro or Enterprise.");
      }
      await applyPaidPlan(clinicId, plan, billingMonths, askedBy);
      return this.clinic(staff, clinicId);
    },
    async declinePlanRequest(staff: StaffRecord, clinicId: string) {
      requireSuperadmin(staff);
      const clinic = await findClinicById(clinicId);
      if (!clinic?.planRequest) throw new AppError(400, "This clinic has no plan request");
      const asked = clinic.planRequest.plan;
      await updateClinic(clinicId, { planRequest: null });
      const directory = await listDirectory();
      const owner = directory.find((row) => row.clinicId === clinicId && row.role === "owner");
      if (owner?.email) {
        await sendPlanDecisionEmail({
          to: owner.email,
          name: owner.name,
          clinicName: clinic.name,
          plan: asked,
          accepted: false,
        });
      }
      return this.clinic(staff, clinicId);
    },
    async updateDoctor(
      staff: StaffRecord,
      clinicId: string,
      doctorId: string,
      input: {
        name: string;
        specialty: string | null;
        avgConsultMinutes: number;
        isActive: boolean;
        whatsappPhone?: string | null;
        qualification?: string | null;
        experienceYears?: number | null;
        registrationNumber?: string | null;
        consultationFee?: number | null;
        followUpFee?: number | null;
        roomNumber?: string | null;
        bio?: string | null;
        photoUrl?: string | null;
      },
    ) {
      requireSuperadmin(staff);
      const doc = await findDoctor(clinicId, doctorId);
      if (!doc) throw new AppError(404, "Doctor not found");
      // Taking a doctor off the roster would leave their booked patients with no one to see them.
      if (!input.isActive && doc.isActive) {
        const clinicNow = await findClinicById(clinicId);
        const ahead = await listDoctorBookedFrom(doctorId, getClinicToday(clinicNow?.timezone || "Asia/Kolkata"));
        if (ahead.length > 0) {
          const first = formatClinicDate(ahead[0]!.visitDate, clinicNow?.dateFormat, { monthStyle: "short" });
          throw new AppError(
            409,
            `${doc.name} has ${ahead.length} booked visit${ahead.length === 1 ? "" : "s"} from ${first}. Move or cancel them first, or add leave days (which tells the patients).`,
          );
        }
      }
      if (input.isActive && !doc.isActive && !doc.labCounter) await assertSeatFree(clinicId, "doctors");
      await updateDoctor({
        clinicId,
        doctorId,
        name: input.name.trim(),
        specialty: input.specialty?.trim() || null,
        avgConsultMinutes: input.avgConsultMinutes,
        isActive: input.isActive,
        whatsappPhone: input.whatsappPhone?.trim() || null,
        qualification: input.qualification?.trim() || null,
        experienceYears: input.experienceYears ?? null,
        registrationNumber: input.registrationNumber?.trim() || null,
        consultationFee: input.consultationFee ?? null,
        followUpFee: input.followUpFee ?? null,
        roomNumber: input.roomNumber?.trim() || null,
        bio: input.bio?.trim() || null,
        photoUrl: input.photoUrl !== undefined ? (input.photoUrl?.trim() || null) : undefined,
      });
      return { ok: true as const };
    },
    async createStaff(
      staff: StaffRecord,
      clinicId: string,
      input: {
        name: string;
        email: string;
        password: string;
        role: "owner" | "receptionist" | "doctor";
        specialty: string | null;
        whatsappPhone?: string | null;
        qualification?: string | null;
        experienceYears?: number | null;
        registrationNumber?: string | null;
        consultationFee?: number | null;
        followUpFee?: number | null;
        roomNumber?: string | null;
        bio?: string | null;
      },
    ) {
      requireSuperadmin(staff);
      const clinic = await findClinicById(clinicId);
      if (!clinic) throw new AppError(404, "Clinic not found");
      if (input.role === "receptionist") await assertSeatFree(clinicId, "reception");
      if (input.role === "doctor") await assertSeatFree(clinicId, "doctors");
      if (input.password.length < 8) throw new AppError(400, "Password needs at least 8 characters");
      const email = input.email.trim().toLowerCase();
      if (await findStaffByEmail(email)) throw new AppError(409, "That email is already used");
      const staffId = randomUUID();
      try {
        await transaction(async () => {
          let doctorId: string | null = null;
          if (input.role === "doctor") {
            doctorId = randomUUID();
            await insertDoctorForStaff({
              id: doctorId,
              clinicId,
              name: input.name.trim(),
              specialty: input.specialty?.trim() || null,
              avgConsultMinutes: 15,
              isActive: true,
              staffId,
              whatsappPhone: input.whatsappPhone?.trim() || null,
              qualification: input.qualification?.trim() || null,
              experienceYears: input.experienceYears ?? null,
              registrationNumber: input.registrationNumber?.trim() || null,
              consultationFee: input.consultationFee ?? null,
              followUpFee: input.followUpFee ?? null,
              roomNumber: input.roomNumber?.trim() || null,
              bio: input.bio?.trim() || null,
            });
            await replaceSchedules(
              doctorId,
              [1, 2, 3, 4, 5, 6].map((weekday) => ({
                weekday,
                startTime: "09:00",
                endTime: "13:00",
                maxTokens: 25,
              })),
            );
          }
          await insertStaff({
            id: staffId,
            clinicId,
            role: input.role,
            name: input.name.trim(),
            email,
            passwordHash: hashPassword(input.password),
          });
        });
      } catch (error) {
        if (isDuplicateKey(error)) throw new AppError(409, "That email is already used");
        throw error;
      }
      return { id: staffId, email };
    },
    async createClinic(
      staff: StaffRecord,
      input: {
        clinicName: string;
        slug: string;
        address: string | null;
        /** Structured address; when sent it is checked and becomes `address`. */
        location?: ClinicLocationInput;
        phone: string | null;
        plan?: "solo" | "starter" | "pro" | "enterprise";
        /** Required for a paid plan. Omit only to start the free trial (Solo, Starter or Pro). */
        billingMonths?: BillingPeriodMonths;
        startProTrial?: boolean;
        /** A dental lab: plan "pro" under the hood, ₹1,500/month or ₹15,000/year. */
        kind?: "clinic" | "lab" | "dental_lab";
        /** For a dental lab: a 10-day trial, free months given by ClinicTurn, or a paid period. */
        labAccess?: "trial" | "free" | "paid";
        freeMonths?: number;
        gstin?: string | null;
        upiId?: string | null;
        ownerName: string;
        ownerEmail: string;
        googleMapsUrl?: string | null;
        googleReviewUrl?: string | null;
        operatingHours?: string | null;
        facilities?: string | null;
        emergencyPhone?: string | null;
        whatsappChannelType?: "shared" | "dedicated";
        whatsappPhoneNumberId?: string | null;
        whatsappBusinessAccountId?: string | null;
        whatsappDisplayPhone?: string | null;
        logoUrl?: string | null;
        bannerUrl?: string | null;
        country?: "IN";
        currency?: "INR";
        currencySymbol?: string;
        dateFormat?: "DD/MM/YYYY";
        timezone?: string;
        phoneCountryCode?: string;
      },
    ) {
      requireSuperadmin(staff);
      const location = input.location ? clinicLocation(input.location) : null;
      const slug = input.slug.trim().toLowerCase();
      if (!slugPattern.test(slug)) throw new AppError(400, "Clinic code uses lowercase letters, numbers, and hyphens");
      if (await findClinicBySlug(slug)) throw new AppError(409, "That clinic code is already used");
      const email = input.ownerEmail.trim().toLowerCase();
      if (await findStaffByEmail(email)) throw new AppError(409, "That email is already used");
      if (input.whatsappPhoneNumberId?.trim()) {
        const existing = await findClinicByWhatsappPhoneNumberId(input.whatsappPhoneNumberId.trim());
        if (existing) {
          throw new AppError(409, "That WhatsApp Phone Number ID is already assigned to another clinic");
        }
      }
      if ((input.whatsappChannelType || "shared") === "dedicated") {
        assertOwnWhatsAppLine({
          channel: "dedicated",
          phoneNumberId: input.whatsappPhoneNumberId,
          businessAccountId: input.whatsappBusinessAccountId,
          displayPhone: input.whatsappDisplayPhone?.trim() ? toE164(input.whatsappDisplayPhone, input.country || "IN") : null,
        });
      }
      const dentalLab = input.kind === "dental_lab";
      if (input.kind === "lab" && input.plan === "solo") throw new AppError(400, "Solo is for a doctor working alone. Pick Starter, Pro or Enterprise for a lab.");
      const labAccess = dentalLab ? (input.labAccess ?? "trial") : null;
      const plan: ClinicPlan = dentalLab ? "pro" : input.plan || "starter";
      const startProTrial = dentalLab ? labAccess === "trial" : planHasTrial(plan) && (input.startProTrial ?? plan === "pro") && !input.billingMonths;
      const freeMonths = labAccess === "free" ? input.freeMonths : undefined;
      if (labAccess === "free" && (!freeMonths || freeMonths < 1 || freeMonths > 36)) throw new AppError(400, "Give 1 to 36 free months.");
      if (!startProTrial && !freeMonths && (input.billingMonths === undefined || !isBillingPeriodMonths(input.billingMonths))) {
        throw new AppError(400, "Pick 1 month or 1 year for a paid plan, or start the free 2-month trial (Solo, Starter or Pro).");
      }
      const gstin = input.gstin?.trim().toUpperCase() || null;
      if (gstin && !/^[0-9]{2}[A-Z0-9]{13}$/.test(gstin)) throw new AppError(400, "GSTIN is 15 letters and numbers, like 24ABCDE1234F1Z5.");
      const upiId = input.upiId?.trim() || null;
      if (upiId && !isValidUpiVpa(upiId)) throw new AppError(400, "Enter a UPI ID like riyadental@okicici.");
      const trialDays = dentalLab ? DENTAL_LAB_TRIAL_DAYS : TRIAL_DAYS;
      const periodEnd = freeMonths
        ? addMonthsIso(new Date(), freeMonths)
        : input.billingMonths
          ? planExpiresAtFromMonths(input.billingMonths as BillingPeriodMonths)
          : null;
      const clinicId = randomUUID();
      const ownerId = randomUUID();
      const targetCountry = input.country || "IN";
      const phone = input.phone?.trim() ? toE164(input.phone, targetCountry) : null;
      const emergencyPhone = input.emergencyPhone?.trim() ? toE164(input.emergencyPhone, targetCountry) : null;
      const whatsappDisplayPhone = input.whatsappDisplayPhone?.trim() ? toE164(input.whatsappDisplayPhone, targetCountry) : null;
      if (phone && (await isClinicPhoneTaken(phone))) {
        throw new AppError(409, "This mobile number already belongs to another ClinicTurn clinic.");
      }
      if (whatsappDisplayPhone && (await isClinicPhoneTaken(whatsappDisplayPhone))) {
        throw new AppError(409, "This WhatsApp display number already belongs to another ClinicTurn clinic.");
      }
      try {
        await transaction(async () => {
          await insertClinic({
            id: clinicId,
            slug,
            name: input.clinicName.trim(),
            address: location?.address ?? (input.address?.trim() || null),
            ...(location
              ? { addressLine: location.addressLine, city: location.city, state: location.state, pincode: location.pincode }
              : {}),
            phone,
            plan,
            ...(dentalLab ? { kind: "dental_lab" as const, specialty: "Dental lab" } : input.kind === "lab" ? { kind: "lab" as const } : {}),
            ...(startProTrial
              ? { subscriptionStatus: "trialing" as const, trialDays, planExpiresAt: null, billingPeriodMonths: null }
              : {
                  subscriptionStatus: "active" as const,
                  trialDays: 0,
                  trialEndsAt: null,
                  billingPeriodMonths: freeMonths ? null : (input.billingMonths as BillingPeriodMonths),
                  planExpiresAt: periodEnd,
                }),
            // ClinicTurn admin made this account itself, so it is already approved: the desk opens at once.
            requiresAdminApproval: false,
            googleMapsUrl: input.googleMapsUrl?.trim() || null,
            googleReviewUrl: input.googleReviewUrl?.trim() || null,
            operatingHours: input.operatingHours?.trim() || null,
            facilities: input.facilities?.trim() || null,
            emergencyPhone,
            whatsappChannelType: input.whatsappChannelType || "shared",
            whatsappPhoneNumberId: input.whatsappPhoneNumberId?.trim() || null,
            whatsappBusinessAccountId: input.whatsappBusinessAccountId?.trim() || null,
            whatsappDisplayPhone,
            logoUrl: input.logoUrl?.trim() || null,
            bannerUrl: input.bannerUrl?.trim() || null,
            country: input.country,
            currency: input.currency,
            currencySymbol: input.currencySymbol,
            dateFormat: input.dateFormat,
            timezone: input.timezone,
            phoneCountryCode: input.phoneCountryCode,
          });
          if (dentalLab) await startDentalLabProfile(clinicId);
          if (dentalLab && (gstin || upiId)) await updateClinic(clinicId, { gstin, deskUpiVpa: upiId });
          // The owner picks their own password from the invite. Nobody else ever knows it.
          // Doctors are added by the owner from the desk, the same as a self-serve signup.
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
      } catch (error) {
        if (isDuplicateKey(error)) throw new AppError(409, "That clinic or email is already used");
        throw error;
      }
      const delivery = await deliverVerification({
        kind: "invite",
        staffId: ownerId,
        to: email,
        clinicName: input.clinicName.trim(),
        ownerName: input.ownerName.trim(),
        planLabel: dentalLab
          ? startProTrial
            ? `the Dental Lab plan (${DENTAL_LAB_TRIAL_DAYS}-day free trial)`
            : freeMonths
              ? `the Dental Lab plan (${freeMonths} month${freeMonths > 1 ? "s" : ""} free from ClinicTurn)`
              : `the Dental Lab plan (${input.billingMonths === 12 ? "1 year" : "1 month"})`
          : startProTrial
            ? `a 2-month free ${PLAN_LIMITS[plan].label} trial`
            : `${plan[0]!.toUpperCase()}${plan.slice(1)} (${input.billingMonths === 12 ? "1 year" : "1 month"})`,
      });
      if (!delivery.sent) {
        await hardDeleteClinic(clinicId);
        throw new AppError(
          503,
          `The invite email to ${email} could not be sent. Check the address and try again. The clinic was not created.`,
          "email_failed",
        );
      }
      return { clinicId, ownerId, email, inviteSent: true as const, ...(delivery.preview ? { devInviteUrl: delivery.preview.url } : {}) };
    },

    /** A new invite link for an owner who has not chosen a password yet. */
    async resendOwnerInvite(staff: StaffRecord, clinicId: string) {
      requireSuperadmin(staff);
      const clinic = await findClinicById(clinicId);
      if (!clinic || clinic.deletedAt) throw new AppError(404, "Clinic not found");
      const owner = (await listClinicStaff(clinicId)).find((row) => row.role === "owner");
      const record = owner ? await findStaffById(owner.id) : undefined;
      if (!record) throw new AppError(404, "This clinic has no owner login");
      if (record.passwordSet) throw new AppError(409, "The owner already chose a password. They can use Forgot password if needed.");
      const delivery = await deliverVerification({
        kind: "invite",
        staffId: record.id,
        to: record.email,
        clinicName: clinic.name,
        ownerName: record.name,
        planLabel: planHasTrial(clinic.plan) && clinic.subscriptionStatus === "trialing" ? `a 2-month free ${PLAN_LIMITS[clinic.plan || "starter"].label} trial` : `${(clinic.plan || "starter")[0]!.toUpperCase()}${(clinic.plan || "starter").slice(1)}`,
      });
      if (!delivery.sent) throw new AppError(503, `The invite email to ${record.email} could not be sent. Try again in a minute.`, "email_failed");
      return { ok: true as const, email: record.email, ...(delivery.preview ? { devInviteUrl: delivery.preview.url } : {}) };
    },
  };
}

export async function clinicRows(onlyClinicId?: string) {
  const [allClinics, directory, allDoctors, visits] = await Promise.all([
    listClinics(),
    listDirectory({ includeArchived: true }),
    listAllDoctors(),
    countVisitsByClinic(),
  ]);
  const clinics = onlyClinicId ? allClinics.filter((clinic) => clinic.id === onlyClinicId) : allClinics;
  // One read of staff and doctors for every clinic, grouped here, instead of one query per clinic.
  const peopleByClinic = new Map<string, typeof directory>();
  for (const row of directory) {
    if (!row.clinicId) continue;
    peopleByClinic.set(row.clinicId, [...(peopleByClinic.get(row.clinicId) ?? []), row]);
  }
  const doctorsByClinic = new Map<string, typeof allDoctors>();
  for (const doctor of allDoctors) {
    doctorsByClinic.set(doctor.clinicId, [...(doctorsByClinic.get(doctor.clinicId) ?? []), doctor]);
  }
  return Promise.all(
    clinics.map(async (clinic) => {
      const people = peopleByClinic.get(clinic.id) ?? [];
      const livePeople = people.filter((row) => !row.deletedAt);
      const owner = livePeople.find((row) => row.role === "owner") ?? people.find((row) => row.role === "owner");
      const doctors = doctorsByClinic.get(clinic.id) ?? [];
      // How far the signup got, and whether a trial is worth a call (no doctor or no booking).
      const signup = signupStage({
        needsPlanChoice: clinic.needsPlanChoice,
        ownerPasswordSet: owner ? owner.passwordSet : true,
        addressDone: Boolean(clinic.addressLine && clinic.city && clinic.state && clinic.pincode),
        hoursDone: clinic.clinicHoursConfigured || (clinic.clinicWeeklyHours ?? []).length > 0,
        doctorCount: doctors.length,
      });
      const visitCount = visits.get(clinic.id) ?? 0;
      const call = needsCall({ stage: signup.stage, subscriptionStatus: getEffectiveSubscriptionStatus(clinic), createdAt: clinic.createdAt, visitCount });
      return {
        id: clinic.id,
        createdAt: clinic.createdAt ?? null,
        signupStage: signup.stage,
        setupGaps: signup.gaps,
        visitCount,
        needsCall: call.yes,
        needsCallReason: call.reason,
        daysSinceSignup: call.days,
        slug: clinic.slug,
        name: clinic.name,
        address: clinic.address,
        addressLine: clinic.addressLine ?? null,
        city: clinic.city ?? null,
        state: clinic.state ?? null,
        pincode: clinic.pincode ?? null,
        phone: clinic.phone,
        turnAlertAhead: clinic.turnAlertAhead,
        chatRepliesAllowed: clinic.chatRepliesAllowed,
        plan: clinic.plan || "starter",
        status: clinic.status || "active",
        statusReason: clinic.statusReason ?? null,
        googleMapsUrl: clinic.googleMapsUrl ?? null,
        googleReviewUrl: clinic.googleReviewUrl ?? null,
        operatingHours: clinic.operatingHours ?? null,
        clinicWeeklyHours: clinic.clinicWeeklyHours ?? [],
        clinicHolidays: clinic.clinicHolidays ?? [],
        clinicHoursConfigured: clinic.clinicHoursConfigured ?? false,
        facilities: clinic.facilities ?? null,
        emergencyPhone: clinic.emergencyPhone ?? null,
        whatsappChannelType: clinic.whatsappChannelType ?? "shared",
        whatsappPhoneNumberId: clinic.whatsappPhoneNumberId ?? null,
        whatsappBusinessAccountId: clinic.whatsappBusinessAccountId ?? null,
        whatsappDisplayPhone: clinic.whatsappDisplayPhone ?? null,
        logoUrl: clinic.logoUrl ?? null,
        bannerUrl: clinic.bannerUrl ?? null,
        ownerName: owner?.name ?? null,
        ownerEmail: owner?.email ?? null,
        staffCount: livePeople.length,
        // A lab's collection counters are not doctors.
        doctorCount: doctors.filter((row) => !row.labCounter).length,
        kind: clinic.kind,
        country: clinic.country || "IN",
        currency: clinic.currency || "INR",
        currencySymbol: clinic.currencySymbol || "₹",
        dateFormat: clinic.dateFormat || "DD/MM/YYYY",
        timezone: clinic.timezone || "Asia/Kolkata",
        phoneCountryCode: clinic.phoneCountryCode || "+91",
        subscriptionStatus: getEffectiveSubscriptionStatus(clinic),
        trialEndsAt: clinic.trialEndsAt,
        trialDaysRemaining: getTrialDaysRemaining(clinic),
        isTrialExpired: isTrialExpired(clinic),
        planExpiresAt: clinic.planExpiresAt,
        billingPeriodMonths: clinic.billingPeriodMonths,
        planDaysRemaining: (() => {
          const days = daysUntilPlanEnd(clinic);
          return days === null ? null : Math.max(0, days);
        })(),
        planRequest: clinic.planRequest ?? null,
        requiresAdminApproval: clinic.requiresAdminApproval === true,
        deletedAt: clinic.deletedAt,
      };
    }),
  );
}
