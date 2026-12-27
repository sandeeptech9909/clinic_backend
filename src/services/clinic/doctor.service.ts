import { cachedRead } from "../../lib/sync-cache.ts";
import { assertSeatFree, doctorSeatsHere, orgSeatUse } from "../../lib/seat-use.ts";
import { transaction } from "../../db/database.ts";
import { type StaffRecord, planLimitsFor } from "../../domain.ts";
import { clinicOf } from "../../lib/access.ts";
import { forgetCachedLogins } from "../../lib/login-cache.ts";
import { AppError } from "../../lib/errors.ts";
import { hashPassword, temporaryPassword } from "../../lib/password.ts";
import { clockLabel, formatClinicDate, getClinicToday, isValidIsoDate, overlappingShiftDay, timeToMinutes, weekdayOf } from "../../lib/dates.ts";
import { slotStartMinutes } from "./booking.service.ts";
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
  listDoctorsOfStaff,
  listLeaves,
  listSchedules,
  replaceSchedules,
  softDeleteDoctor,
  updateDoctor,
  enforceDoctorActiveSeats, findLeave, schedulesAndLeavesFor, setDoctorDuty } from "../../repositories/doctor.repository.ts";
import { countActive, countOpenAppointmentsForDoctor, listBookedOnDate, listDoctorBookedFrom } from "../../repositories/appointment.repository.ts";
import { writeAudit } from "../../repositories/audit.repository.ts";
import {
  findDeletedStaffByEmail,
  findStaffByEmail,
  findStaffById,
  insertStaff,
  restoreStaffLogin,
  softDeleteStaff,
} from "../../repositories/staff.repository.ts";
import { sendDoctorLoginEmail } from "../email/mail.service.ts";
import { markDoctorInOnDuty } from "./doctor-attendance.ts";
import type { NotificationService } from "../whatsapp/notification.service.ts";

/** Most days one leave request can mark: about two months. */
export const MAX_LEAVE_DAYS = 60;

/**
 * One person cannot sit in two branches at once: an owner who sees patients in both is told when the
 * hours just saved run into their hours elsewhere. Told, not refused, since they may be mid-change.
 */
async function otherBranchClash(doctorId: string, staffId: string | null, rows: Array<{ weekday: number; startTime: string; endTime: string }>) {
  if (!staffId) return null;
  const days = ["Sunday", "Monday", "Tuesday", "Wednesday", "Thursday", "Friday", "Saturday"];
  for (const other of await listDoctorsOfStaff(staffId)) {
    if (other.id === doctorId || !other.isActive) continue;
    const clash = (await listSchedules(other.id)).find((there) =>
      rows.some((here) => here.weekday === there.weekday && here.startTime < there.endTime && there.startTime < here.endTime),
    );
    if (!clash) continue;
    const branch = await findClinicById(other.clinicId);
    if (!branch || branch.deletedAt || branch.orgFrozen) continue;
    return `${days[clash.weekday]}: ${other.name} is also at ${branch.name} from ${clockLabel(timeToMinutes(clash.startTime))} to ${clockLabel(timeToMinutes(clash.endTime))}. Patients could book both places at the same time.`;
  }
  return null;
}

export function createDoctorService(notifications: NotificationService) {
  return {
    async list(staff: StaffRecord) {
      const clinicId = clinicOf(staff);
      // Every page's sidebar asks for this; it is read from the database only after a change.
      return cachedRead(clinicId, ["doctors"], "doctors", 5 * 60_000, async () => {
        const doctors = await listDoctors(clinicId);
        const { schedules, leaves } = await schedulesAndLeavesFor(doctors.map((doctor) => doctor.id));
        return doctors.map((doctor) => ({
          ...present(doctor),
          schedules: schedules.get(doctor.id) ?? [],
          leaves: leaves.get(doctor.id) ?? [],
        }));
      });
    },

    async create(
      staff: StaffRecord,
      input: {
        name: string;
        /** The doctor's own login email. Not used when `self` is set. */
        email?: string | null;
        /**
         * The owner is this doctor: the doctor row is linked to the owner's own login, so one
         * person runs the doctor screen, the desk and the owner pages without a second email.
         */
        self?: boolean;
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
      // A lab has collection counters (made from its hours) and staff logins, not doctors.
      if (clinic?.kind === "lab") throw new AppError(400, "Labs do not add doctors. Add reception or collector logins in Team.");
      const limits = planLimitsFor(clinic);
      // An active doctor holds a seat; seats are shared by all branches (a lab's counters never count).
      await assertSeatFree(clinicId, "doctors");

      if (input.whatsappPhone?.trim() && !limits.allowDedicatedWhatsApp) {
        throw new AppError(400, `Dedicated doctor WhatsApp lines require Pro or Enterprise. Your ${limits.label} plan uses the shared reception line.`);
      }
      const phone = input.whatsappPhone?.trim() ? toE164(input.whatsappPhone, clinic?.country || "IN") : null;
      const registrationNumber = input.registrationNumber?.trim() || null;
      if (registrationNumber && (await findDoctorByRegistration(clinicId, registrationNumber))) {
        throw new AppError(409, "A doctor with this registration number is already on the roster.");
      }
      const profile = {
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
      };

      if (input.self) {
        // One person, one login: the owner's own login is this doctor's login. Only one per owner,
        // because a login opens exactly one doctor's queue.
        if ((await listDoctors(clinicId)).some((doctor) => doctor.staffId === staff.id)) {
          throw new AppError(409, "You are already on the roster as a doctor.");
        }
        const id = crypto.randomUUID();
        await insertDoctorForStaff({ id, clinicId, staffId: staff.id, ...profile });
        // The owner's next request must already carry this doctor.
        forgetCachedLogins(staff.id);
        await writeAudit({ clinicId, actor: staff.id, action: "add_self_doctor", entity: "doctor", entityId: id });
        return { id, loginEmail: staff.email, passwordSent: false, temporaryPassword: null };
      }

      const email = input.email?.trim().toLowerCase();
      if (!email) throw new AppError(400, "Enter the doctor's email for their login.");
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
        await insertDoctorForStaff({ id, clinicId, staffId, ...profile });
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
      const limits = planLimitsFor(clinic);
      const doctors = await listDoctors(clinicId);
      const uniqueIds = [...new Set(keepActiveIds.map((id) => id.trim()).filter(Boolean))];
      // Seats are shared by all branches: what the other branches use is not free here.
      const seatsHere = clinic ? doctorSeatsHere(limits, await orgSeatUse(clinic), clinicId) : limits.maxDoctors;

      if (uniqueIds.length === 0) {
        throw new AppError(400, "Select at least one doctor to keep active.");
      }
      if (uniqueIds.length > seatsHere) {
        throw new AppError(
          400,
          `Your ${limits.label} plan has ${seatsHere} doctor seat${seatsHere === 1 ? "" : "s"} free for this branch. Select fewer doctors, or add an extra doctor seat in Settings → Plan.`,
        );
      }

      const clinicDoctorIds = new Set(doctors.map((d) => d.id));
      for (const id of uniqueIds) {
        if (!clinicDoctorIds.has(id)) {
          throw new AppError(400, "One or more selected doctors were not found in this clinic.");
        }
      }

      const activeCount = doctors.filter((d) => d.isActive && !d.labCounter).length;
      if (activeCount <= seatsHere) {
        throw new AppError(400, "Doctor seats already match your plan. No changes needed.");
      }

      await enforceDoctorActiveSeats(clinicId, uniqueIds);
      // After seats are fixed, shut off plan-gated setup (dedicated WA, review pings, etc.).
      const compliance = await applyPlanCompliance(clinicId);
      return {
        ok: true as const,
        activeCount: uniqueIds.length,
        maxDoctors: seatsHere,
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
        payoutSharePercent?: number | null;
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
      const limits = planLimitsFor(clinic);
      // Only the owner puts a doctor on or off the roster; a doctor editing their profile keeps
      // whatever the owner chose (otherwise a removed doctor could switch themselves back on).
      const isActive = staff.role === "owner" ? input.isActive : existingDoc.isActive;
      if (isActive && !existingDoc.isActive && !existingDoc.labCounter) await assertSeatFree(clinicId, "doctors");
      if (input.whatsappPhone?.trim() && !limits.allowDedicatedWhatsApp) {
        throw new AppError(400, `Dedicated doctor WhatsApp lines require Pro or Enterprise. Your ${limits.label} plan uses the shared reception line.`);
      }
      // Taking a doctor off the roster would leave their booked patients with no one to see them.
      if (!isActive && existingDoc.isActive) {
        const ahead = await listDoctorBookedFrom(doctorId, getClinicToday(clinic?.timezone || "Asia/Kolkata"));
        if (ahead.length > 0) {
          const first = formatClinicDate(ahead[0]!.visitDate, clinic?.dateFormat, { monthStyle: "short" });
          throw new AppError(
            409,
            `${existingDoc.name} has ${ahead.length} booked visit${ahead.length === 1 ? "" : "s"} from ${first}. Move or cancel them in Appointments (or add leave days, which tells the patients), then take the doctor off the roster.`,
          );
        }
      }
      const registrationNumber = input.registrationNumber?.trim() || null;
      if (registrationNumber && (await findDoctorByRegistration(clinicId, registrationNumber, { excludeDoctorId: doctorId }))) {
        throw new AppError(409, "A doctor with this registration number is already on the roster.");
      }
      if (input.payoutSharePercent !== undefined) {
        if (staff.role !== "owner") {
          throw new AppError(403, "Only the owner can set doctor payout share.");
        }
        const limits = planLimitsFor(clinic);
        if (!limits.allowReportsCsv) {
          throw new AppError(403, "Doctor payout share needs the Enterprise plan.");
        }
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
        isActive,
        ...(phone !== undefined ? { whatsappPhone: phone } : {}),
        qualification: input.qualification?.trim() || null,
        experienceYears: input.experienceYears ?? null,
        registrationNumber,
        consultationFee: input.consultationFee ?? null,
        followUpFee: input.followUpFee ?? null,
        payoutSharePercent:
          input.payoutSharePercent === undefined
            ? undefined
            : input.payoutSharePercent == null
              ? null
              : Math.min(100, Math.max(0, Math.round(Number(input.payoutSharePercent) * 100) / 100)),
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
              const label = windows.map((shift) => `${clockLabel(timeToMinutes(shift.openTime))} – ${clockLabel(timeToMinutes(shift.closeTime))}`).join(", ");
              throw new AppError(
                400,
                `${dayLabel[row.weekday]}: doctor hours must stay inside clinic hours (${label}).`,
              );
            }
          }
        }
      }
      if (overlappingShiftDay(rows) !== null) throw new AppError(400, "Two shifts on the same day cannot overlap");
      const clinicId = clinicOf(staff);
      const doctor = await findDoctor(clinicId, doctorId);
      // Booked visits on a weekday the doctor no longer works: those patients are told, like a leave.
      const workDays = new Set(rows.map((row) => row.weekday));
      const ahead = await listDoctorBookedFrom(doctorId, getClinicToday(clinic?.timezone || "Asia/Kolkata"));
      const stranded: typeof ahead = [];
      // Still a working day, but the booked time now falls outside the new hours (10–2 became 10–12
      // with a 1 PM booking). The doctor is in that day, so the patient is not told "not available":
      // the desk is told, to move the time.
      const offHours: typeof ahead = [];
      for (const visit of ahead) {
        if (await findLeave(doctorId, visit.visitDate)) continue; // told when the leave was added
        if (!workDays.has(weekdayOf(visit.visitDate))) {
          stranded.push(visit);
          continue;
        }
        const start = visit.source === "walkin" ? null : slotStartMinutes(visit.timeSlot);
        if (start === null) continue;
        const inside = rows.some(
          (row) => row.weekday === weekdayOf(visit.visitDate) && start >= timeToMinutes(row.startTime) && start < timeToMinutes(row.endTime),
        );
        if (!inside) offHours.push(visit);
      }
      await transaction(async () => {
        await replaceSchedules(doctorId, rows);
        for (const visit of stranded) {
          await notifications.queueTemplate({
            clinicId,
            appointmentId: visit.id,
            template: "leave_notice",
            to: visit.patientPhone,
            params: [doctor?.name ?? visit.doctorName, formatClinicDate(visit.visitDate, clinic?.dateFormat, { monthStyle: "short" })],
          });
        }
      });
      if (stranded.length > 0) {
        await notifications.deliverQueued(clinicId);
        const { pushClinicInbox } = await import("../inbox.notify.ts");
        await pushClinicInbox({
          clinicId,
          type: "leave",
          title: `${doctor?.name ?? "Doctor"}: hours changed on booked days`,
          body: `${stranded.length} booked patient${stranded.length === 1 ? "" : "s"} on days the doctor no longer works were asked on WhatsApp to pick another day.`,
          href: "/app/appointments",
        });
      }
      if (offHours.length > 0) {
        const { pushClinicInbox } = await import("../inbox.notify.ts");
        const names = offHours
          .slice(0, 5)
          .map((visit) => `${visit.patientName} (${formatClinicDate(visit.visitDate, clinic?.dateFormat, { monthStyle: "short" })}, ${visit.timeSlot})`)
          .join(", ");
        await pushClinicInbox({
          clinicId,
          type: "leave",
          title: `${doctor?.name ?? "Doctor"}: ${offHours.length} booking${offHours.length === 1 ? "" : "s"} now outside hours`,
          body: `Change the time for: ${names}${offHours.length > 5 ? ` and ${offHours.length - 5} more` : ""}.`,
          href: "/app/appointments",
        });
      }
      return {
        ok: true as const,
        patientsTold: stranded.length,
        outsideHours: offHours.length,
        otherBranch: await otherBranchClash(doctorId, doctor?.staffId ?? null, rows),
      };
    },

    /** The doctor goes on or off duty. Off duty, patients cannot book them; visits already booked stay. */
    async setDuty(staff: StaffRecord, doctorId: string, onDuty: boolean) {
      assertCanManageDoctor(staff, doctorId);
      if (!(await setDoctorDuty(clinicOf(staff), doctorId, onDuty))) throw new AppError(404, "Doctor not found");
      // On duty for the first time today is arriving: attendance is marked in too.
      const markedIn = onDuty ? await markDoctorInOnDuty(clinicOf(staff), (await findDoctor(clinicOf(staff), doctorId))?.staffId) : false;
      return { ok: true as const, onDuty, markedIn };
    },

    /**
     * What a leave would touch, before it is saved: the open visits on each picked day and, when today is
     * one of them, the other doctors working today who could take today's patients (with free places).
     */
    async leaveImpact(staff: StaffRecord, doctorId: string, leaveDates: string[]) {
      assertCanManageDoctor(staff, doctorId);
      const clinicId = clinicOf(staff);
      const doctor = await findDoctor(clinicId, doctorId);
      if (!doctor) throw new AppError(404, "Doctor not found");
      const dates = [...new Set(leaveDates)].filter(isValidIsoDate).sort().slice(0, MAX_LEAVE_DAYS);
      const clinic = await findClinicById(clinicId);
      const today = getClinicToday(clinic?.timezone || "Asia/Kolkata");
      const days = await Promise.all(
        dates.map(async (date) => ({
          date,
          visits: (await listBookedOnDate(doctorId, date)).map((visit) => ({
            id: visit.id,
            tokenNo: visit.tokenNo,
            patientName: visit.patientName,
            status: visit.status,
          })),
        })),
      );
      const todayVisits = days.find((day) => day.date === today)?.visits.length ?? 0;
      const takers: Array<{ id: string; name: string; free: number }> = [];
      if (todayVisits > 0) {
        for (const other of await listDoctors(clinicId)) {
          if (other.id === doctorId || !other.isActive) continue;
          const shifts = (await listSchedules(other.id)).filter((row) => row.weekday === weekdayOf(today));
          if (shifts.length === 0 || (await findLeave(other.id, today))) continue;
          const free = shifts.reduce((sum, row) => sum + row.maxTokens, 0) - (await countActive(other.id, today));
          if (free > 0) takers.push({ id: other.id, name: other.name, free });
        }
      }
      return { today, days, takers };
    },

    async addLeave(staff: StaffRecord, doctorId: string, leaveDate: string, reason: string | null) {
      const result = await this.addLeaves(staff, doctorId, [leaveDate], reason);
      return { sent: result.sent };
    },

    /**
     * Leave on several days at once (a week off, a conference). Every date is checked first, so
     * nothing is saved when one is wrong. Days already on leave are skipped. Each booked patient on
     * those days gets one WhatsApp leave notice, and the desk gets one inbox note for the lot.
     */
    async addLeaves(staff: StaffRecord, doctorId: string, leaveDates: string[], reason: string | null) {
      assertCanManageDoctor(staff, doctorId);
      const clinicId = clinicOf(staff);
      const doctor = await findDoctor(clinicId, doctorId);
      if (!doctor) throw new AppError(404, "Doctor not found");
      const dates = [...new Set(leaveDates)].sort();
      if (dates.length === 0) throw new AppError(400, "Pick at least one date");
      if (dates.length > MAX_LEAVE_DAYS) throw new AppError(400, `Mark up to ${MAX_LEAVE_DAYS} days at a time`);
      if (dates.some((date) => !isValidIsoDate(date))) throw new AppError(400, "Enter a valid date");
      const clinic = await findClinicById(clinicId);
      if (dates[0]! < getClinicToday(clinic?.timezone || "Asia/Kolkata")) {
        throw new AppError(400, "Leave cannot start in the past");
      }
      const already = new Set((await listLeaves(doctorId)).map((row) => row.leaveDate.slice(0, 10)));
      const fresh = dates.filter((date) => !already.has(date));
      if (fresh.length === 0) throw new AppError(409, dates.length === 1 ? "That leave date is already saved" : "Leave is already marked on these days");
      const bookedByDay = await Promise.all(fresh.map(async (date) => ({ date, booked: await listBookedOnDate(doctorId, date) })));
      await transaction(async () => {
        for (const { date, booked } of bookedByDay) {
          await insertLeave(doctorId, date, reason);
          for (const appointment of booked) {
            // Already at the clinic (an emergency leave today): the desk moves or sends them home in person.
            if (appointment.status !== "booked") continue;
            await notifications.queueTemplate({
              clinicId,
              appointmentId: appointment.id,
              template: "leave_notice",
              to: appointment.patientPhone,
              params: [doctor.name, formatClinicDate(date, clinic?.dateFormat, { monthStyle: "short" })],
            });
          }
        }
      });
      await notifications.deliverQueued(clinicId);
      const today = getClinicToday(clinic?.timezone || "Asia/Kolkata");
      // Leave today is the doctor gone now: off duty, so nobody books or calls them in.
      if (fresh.includes(today) && doctor.onDuty) await setDoctorDuty(clinicId, doctorId, false);
      const inClinic = (bookedByDay.find((day) => day.date === today)?.booked ?? []).filter((visit) => visit.status !== "booked");
      const sent = bookedByDay.reduce((sum, day) => sum + day.booked.filter((visit) => visit.status === "booked").length, 0);
      const label = (date: string) => formatClinicDate(date, clinic?.dateFormat, { monthStyle: "short" });
      const days = fresh.length === 1 ? label(fresh[0]!) : `${fresh.length} days (${label(fresh[0]!)} to ${label(fresh.at(-1)!)})`;
      const { pushClinicInbox } = await import("../inbox.notify.ts");
      await pushClinicInbox({
        clinicId,
        type: "leave",
        title: `${doctor.name} on leave`,
        body: [
          sent > 0
            ? `Unavailable on ${days}. WhatsApp leave notice queued for ${sent} booking${sent === 1 ? "" : "s"}.`
            : `Unavailable on ${days}. No bookings needed a WhatsApp leave notice.`,
          inClinic.length > 0
            ? `${inClinic.length} patient${inClinic.length === 1 ? " is" : "s are"} already at the clinic: move them to another doctor in the queue, or send them home. ${inClinic
                .map((visit) => `#${visit.tokenNo} ${visit.patientName}`)
                .join(", ")}.`
            : "",
        ]
          .filter(Boolean)
          .join(" "),
        href: inClinic.length > 0 ? "/app/queue" : `/app/doctors/${doctorId}/edit`,
      });
      return { sent, added: fresh.length, skipped: dates.length - fresh.length, inClinic: inClinic.length };
    },

    async deleteLeave(staff: StaffRecord, doctorId: string, leaveDate: string) {
      assertCanManageDoctor(staff, doctorId);
      const doctor = await findDoctor(clinicOf(staff), doctorId);
      if (!doctor) throw new AppError(404, "Doctor not found");
      await deleteLeave(doctorId, leaveDate);
      // These patients were told on WhatsApp to pick another day. There is no approved message for
      // "the doctor is back", so the desk gets the list and calls the ones who have not moved yet.
      const clinicId = clinicOf(staff);
      const clinic = await findClinicById(clinicId);
      if (leaveDate >= getClinicToday(clinic?.timezone || "Asia/Kolkata")) {
        const stillBooked = await listBookedOnDate(doctorId, leaveDate);
        if (stillBooked.length > 0) {
          const { pushClinicInbox } = await import("../inbox.notify.ts");
          const date = formatClinicDate(leaveDate, clinic?.dateFormat, { monthStyle: "short" });
          await pushClinicInbox({
            clinicId,
            type: "leave",
            title: `${doctor.name} is back on ${date}`,
            body: `${stillBooked.length} patient${stillBooked.length === 1 ? " was" : "s were"} told to pick another day. Call to say the visit stands: ${stillBooked
              .map((visit) => `#${visit.tokenNo} ${visit.patientName}`)
              .join(", ")}.`,
            href: "/app/appointments",
          });
        }
      }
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
      // The owner's own doctor row shares the owner's login: removing the doctor keeps the owner.
      const linked = doctor.staffId ? await findStaffById(doctor.staffId) : undefined;
      const removeLogin = Boolean(doctor.staffId) && linked?.role !== "owner";
      await transaction(async () => {
        const removed = await softDeleteDoctor(clinicId, doctor.id, now);
        if (!removed) throw new AppError(404, "Doctor not found");
        if (removeLogin && doctor.staffId) await softDeleteStaff(doctor.staffId, now);
      });
      if (!removeLogin && doctor.staffId) forgetCachedLogins(doctor.staffId);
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
    payoutSharePercent: doctor.payoutSharePercent ?? null,
    labCounter: doctor.labCounter ?? null,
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
