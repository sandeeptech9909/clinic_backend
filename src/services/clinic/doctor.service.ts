import { transaction } from "../../db/database.ts";
import { PLAN_LIMITS, type StaffRecord } from "../../domain.ts";
import { clinicOf } from "../../lib/access.ts";
import { AppError } from "../../lib/errors.ts";
import { hashPassword, temporaryPassword } from "../../lib/password.ts";
import { formatClinicDate, getClinicToday, isValidIsoDate, overlappingShiftDay, timeToMinutes } from "../../lib/dates.ts";
import { applyPlanCompliance } from "../../lib/plan-compliance.ts";
import { toE164 } from "../../lib/phone.ts";
import { findClinicById } from "../../repositories/clinic.repository.ts";
import {
  findDoctor,
  findDoctorByRegistration,
  insertDoctorForStaff,
  type DoctorRecord,
  insertLeave,
  deleteLeave,
  listDoctors,
  listLeaves,
  listSchedules,
  replaceSchedules,
  softDeleteDoctor,
  updateDoctor,
  enforceDoctorActiveSeats, setDoctorDuty } from "../../repositories/doctor.repository.ts";
import { countOpenAppointmentsForDoctor, listBookedOnDate } from "../../repositories/appointment.repository.ts";
import { writeAudit } from "../../repositories/audit.repository.ts";
import {
  findDeletedStaffByEmail,
  findStaffByEmail,
  insertStaff,
  restoreStaffLogin,
  softDeleteStaff,
} from "../../repositories/staff.repository.ts";
import { sendDoctorLoginEmail } from "../email/mail.service.ts";
import type { NotificationService } from "../whatsapp/notification.service.ts";

export function createDoctorService(notifications: NotificationService) {
  return {
    async list(staff: StaffRecord) {
      const doctors = await listDoctors(clinicOf(staff));
      return Promise.all(
        doctors.map(async (doctor) => ({
          ...present(doctor),
          schedules: await listSchedules(doctor.id),
          leaves: await listLeaves(doctor.id),
        })),
      );
    },

    async create(
      staff: StaffRecord,
      input: {
        name: string;
        email: string;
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
      assertOwner(staff);
      const clinicId = clinicOf(staff);
      const clinic = await findClinicById(clinicId);
      if (clinic?.status && clinic.status !== "active") {
        throw new AppError(403, `Clinic is currently ${clinic.status}. New doctor registration is blocked.`);
      }
      const currentDoctors = await listDoctors(clinicId);
      const plan = clinic?.plan || "starter";
      const limits = PLAN_LIMITS[plan];

      // NOTE: creation counts every doctor, while activation/enforcement count active doctors only.
      // Which one is intended is a business decision, so the existing behaviour is kept.
      if (currentDoctors.length >= limits.maxDoctors) {
        throw new AppError(
          400,
          `Your ${limits.label} plan allows max ${limits.maxDoctors} doctor seat(s). Change the plan in Settings to add more doctors.`,
        );
      }

      if (input.whatsappPhone?.trim() && !limits.allowDedicatedWhatsApp) {
        throw new AppError(400, `Dedicated doctor WhatsApp lines require Pro or Enterprise. Your ${limits.label} plan uses the shared reception line.`);
      }
      const phone = input.whatsappPhone?.trim() ? toE164(input.whatsappPhone, clinic?.country || "IN") : null;
      const email = input.email.trim().toLowerCase();
      const registrationNumber = input.registrationNumber?.trim() || null;
      if (registrationNumber && (await findDoctorByRegistration(clinicId, registrationNumber))) {
        throw new AppError(409, "A doctor with this registration number is already on the roster.");
      }
      if (await findStaffByEmail(email)) {
        throw new AppError(409, "This email already has a ClinicTurn login. Use the doctor's own email.");
      }
      const deletedLogin = await findDeletedStaffByEmail(email);
      if (deletedLogin && (deletedLogin.clinicId !== clinicId || deletedLogin.role !== "doctor")) {
        throw new AppError(409, "This email already has a ClinicTurn login. Use the doctor's own email.");
      }
      const password = temporaryPassword();
      const id = crypto.randomUUID();
      const staffId = deletedLogin?.id ?? crypto.randomUUID();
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
          avgConsultMinutes: input.avgConsultMinutes,
          whatsappPhone: phone,
          qualification: input.qualification?.trim() || null,
          experienceYears: input.experienceYears ?? null,
          registrationNumber,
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
        clinicName: clinic?.name || "your clinic",
        password,
        loginUrl,
      });
      // Always return the one-time password so the owner can share login even if email is delayed.
      return {
        id,
        loginEmail: email,
        passwordSent,
        temporaryPassword: password,
      };
    },

    async enforcePlanSeats(staff: StaffRecord, keepActiveIds: string[]) {
      assertOwner(staff);
      const clinicId = clinicOf(staff);
      const clinic = await findClinicById(clinicId);
      const limits = PLAN_LIMITS[clinic?.plan || "starter"];
      const doctors = await listDoctors(clinicId);
      const uniqueIds = [...new Set(keepActiveIds.map((id) => id.trim()).filter(Boolean))];

      if (uniqueIds.length === 0) {
        throw new AppError(400, "Select at least one doctor to keep active.");
      }
      if (uniqueIds.length > limits.maxDoctors) {
        throw new AppError(
          400,
          `Your ${limits.label} plan allows max ${limits.maxDoctors} active doctor seat(s). Select fewer doctors.`,
        );
      }

      const clinicDoctorIds = new Set(doctors.map((d) => d.id));
      for (const id of uniqueIds) {
        if (!clinicDoctorIds.has(id)) {
          throw new AppError(400, "One or more selected doctors were not found in this clinic.");
        }
      }

      const activeCount = doctors.filter((d) => d.isActive).length;
      if (activeCount <= limits.maxDoctors) {
        throw new AppError(400, "Doctor seats already match your plan. No changes needed.");
      }

      await enforceDoctorActiveSeats(clinicId, uniqueIds);
      // After seats are fixed, shut off plan-gated setup (dedicated WA, review pings, etc.).
      const compliance = await applyPlanCompliance(clinicId);
      return {
        ok: true as const,
        activeCount: uniqueIds.length,
        maxDoctors: limits.maxDoctors,
        plan: clinic?.plan || "starter",
        compliance,
      };
    },

    async update(
      staff: StaffRecord,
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
      assertCanManageDoctor(staff, doctorId);
      const clinicId = clinicOf(staff);
      const existingDoc = await findDoctor(clinicId, doctorId);
      if (!existingDoc) throw new AppError(404, "Doctor not found");
      const clinic = await findClinicById(clinicId);
      const limits = PLAN_LIMITS[clinic?.plan || "starter"];
      if (input.isActive && !existingDoc.isActive) {
        const currentDoctors = await listDoctors(clinicId);
        const activeCount = currentDoctors.filter((d) => d.isActive).length;
        if (activeCount >= limits.maxDoctors) {
          throw new AppError(
            400,
            `Cannot activate doctor: Your ${limits.label} plan permits a maximum of ${limits.maxDoctors} active doctor(s). Currently ${activeCount} are active. Please upgrade your plan or deactivate another doctor first.`,
          );
        }
      }
      if (input.whatsappPhone?.trim() && !limits.allowDedicatedWhatsApp) {
        throw new AppError(400, `Dedicated doctor WhatsApp lines require Pro or Enterprise. Your ${limits.label} plan uses the shared reception line.`);
      }
      const registrationNumber = input.registrationNumber?.trim() || null;
      if (registrationNumber && (await findDoctorByRegistration(clinicId, registrationNumber, { excludeDoctorId: doctorId }))) {
        throw new AppError(409, "A doctor with this registration number is already on the roster.");
      }
      const phone = input.whatsappPhone !== undefined
        ? (input.whatsappPhone?.trim() ? toE164(input.whatsappPhone, clinic?.country || "IN") : null)
        : undefined;
      await updateDoctor({
        clinicId,
        doctorId,
        name: input.name.trim(),
        specialty: input.specialty,
        avgConsultMinutes: input.avgConsultMinutes,
        isActive: input.isActive,
        ...(phone !== undefined ? { whatsappPhone: phone } : {}),
        qualification: input.qualification?.trim() || null,
        experienceYears: input.experienceYears ?? null,
        registrationNumber,
        consultationFee: input.consultationFee ?? null,
        followUpFee: input.followUpFee ?? null,
        roomNumber: input.roomNumber?.trim() || null,
        bio: input.bio?.trim() || null,
        ...(input.photoUrl !== undefined ? { photoUrl: input.photoUrl?.trim() || null } : {}),
      });
      return { ok: true as const };
    },

    async saveSchedule(
      staff: StaffRecord,
      doctorId: string,
      rows: Array<{ weekday: number; startTime: string; endTime: string; maxTokens: number }>,
    ) {
      assertCanManageDoctor(staff, doctorId);
      if (!(await findDoctor(clinicOf(staff), doctorId))) throw new AppError(404, "Doctor not found");
      const clinic = await findClinicById(clinicOf(staff));
      const weekly = Array.isArray(clinic?.clinicWeeklyHours) ? clinic.clinicWeeklyHours : [];
      const dayLabel = ["Sunday", "Monday", "Tuesday", "Wednesday", "Thursday", "Friday", "Saturday"];
      for (const row of rows) {
        if (row.weekday < 0 || row.weekday > 6) throw new AppError(400, "Weekday must be 0 (Sunday) through 6");
        if (row.maxTokens < 1) throw new AppError(400, "Max tokens must be at least 1");
        if (timeToMinutes(row.endTime) <= timeToMinutes(row.startTime)) {
          throw new AppError(400, "A shift must end after it starts");
        }
        const clinicDay = weekly.find((item) => item.weekday === row.weekday);
        if (clinicDay?.closed) {
          throw new AppError(
            400,
            `${dayLabel[row.weekday]}: clinic is closed. Open the day in Settings → Clinic hours, or turn the doctor off that day.`,
          );
        }
        if (clinicDay && !clinicDay.open24Hours) {
          const windows =
            Array.isArray(clinicDay.shifts) && clinicDay.shifts.length > 0
              ? clinicDay.shifts
              : clinicDay.openTime && clinicDay.closeTime
                ? [{ openTime: clinicDay.openTime, closeTime: clinicDay.closeTime }]
                : [];
          if (windows.length > 0) {
            const start = timeToMinutes(row.startTime);
            const end = timeToMinutes(row.endTime);
            const inside = windows.some((shift) => {
              const open = timeToMinutes(shift.openTime);
              const close = timeToMinutes(shift.closeTime);
              return start >= open && end <= close;
            });
            if (!inside) {
              const label = windows.map((shift) => `${shift.openTime}–${shift.closeTime}`).join(", ");
              throw new AppError(
                400,
                `${dayLabel[row.weekday]}: doctor hours must stay inside clinic hours (${label}).`,
              );
            }
          }
        }
      }
      if (overlappingShiftDay(rows) !== null) throw new AppError(400, "Two shifts on the same day cannot overlap");
      await transaction(() => replaceSchedules(doctorId, rows));
      return { ok: true as const };
    },

    /** The doctor goes on or off duty. Off duty, patients cannot book them; visits already booked stay. */
    async setDuty(staff: StaffRecord, doctorId: string, onDuty: boolean) {
      assertCanManageDoctor(staff, doctorId);
      if (!(await setDoctorDuty(clinicOf(staff), doctorId, onDuty))) throw new AppError(404, "Doctor not found");
      return { ok: true as const, onDuty };
    },

    async addLeave(staff: StaffRecord, doctorId: string, leaveDate: string, reason: string | null) {
      assertCanManageDoctor(staff, doctorId);
      const doctor = await findDoctor(clinicOf(staff), doctorId);
      if (!doctor) throw new AppError(404, "Doctor not found");
      if (!isValidIsoDate(leaveDate)) throw new AppError(400, "Enter a valid date");
      const clinic = await findClinicById(clinicOf(staff));
      if (leaveDate < getClinicToday(clinic?.timezone || "Asia/Kolkata")) {
        throw new AppError(400, "Leave cannot start in the past");
      }
      const booked = await listBookedOnDate(doctorId, leaveDate);
      const clinicId = clinicOf(staff);
      await transaction(async () => {
        await insertLeave(doctorId, leaveDate, reason);
        for (const appointment of booked) {
          await notifications.queueTemplate({
            clinicId,
            appointmentId: appointment.id,
            template: "leave_notice",
            to: appointment.patientPhone,
            params: [doctor.name, formatClinicDate(leaveDate, clinic?.dateFormat, { monthStyle: "short" })],
          });
        }
      });
      await notifications.deliverQueued(clinicId);
      const { pushClinicInbox } = await import("../inbox.notify.ts");
      await pushClinicInbox({
        clinicId,
        type: "leave",
        title: `${doctor.name} on leave`,
        body:
          booked.length > 0
            ? `Unavailable on ${leaveDate}. WhatsApp leave notice queued for ${booked.length} booking${booked.length === 1 ? "" : "s"}.`
            : `Unavailable on ${leaveDate}. No bookings needed a WhatsApp leave notice.`,
        href: `/app/doctors/${doctorId}/edit`,
      });
      return { sent: booked.length };
    },

    async deleteLeave(staff: StaffRecord, doctorId: string, leaveDate: string) {
      assertCanManageDoctor(staff, doctorId);
      const doctor = await findDoctor(clinicOf(staff), doctorId);
      if (!doctor) throw new AppError(404, "Doctor not found");
      await deleteLeave(doctorId, leaveDate);
      return { ok: true as const };
    },

    async remove(staff: StaffRecord, doctorId: string) {
      assertOwner(staff);
      const clinicId = clinicOf(staff);
      const doctor = await findDoctor(clinicId, doctorId);
      if (!doctor) throw new AppError(404, "Doctor not found");

      const openVisits = await countOpenAppointmentsForDoctor(doctor.id);
      if (openVisits > 0) {
        throw new AppError(
          400,
          `Finish or cancel ${openVisits} open visit${openVisits === 1 ? "" : "s"} for this doctor before deleting.`,
        );
      }

      const now = new Date().toISOString();
      await transaction(async () => {
        const removed = await softDeleteDoctor(clinicId, doctor.id, now);
        if (!removed) throw new AppError(404, "Doctor not found");
        if (doctor.staffId) await softDeleteStaff(doctor.staffId, now);
      });
      await writeAudit({
        clinicId,
        actor: staff.id,
        action: "delete_doctor",
        entity: "doctor",
        entityId: doctor.id,
      });
      return { ok: true as const };
    },
  };
}

export function presentDoctor(doctor: DoctorRecord) {
  return {
    id: doctor.id,
    name: doctor.name,
    specialty: doctor.specialty,
    avgConsultMinutes: doctor.avgConsultMinutes,
    isActive: doctor.isActive,
    onDuty: doctor.onDuty,
    staffId: doctor.staffId,
    whatsappPhone: doctor.whatsappPhone ?? null,
    qualification: doctor.qualification ?? null,
    experienceYears: doctor.experienceYears ?? null,
    registrationNumber: doctor.registrationNumber ?? null,
    consultationFee: doctor.consultationFee ?? null,
    followUpFee: doctor.followUpFee ?? null,
    roomNumber: doctor.roomNumber ?? null,
    bio: doctor.bio ?? null,
    photoUrl: doctor.photoUrl ?? null,
  };
}

const present = presentDoctor;

export function assertOwner(staff: StaffRecord) {
  if (staff.role !== "owner") throw new AppError(403, "Only the owner can change doctors");
}

/** Owner may manage any doctor; a doctor may manage only their own profile / leave / duty. */
export function assertCanManageDoctor(staff: StaffRecord, doctorId: string) {
  if (staff.role === "owner") return;
  if (staff.role === "doctor" && staff.doctorId === doctorId) return;
  throw new AppError(403, "Only the clinic owner or this doctor can change that profile");
}
