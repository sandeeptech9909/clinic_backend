import { readTogether, transaction } from "../../db/database.ts";
import { recordConsent } from "./patient-privacy.service.ts";
import {
  CONSENT_VERSION,
  isDeskModeAllowed,
  type ApptPriority,
  type PatientVitals,
  type PaymentMode,
  type PaymentStatus,
} from "../../domain.ts";
import { AppError } from "../../lib/errors.ts";
import { assertActiveSubscription } from "../../lib/subscription.ts";
import { addDays, ageFromBirthDate, clockLabel, formatClinicDate, getClinicTimeParts, getClinicToday, isValidIsoDate, timeToMinutes, weekdayOf } from "../../lib/dates.ts";
import { namesLikelySame } from "../../lib/patient-name.ts";
import { toE164 } from "../../lib/phone.ts";
import { createTtlCache } from "../../lib/ttl-cache.ts";
import {
  countActive,
  countActiveByDate,
  findActiveForPatient,
  findAppointment,
  insertAppointment,
  learnedConsultMinutes,
  linkReschedule,
  listDayAppointments,
  markSlotKept,
  nextToken,
  updateStatus,
  updateTimeSlot,
  type AppointmentRecord,
} from "../../repositories/appointment.repository.ts";
import { findClinicById } from "../../repositories/clinic.repository.ts";
import { findLabVisit, setLabVisit } from "../../repositories/lab.repository.ts";
import {
  findDoctor,
  findLeave,
  getDelay, getPause,
  listLeaves,
  listSchedules,
  type DoctorRecord,
} from "../../repositories/doctor.repository.ts";
import { hasTemplate } from "../../repositories/message.repository.ts";
import {
  findPatient,
  findLikelyPatientOnPhone,
  findPatientByPhoneAndName,
  findPatientsByPhone,
  insertPatientOrFindExisting,
  updatePatientDetails,
} from "../../repositories/patient.repository.ts";
import type { NotificationService } from "../whatsapp/notification.service.ts";
import { visitTimeLabel } from "../../whatsapp/template-catalog.ts";

const ACTIVE = new Set(["booked", "arrived", "in_consultation"]);
/** The furthest ahead any visit can be booked or moved to. */
const MAX_DAYS_AHEAD = 180;
/** Days the booking calendars offer: the rest of this month and all of the next. */
export const BOOKING_DAYS_SHOWN = 62;
/** Missed visits can still be moved to a new day; completed/cancelled cannot. */
const RESCHEDULABLE = new Set(["booked", "arrived", "in_consultation", "no_show"]);
const SOURCE_LABEL = { walkin: "Walk-in", whatsapp: "WhatsApp", web: "Desk booking" } as const;

export type BookingInput = {
  clinicId: string;
  doctorId: string;
  visitDate: string;
  name?: string;
  firstName?: string | null;
  lastName?: string | null;
  gender?: "male" | "female" | "other" | null;
  phone: string;
  /** When set, reuse this patient (must match the typed phone) instead of resolving by name. */
  patientId?: string | null;
  /**
   * Desk chose "New person on this number". Skip fuzzy name merge; only an exact nameKey match
   * (true duplicate spelling) reuses a row.
   */
  forceNewPatient?: boolean;
  age?: number | null;
  address?: string | null;
  guardianName?: string | null;
  /** YYYY-MM-DD; when given it decides the age. */
  birthDate?: string | null;
  source: "whatsapp" | "walkin" | "web";
  /** The patient booked themselves on the public booking page (from the clinic's QR). */
  selfBooked?: boolean;
  /** The desk moved this visit (not the patient), so an off-duty doctor does not block it. */
  deskMove?: boolean;
  /** The patient moved their own visit (WhatsApp or the change link), whoever first booked it. */
  byPatient?: boolean;
  /** Booking page: the WhatsApp number was checked with a code (false: the code could not be sent). */
  phoneVerified?: boolean | null;
  /** Booking page: the email the code went to. */
  email?: string | null;
  /** A moved visit keeps where it was first booked. */
  online?: boolean;
  /** A walk-in who does not want WhatsApp messages: no ticket, no alerts. */
  noWhatsApp?: boolean;
  /**
   * The patient booked inside an open WhatsApp chat, and the bot answers with the full visit card.
   * The confirmation template would only repeat it, and cost a credit.
   */
  confirmInChat?: boolean;
  /** "See now": the doctor is with the patient already, so hours, a closed day and the day's limit do not stop it. */
  seeNow?: boolean;
  consent: boolean;
  timeSlot?: string | null;
  priority?: ApptPriority;
  consultationFee?: number | null;
  paymentStatus?: PaymentStatus;
  paymentMode?: PaymentMode | null;
  /** External doctor who sent the patient (OPD). */
  referredBy?: { name: string; phone: string | null } | null;
  vitals?: PatientVitals | null;
};

/** Cancelled, missed, moved, or already seen (early): the booked time is free for someone else. */
function holdsTime(row: AppointmentRecord) {
  return Boolean(row.timeSlot) && !["cancelled", "no_show", "done"].includes(row.status) && !row.rescheduledToDate;
}

async function bookInside(notifications: NotificationService, input: BookingInput) {
  if (!input.consent) throw new AppError(400, "Consent is required before a visit can be saved");

  const clinic = await findClinicById(input.clinicId);
  if (!clinic) throw new AppError(404, "Clinic not found");
  if (clinic.status && clinic.status !== "active") {
    const reason = clinic.statusReason ? ` (${clinic.statusReason})` : "";
    throw new AppError(403, `This clinic is currently ${clinic.status}${reason}. New appointments cannot be booked.`);
  }
  assertActiveSubscription(clinic);
  if (input.paymentStatus === "paid") {
    if (!input.paymentMode) {
      throw new AppError(400, "Choose how the fee was collected (cash, UPI, card, …).");
    }
    if (!isDeskModeAllowed(clinic.plan || "starter", clinic.country || "IN", input.paymentMode)) {
      throw new AppError(403, "That payment mode is not included in this clinic's plan.");
    }
  }

  if (!isValidIsoDate(input.visitDate)) throw new AppError(400, "Choose a valid visit date");
  if (input.visitDate < getClinicToday(clinic.timezone)) throw new AppError(400, "Visits cannot be booked in the past");
  // Follow-ups can be months out; anything further is almost always a mistyped year.
  if (input.visitDate > addDays(getClinicToday(clinic.timezone), MAX_DAYS_AHEAD)) {
    throw new AppError(400, `Bookings open up to ${MAX_DAYS_AHEAD} days ahead. Check the date.`);
  }

  const visitDay = formatClinicDate(input.visitDate, clinic.dateFormat, { monthStyle: "short" });
  // Desk walk-ins ignore clinic closed/holiday — only the doctor's leave + OPD hours matter.
  // Appointments / WhatsApp / self-book still respect clinic closed days.
  if (input.source !== "walkin") {
    const holiday = (clinic.clinicHolidays ?? []).find((row) => row.date === input.visitDate);
    if (holiday?.closed) {
      const label = holiday.label?.trim();
      throw new AppError(
        400,
        label ? `Clinic is closed on ${visitDay} (${label}).` : `Clinic is closed on ${visitDay}.`,
      );
    }
    // No holiday override → weekly closed day means every doctor is off.
    if (!holiday) {
      const weeklyDay = (clinic.clinicWeeklyHours ?? []).find((row) => row.weekday === weekdayOf(input.visitDate));
      if (weeklyDay?.closed) {
        throw new AppError(400, `Clinic is closed on ${visitDay}. No doctor bookings that day.`);
      }
    }
  }

  const phone = toE164(input.phone, clinic.country);
  const nameParts = (input.name ?? "").trim().split(/\s+/).filter(Boolean);
  const computedFirstName = input.firstName?.trim() || nameParts[0] || "";
  const computedLastName = input.lastName?.trim() || nameParts.slice(1).join(" ") || "";
  let name = (input.name?.trim() || `${computedFirstName} ${computedLastName}`.trim()).replace(/\s+/g, " ");
  const birthDate = input.birthDate || null;
  if (birthDate && ageFromBirthDate(birthDate) === null) throw new AppError(400, "Check the date of birth");
  const age = birthDate ? ageFromBirthDate(birthDate) : input.age !== undefined ? input.age : null;
  // Desk picked an existing patient from phone lookup — reuse that id (family numbers stay separate).
  let existingPatient: Awaited<ReturnType<typeof findPatient>> | undefined;
  let formNameMatchesPatient = false;
  if (input.patientId) {
    existingPatient = await findPatient(input.clinicId, input.patientId);
    if (!existingPatient) throw new AppError(404, "Patient not found");
    if (existingPatient.phoneE164 !== phone) {
      throw new AppError(400, "That patient is registered on a different phone number");
    }
    // The booking belongs to the selected patient. A form name that drifted must never rename them.
    formNameMatchesPatient = name.length >= 2 && namesLikelySame(name, existingPatient.name);
    name = existingPatient.name;
  } else if (name.length >= 2) {
    // Exact spelling always reuses (unique index). Fuzzy merge is skipped for "New person".
    existingPatient = await findPatientByPhoneAndName(input.clinicId, phone, name);
    if (!existingPatient && !input.forceNewPatient) {
      existingPatient = await findLikelyPatientOnPhone(input.clinicId, phone, name);
    }
    formNameMatchesPatient = Boolean(existingPatient);
  }
  if (name.length < 2) throw new AppError(400, "Enter the patient name");
  const sameNumber = existingPatient ? [] : await findPatientsByPhone(input.clinicId, phone);
  // Returning minor keeps guardian; a new minor on the same number may reuse a sibling's guardian.
  // Adults never inherit a child's guardian from the shared number.
  const guardianFromHousehold =
    age !== null && age < 18 ? sameNumber.find((patient) => patient.guardianName)?.guardianName : null;
  const guardianName =
    input.guardianName?.trim() || existingPatient?.guardianName || guardianFromHousehold || null;
  if (age !== null && (age < 0 || age > 120)) throw new AppError(400, "Enter a valid age");
  if (age !== null && age < 18 && !guardianName) {
    throw new AppError(400, "A parent or guardian name is required");
  }

  const doctor = await requireDoctor(input.clinicId, input.doctorId);
  if (!doctor.isActive) throw new AppError(400, "That doctor is not available");
  // Patients book themselves only while the doctor is on duty; the desk can still book.
  if (!doctor.onDuty && !input.deskMove && (input.source === "whatsapp" || input.selfBooked || input.byPatient)) {
    throw new AppError(409, `${doctor.name} is not taking bookings right now. Please contact the clinic.`);
  }
  const allSchedules = await listSchedules(doctor.id);
  const daySchedules = allSchedules.filter((row) => row.weekday === weekdayOf(input.visitDate));
  if (daySchedules.length === 0 && !input.seeNow) throw new AppError(400, "The doctor does not work that day");
  if (await findLeave(doctor.id, input.visitDate)) throw new AppError(400, "The doctor is on leave that day");
  const activeCount = await countActive(doctor.id, input.visitDate);
  const totalMaxTokens = daySchedules.reduce((sum, s) => sum + s.maxTokens, 0);
  if (activeCount >= totalMaxTokens && !input.seeNow) {
    throw new AppError(409, "That day is full");
  }

  // Walk-in only during this doctor's OPD windows. After hours end, still allow while
  // waiting/serving tokens remain so the desk can finish the line (doctor stays effectively on).
  if (input.source === "walkin" && !input.seeNow) {
    const now = getClinicTimeParts(clinic.timezone || "Asia/Kolkata");
    if (input.visitDate === now.date) {
      const insideOpd = daySchedules.some(
        (row) => now.minutes >= timeToMinutes(row.startTime) && now.minutes < timeToMinutes(row.endTime),
      );
      if (!insideOpd && activeCount === 0) {
        const starts = daySchedules.map((row) => timeToMinutes(row.startTime));
        const earliest = starts.length > 0 ? Math.min(...starts) : null;
        const beforeOpd = earliest != null && now.minutes < earliest;
        throw new AppError(
          400,
          beforeOpd
            ? `${doctor.name}'s OPD has not started yet. Walk-ins open during OPD hours (or while the queue is still active).`
            : `${doctor.name}'s OPD hours have ended and there is no one left in the queue. Walk-ins resume next OPD.`,
        );
      }
    }
  }

  if (input.timeSlot) {
    const slotRange = parseSlotRange(input.timeSlot);
    if (!slotRange) {
      throw new AppError(400, "Choose a valid appointment time slot.");
    }
    const [slotStart, slotEnd] = slotRange;
    // A time earlier today has passed: it cannot be booked (a walk-in joins the queue instead).
    if (input.source !== "walkin") {
      const clock = getClinicTimeParts(clinic?.timezone || "Asia/Kolkata");
      if (input.visitDate === clock.date && slotStart <= clock.minutes) {
        throw new AppError(400, "That time has already passed today. Please choose a later time.");
      }
    }
    const insideDoctorShift = daySchedules.some((row) => {
      const open = timeToMinutes(row.startTime);
      const close = timeToMinutes(row.endTime);
      return slotStart >= open && slotEnd <= close;
    });
    if (!insideDoctorShift) {
      const windows = daySchedules
        .map((row) => [timeToMinutes(row.startTime), timeToMinutes(row.endTime)] as const)
        .sort((a, b) => a[0] - b[0])
        .map(([open, close]) => `${clockLabel(open)} – ${clockLabel(close)}`)
        .join(", ");
      throw new AppError(
        400,
        windows
          ? `That time is outside ${doctor.name}'s hours (${windows}).`
          : `${doctor.name} has no OPD hours that day.`,
      );
    }
    // Appointments also stay inside clinic open windows (weekly or holiday half-day).
    if (input.source !== "walkin") {
      const clinicWindows = clinicOpenWindowsForDate(clinic, input.visitDate);
      if (clinicWindows === "closed") {
        throw new AppError(400, `Clinic is closed on ${visitDay}.`);
      }
      if (clinicWindows !== "open24" && clinicWindows.length > 0) {
        const insideClinic = clinicWindows.some(
          (window) => slotStart >= window.open && slotEnd <= window.close,
        );
        if (!insideClinic) {
          const label = clinicWindows.map((window) => `${clockLabel(window.open)} – ${clockLabel(window.close)}`).join(", ");
          throw new AppError(400, `That time is outside clinic hours (${label}).`);
        }
      }
    }
    const dayAppts = await listDayAppointments(doctor.id, input.visitDate);
    const existingConflict = dayAppts.find(
      (row) =>
        holdsTime(row) && isSlotConflict(input.timeSlot!, row.timeSlot!),
    );
    if (existingConflict) {
      throw new AppError(
        409,
        `Time ${input.timeSlot} overlaps with an existing booking (${existingConflict.timeSlot} · ${existingConflict.patientName}). Same date and time cannot be assigned.`,
      );
    }
  }

  const now = new Date().toISOString();
  let patientId = existingPatient?.id ?? crypto.randomUUID();
  if (!existingPatient) {
    // Desk / WhatsApp / walk-in may register the patient as part of the booking.
    // Public self-book without a staff session still creates when selfBooked.
    const inserted = await insertPatientOrFindExisting({
      id: patientId,
      clinicId: input.clinicId,
      name,
      firstName: computedFirstName || null,
      lastName: computedLastName || null,
      gender: input.gender ?? null,
      phoneE164: phone,
      age,
      guardianName,
      address: input.address,
      birthDate,
      consentAt: now,
      consentVersion: CONSENT_VERSION,
    });
    if (inserted.created) {
      await recordConsent({
        clinicId: input.clinicId,
        patientId: inserted.patient.id,
        phone,
        event: "given",
        channel: input.source === "whatsapp" ? "whatsapp" : input.source === "walkin" ? "walkin" : "web",
        version: CONSENT_VERSION,
        // On WhatsApp or the booking page the patient agreed themselves; at the desk, staff recorded it.
        actor: input.source === "whatsapp" || input.selfBooked ? "patient" : "desk",
      });
    }
    // Concurrent desk submit may have won the unique index — reuse that row.
    patientId = inserted.patient.id;
    existingPatient = inserted.patient;
    name = inserted.patient.name;
  } else {
    // Keep the stored name; only fill blanks, and only when the form is about this same person.
    const fillName = formNameMatchesPatient;
    await updatePatientDetails(input.clinicId, patientId, {
      firstName: existingPatient.firstName?.trim() ? existingPatient.firstName : fillName ? computedFirstName || null : null,
      lastName: existingPatient.lastName?.trim() ? existingPatient.lastName : fillName ? computedLastName || null : null,
      gender: input.gender ?? existingPatient.gender,
      age: age ?? existingPatient.age,
      // A new birth date replaces the old; none typed keeps the one on file.
      ...(input.patientId && !input.selfBooked && input.address !== undefined ? { address: input.address } : {}),
      ...(birthDate ? { birthDate } : {}),
      // Fill a missing guardian from the form; never overwrite one already on file.
      guardianName: existingPatient.guardianName || input.guardianName?.trim() || null,
    });
  }
  if (await findActiveForPatient(doctor.id, input.visitDate, patientId)) {
    throw new AppError(
      409,
      "This patient already has an open visit with this doctor that day. Finish or cancel it before booking again.",
    );
  }

  const tokenNo = await nextToken(doctor.id, input.visitDate);
  const appointmentId = crypto.randomUUID();
  await insertAppointment({
    id: appointmentId,
    clinicId: input.clinicId,
    doctorId: doctor.id,
    patientId,
    visitDate: input.visitDate,
    tokenNo,
    source: input.source,
    createdAt: now,
    timeSlot: input.timeSlot ?? null,
    priority: input.priority ?? "normal",
    consultationFee: input.consultationFee ?? null,
    paymentStatus: input.paymentStatus ?? "pending",
    paymentMode: input.paymentMode ?? null,
    referredBy: input.referredBy ?? null,
    vitals: input.vitals ?? null,
    online: input.online ?? input.selfBooked === true,
    phoneVerified: input.phoneVerified ?? null,
    email: input.email ?? null,
    noWhatsApp: input.noWhatsApp === true,
  });
  // A walk-in for today is standing at the desk: already at the clinic, so no "head to the clinic"
  // or "your turn" messages (they go only to patients still on their way).
  if (input.source === "walkin" && input.visitDate === getClinicTimeParts(clinic.timezone || "Asia/Kolkata").date) {
    await updateStatus(appointmentId, "arrived", { arrivedAt: new Date().toISOString() }, "booked");
  }
  // Re-check after insert so concurrent bookings inside a transaction cannot both overfill the day.
  if (!input.seeNow && (await countActive(doctor.id, input.visitDate)) > totalMaxTokens) {
    throw new AppError(409, "That day is full");
  }
  await queueTurnAlerts(notifications, input.clinicId, doctor.id, input.visitDate);
  // Seen now: there is no line to follow, so no queue number either.
  if (!input.confirmInChat && !input.noWhatsApp && !input.seeNow) await queueConfirmation(notifications, input.clinicId, appointmentId);
  // Walk-in already lands on the doctor desktop / queue — no inbox noise for desk tokens.
  if (input.source !== "walkin") {
    const { pushClinicInbox } = await import("../inbox.notify.ts");
    await pushClinicInbox({
      clinicId: input.clinicId,
      type: "booking",
      title: "New booking",
      body: `Queue no. ${tokenNo} · ${name} · ${SOURCE_LABEL[input.source]}`,
      href: "/app/queue",
    });
    if (input.visitDate === getClinicToday(clinic.timezone)) {
      const { pushDoctorWaiting } = await import("../inbox.notify.ts");
      await pushDoctorWaiting({
        clinicId: input.clinicId,
        doctorId: doctor.id,
        appointmentId,
        tokenNo,
        patientName: name,
      });
    }
  }
  return appointmentId;
}

export function createBookingService(notifications: NotificationService) {
  return {
    /** `forPatients`: the WhatsApp bot and the QR page, which offer nothing while the doctor is off duty. */
    /**
     * The appointment times a patient can pick on a day: the doctor's shifts cut into slots of the
     * doctor's usual visit length, kept inside the clinic's open hours. Times already booked are
     * marked taken, and on today, times that have passed (or start within 10 minutes) are left out.
     */
    async freeSlots(clinicId: string, doctorId: string, visitDate: string) {
      const doctor = await requireDoctor(clinicId, doctorId);
      const clinic = await findClinicById(clinicId);
      if (!clinic || !isValidIsoDate(visitDate)) return [];
      if (await findLeave(doctor.id, visitDate)) return [];
      const windows = clinicOpenWindowsForDate(clinic, visitDate);
      if (windows === "closed") return [];
      const shifts = (await listSchedules(doctor.id)).filter((row) => row.weekday === weekdayOf(visitDate));
      // Round to 5-minute steps, at least 10 minutes, so patients see 10:00, 10:15, not 10:08.
      const length = Math.max(10, Math.ceil((doctor.avgConsultMinutes || 15) / 5) * 5);
      const now = getClinicTimeParts(clinic.timezone || "Asia/Kolkata");
      const dayRows = await listDayAppointments(doctor.id, visitDate);
      // Today, the next slots belong to the people already waiting: a time is offered only from when
      // the walk-in line is through, so a new booking never jumps ahead of the waiting room.
      let lead = 10;
      if (visitDate === now.date && clinic.kind !== "lab") {
        const [delay, paused] = await Promise.all([getDelay(doctor.id, visitDate), getPause(doctor.id, visitDate)]);
        const clock = doctorClock(clinic.timezone, delay, paused);
        const walkIns = dayRows.filter((row) => row.status === "in_consultation" || row.status === "arrived");
        lead = Math.max(lead, walkInWait(orderedActive(walkIns, clock), clock, doctor.avgConsultMinutes || 15, delay));
      }
      const earliest = visitDate === now.date ? now.minutes + lead : visitDate < now.date ? Number.POSITIVE_INFINITY : 0;
      const taken = dayRows
        .filter((row) => holdsTime(row))
        .map((row) => parseSlotRange(row.timeSlot!))
        .filter((range): range is [number, number] => Boolean(range));
      const slots: Array<{ slot: string; start: string; free: boolean }> = [];
      const seen = new Set<number>();
      for (const shift of shifts.sort((a, b) => a.startTime.localeCompare(b.startTime))) {
        const close = timeToMinutes(shift.endTime);
        for (let start = timeToMinutes(shift.startTime); start + length <= close; start += length) {
          const end = start + length;
          if (start < earliest || seen.has(start)) continue;
          if (windows !== "open24" && windows.length > 0 && !windows.some((w) => start >= w.open && end <= w.close)) continue;
          seen.add(start);
          const busy = taken.some(([a, b]) => Math.max(a, start) < Math.min(b, end));
          slots.push({ slot: `${clockLabel(start)} - ${clockLabel(end)}`, start: clockLabel(start), free: !busy });
        }
      }
      return slots;
    },

    /**
     * A new time on the same day, picked by the patient. Only a free time inside the doctor's hours
     * (and still ahead on today) can be picked; the queue number and everything else stay as they are.
     */
    async changeTime(clinicId: string, appointmentId: string, startMinutes: number) {
      return transaction(async () => {
        const appointment = await findAppointment(clinicId, appointmentId);
        if (!appointment) throw new AppError(404, "Visit not found");
        if (appointment.status !== "booked") {
          throw new AppError(409, appointment.status === "arrived" ? "You are already checked in at the clinic. Please ask the desk to change the time." : "This visit can no longer be changed.");
        }
        if (appointment.rescheduledToDate) throw new AppError(409, "This visit was already moved to another day.");
        const slots = await this.freeSlots(clinicId, appointment.doctorId, appointment.visitDate);
        const target = slots.find((row) => parseSlotRange(row.slot)?.[0] === startMinutes);
        if (!target) throw new AppError(409, "That time is not open any more. Please choose another time.");
        const current = appointment.timeSlot ? parseSlotRange(appointment.timeSlot) : null;
        if (current?.[0] === startMinutes) return { timeSlot: appointment.timeSlot!, changed: false, previous: appointment.timeSlot };
        // "Taken" may only be this visit's own time overlapping the new one.
        if (!target.free) {
          const others = (await listDayAppointments(appointment.doctorId, appointment.visitDate)).filter(
            (row) => row.id !== appointment.id && holdsTime(row) && isSlotConflict(target.slot, row.timeSlot!),
          );
          if (others.length) throw new AppError(409, "That time was just taken. Please choose another time.");
        }
        await updateTimeSlot(appointment.id, target.slot);
        return { timeSlot: target.slot, changed: true, previous: appointment.timeSlot ?? null };
      });
    },

    async getAvailableDays(clinicId: string, doctorId: string, from?: string, options?: { forPatients?: boolean; days?: number }) {
      const doctor = await requireDoctor(clinicId, doctorId);
      if (options?.forPatients && !doctor.onDuty) return [];
      const clinic = await findClinicById(clinicId);
      from = from ?? getClinicToday(clinic?.timezone || "Asia/Kolkata");
      const allSchedules = await listSchedules(doctor.id);
      const schedulesByWeekday = new Map<number, number>();
      for (const s of allSchedules) {
        schedulesByWeekday.set(s.weekday, (schedulesByWeekday.get(s.weekday) ?? 0) + s.maxTokens);
      }
      const days: Array<{ date: string; remaining: number }> = [];
      const now = getClinicTimeParts(clinic?.timezone || "Asia/Kolkata");
      const closedHolidays = new Set(
        (clinic?.clinicHolidays ?? []).filter((row) => row.closed).map((row) => row.date),
      );
      const closedWeekdays = new Set(
        (clinic?.clinicWeeklyHours ?? []).filter((row) => row.closed).map((row) => row.weekday),
      );
      const holidayOpenDates = new Set(
        (clinic?.clinicHolidays ?? []).filter((row) => !row.closed).map((row) => row.date),
      );
      const span = Math.min(MAX_DAYS_AHEAD, Math.max(1, options?.days ?? BOOKING_DAYS_SHOWN));
      // Leaves and bookings for the whole span in two queries, not two per day.
      const leaveDates = new Set((await listLeaves(doctor.id)).map((row) => row.leaveDate));
      const booked = await countActiveByDate(doctor.id, from, addDays(from, span - 1));
      for (let offset = 0; offset < span; offset += 1) {
        const date = addDays(from, offset);
        if (closedHolidays.has(date)) continue;
        // Weekly closed weekday, unless a custom/half-day holiday overrides that date open.
        if (closedWeekdays.has(weekdayOf(date)) && !holidayOpenDates.has(date)) continue;
        const maxTokens = schedulesByWeekday.get(weekdayOf(date));
        if (maxTokens === undefined || leaveDates.has(date)) continue;
        // Today is offered only while one of its shifts has not ended: nobody should book a closed OPD.
        if (date === now.date) {
          const shifts = allSchedules.filter((row) => row.weekday === weekdayOf(date));
          if (shifts.every((row) => timeToMinutes(row.endTime) <= now.minutes)) continue;
          // Half-day / custom holiday: hide today once clinic open windows have all ended.
          if (clinic) {
            const clinicWindows = clinicOpenWindowsForDate(clinic, date);
            if (clinicWindows === "closed") continue;
            if (
              clinicWindows !== "open24" &&
              clinicWindows.length > 0 &&
              clinicWindows.every((window) => window.close <= now.minutes)
            ) {
              continue;
            }
          }
        }
        const remaining = maxTokens - (booked.get(date) ?? 0);
        if (remaining <= 0) continue;
        days.push({ date, remaining });
      }
      return days;
    },

    book(input: BookingInput) {
      return transaction(() => bookInside(notifications, input));
    },

    async bookAndNotify(input: BookingInput) {
      const appointmentId = await this.book(input);
      await notifications.deliverQueued(input.clinicId);
      const appointment = await findAppointment(input.clinicId, appointmentId);
      if (!appointment) throw new AppError(500, "Visit was saved but could not be loaded");
      return appointment;
    },

    /**
     * `onlyDoctorId` limits a doctor account to its own queue. `notifyPatient` is for a cancel made by the
     * clinic: a patient who cancelled on WhatsApp already got the bot's reply.
     */
    cancel(clinicId: string, appointmentId: string, onlyDoctorId?: string, options?: { notifyPatient?: boolean }) {
      return transaction(async () => {
        const appointment = await requireActive(clinicId, appointmentId, onlyDoctorId);
        const changed = await updateStatus(
          appointment.id,
          "cancelled",
          { completedAt: new Date().toISOString() },
          appointment.status,
        );
        if (!changed) throw new AppError(409, "This visit was just updated by someone else. Refresh and try again.");
        const clinic = await findClinicById(clinicId);
        // A walk-in is standing at the desk, and a past visit needs no notice.
        if (
          options?.notifyPatient &&
          clinic &&
          appointment.source !== "walkin" &&
          appointment.patientPhone &&
          appointment.visitDate >= getClinicToday(clinic.timezone)
        ) {
          const day = formatClinicDate(appointment.visitDate, clinic.dateFormat, { monthStyle: "short" });
          // A lab's patient hears it from the lab, not "your visit with Lab visit".
          await notifications.queueTemplate(
            clinic.kind === "lab"
              ? { clinicId, appointmentId: appointment.id, template: "lab_cancelled", to: appointment.patientPhone, params: [appointment.patientName.split(" ")[0] ?? appointment.patientName, clinic.name, day] }
              : { clinicId, appointmentId: appointment.id, template: "booking_cancelled", to: appointment.patientPhone, params: [appointment.patientName, appointment.doctorName, day] },
          );
        }
        return queueTurnAlerts(notifications, clinicId, appointment.doctorId, appointment.visitDate);
      });
    },

    reschedule(
      clinicId: string,
      appointmentId: string,
      visitDate: string,
      onlyDoctorId?: string,
      timeSlot?: string | null,
      options?: { confirmInChat?: boolean; byDesk?: boolean },
    ) {
      return transaction(async () => {
        const appointment = await requireReschedulable(clinicId, appointmentId, onlyDoctorId);
        if (!isValidIsoDate(visitDate)) throw new AppError(400, "Choose a valid visit date");
        const clinic = await findClinicById(clinicId);
        const today = getClinicToday(clinic?.timezone || "Asia/Kolkata");
        if (visitDate < today) throw new AppError(400, "Visits cannot be moved to a past date");

        // Close the old row first so the same patient can take a fresh token on the new day.
        const changed = await updateStatus(
          appointment.id,
          "cancelled",
          { completedAt: new Date().toISOString() },
          appointment.status,
        );
        if (!changed) throw new AppError(409, "This visit was just updated by someone else. Refresh and try again.");
        const newId = await bookInside(notifications, {
          clinicId,
          doctorId: appointment.doctorId,
          visitDate,
          name: appointment.patientName,
          firstName: appointment.patientFirstName,
          lastName: appointment.patientLastName,
          gender: appointment.patientGender,
          phone: appointment.patientPhone,
          patientId: appointment.patientId,
          age: appointment.patientAge,
          // Desk can pick a new slot for the moved visit; otherwise keep the previous one, unless
          // that time has already passed on the new day (then queue order).
          timeSlot: timeSlot !== undefined ? timeSlot : keptSlot(appointment.timeSlot ?? null, visitDate, clinic?.timezone || "Asia/Kolkata"),
          priority: appointment.priority,
          guardianName: null,
          // A moved walk-in is a desk booking on the new day — must respect clinic closed/holiday hours.
          source: appointment.source === "walkin" ? "web" : appointment.source,
          confirmInChat: options?.confirmInChat,
          // The desk can book an off-duty doctor, so it can move a visit to one too (a patient cannot).
          deskMove: options?.byDesk === true,
          byPatient: options?.byDesk !== true,
          consent: true,
          consultationFee: appointment.consultationFee ?? null,
          paymentStatus: appointment.paymentStatus,
          paymentMode: appointment.paymentMode ?? null,
          vitals: appointment.vitals ?? null,
          online: appointment.online === true,
          phoneVerified: appointment.phoneVerified ?? null,
          email: appointment.email ?? null,
          referredBy: appointment.referredBy ?? null,
          // "No WhatsApp messages" holds for the visit on its new day too.
          noWhatsApp: appointment.noWhatsApp === true,
        });
        // A lab visit keeps its tests, address and price on the new day; the collector is chosen again.
        const lab = await findLabVisit(clinicId, appointment.id);
        if (lab) await setLabVisit(newId, { ...lab, assignedTo: null, onTheWayAt: null, reachedAt: null });
        const created = await findAppointment(clinicId, newId);
        if (created) {
          await linkReschedule({
            fromId: appointment.id,
            toId: created.id,
            fromDate: appointment.visitDate,
            fromToken: appointment.tokenNo,
            toDate: created.visitDate,
            toToken: created.tokenNo,
          });
        }
        return newId;
      });
    },
    async flush(clinicId: string) {
      await notifications.deliverQueued(clinicId);
    },
  };
}

async function queueConfirmation(notifications: NotificationService, clinicId: string, appointmentId: string) {
  const appointment = await findAppointment(clinicId, appointmentId);
  const clinic = await findClinicById(clinicId);
  if (!appointment || !clinic) return null;
  // A walk-in for today is at the desk: just the token, with no Cancel or Change date buttons.
  if (appointment.source === "walkin" && clinic.kind !== "lab" && appointment.visitDate === getClinicToday(clinic.timezone)) {
    const walkIn = await notifications.queueTemplate({
      clinicId,
      appointmentId,
      template: "walkin_token",
      to: appointment.patientPhone,
      params: [
        appointment.patientName,
        appointment.doctorName,
        formatClinicDate(appointment.visitDate, clinic.dateFormat, { monthStyle: "short" }),
        String(appointment.tokenNo),
        notifications.queueLink(clinic.slug, appointment.doctorId, appointment.tokenNo),
      ],
    });
    return walkIn.created ? walkIn.id : null;
  }
  const queued = await notifications.queueTemplate({
    clinicId,
    appointmentId,
    template: "visit_booked",
    to: appointment.patientPhone,
    params: [
      appointment.patientName,
      appointment.doctorName,
      formatClinicDate(appointment.visitDate, clinic.dateFormat, { monthStyle: "short" }),
      visitTimeLabel(appointment.timeSlot),
      String(appointment.tokenNo),
    ],
  });
  return queued.created ? queued.id : null;
}

export async function queueTurnAlerts(
  notifications: NotificationService,
  clinicId: string,
  doctorId: string,
  visitDate: string,
) {
  const [clinic, doctor] = await readTogether(
    () => findClinicById(clinicId),
    () => findDoctor(clinicId, doctorId),
  );
  if (!clinic || !doctor) return [];
  // "Head to the clinic" only makes sense on the day. Sending it early also uses up the once-only
  // alert, so the patient would hear nothing when their turn really comes.
  if (visitDate !== getClinicToday(clinic.timezone)) return [];
  const clock = await readDoctorClock(clinic.timezone, doctorId, visitDate);
  const active = orderedActive(await listDayAppointments(doctorId, visitDate), clock);
  const ids: string[] = [];
  for (const [index, appointment] of active.entries()) {
    const position = index;
    if (position === 0 || position > clinic.turnAlertAhead) continue;
    // Already at the clinic (checked in at the desk or said so on WhatsApp): no "head to the clinic".
    if (appointment.status !== "booked") continue;
    // A 5 PM appointment near the front of a quiet line at 1 PM is not "almost your turn": the
    // once-only alert waits until shortly before their time.
    const start = appointment.source === "walkin" ? null : slotStartMinutes(appointment.timeSlot);
    if (start !== null && start - clock.minutes > SLOT_ALERT_LEAD_MINUTES) continue;
    if (await hasTemplate(appointment.id, "turn_alert")) continue;
    const queued = await notifications.queueTemplate({
      clinicId,
      appointmentId: appointment.id,
      template: "turn_alert",
      known: { clinic, noWhatsApp: appointment.noWhatsApp === true },
      to: appointment.patientPhone,
      params: [
        appointment.patientName,
        String(position),
        doctor.name,
        notifications.queueLink(clinic.slug, doctor.id, appointment.tokenNo),
      ],
    });
    if (queued.created && queued.id) ids.push(queued.id);
  }
  return ids;
}

/**
 * How a timed appointment stands against the clock. A booked time is held from a little before it
 * starts until a grace period after: in that window the patient goes ahead of the walk-in line.
 * Before it ("early") they wait for their time; after it ("late") the time is lost and, once they
 * check in, they join the walk-in line from the moment they arrived: behind everyone already there,
 * ahead of everyone who comes later. When the doctor runs late (or paused), the time is held that
 * much longer: the patient was told to come later.
 */
export const SLOT_EARLY_MINUTES = 15;
export const SLOT_GRACE_MINUTES = 15;
/** "Head to the clinic" goes to a timed patient at most this long before their time. */
export const SLOT_ALERT_LEAD_MINUTES = 45;

export type SlotState = "none" | "early" | "due" | "late";
/** `behind`: minutes the doctor is running late, or has been away on a pause. */
export type QueueClock = { date: string; minutes: number; timeZone: string; behind?: number };

export function queueClock(timeZone = "Asia/Kolkata", now = new Date()): QueueClock {
  const parts = getClinicTimeParts(timeZone, now);
  return { date: parts.date, minutes: parts.minutes, timeZone };
}

/** The clock for one doctor's line: a late or paused doctor holds the booked times longer. */
export function doctorClock(timeZone: string | undefined, delay: number, paused: { since: string } | null, now = new Date()): QueueClock {
  const away = paused ? Math.max(0, Math.floor((now.getTime() - new Date(paused.since).getTime()) / 60_000)) : 0;
  return { ...queueClock(timeZone || "Asia/Kolkata", now), behind: delay + (Number.isFinite(away) ? away : 0) };
}

export async function readDoctorClock(timeZone: string | undefined, doctorId: string, visitDate: string, now = new Date()) {
  const [delay, paused] = await Promise.all([getDelay(doctorId, visitDate), getPause(doctorId, visitDate)]);
  return doctorClock(timeZone, delay, paused, now);
}

/** The clinic minute after which a booked time is lost (late), or null for a visit without one. */
export function slotLostAfter(row: Pick<AppointmentRecord, "timeSlot" | "source">, clock: QueueClock) {
  const range = row.source === "walkin" || !row.timeSlot ? null : parseSlotRange(row.timeSlot);
  return range ? Math.max(range[0] + SLOT_GRACE_MINUTES, range[1]) + (clock.behind ?? 0) : null;
}

/**
 * The delay was corrected or the pause ended: patients who came in time by the old clock keep their
 * place, instead of turning "late" while sitting in the waiting room.
 */
export async function keepBookedTimes(doctorId: string, visitDate: string, before: QueueClock, after: QueueClock) {
  const rows = (await listDayAppointments(doctorId, visitDate)).filter(
    (row) => row.status === "arrived" && slotState(row, after) === "late" && slotState(row, before) !== "late",
  );
  if (rows.length > 0) await markSlotKept(rows.map((row) => row.id));
}

/** Minutes after midnight (clinic time) the patient checked in, or null. */
function arrivedMinutes(row: Pick<AppointmentRecord, "arrivedAt">, clock: QueueClock) {
  if (!row.arrivedAt) return null;
  const at = new Date(row.arrivedAt);
  if (Number.isNaN(at.getTime())) return null;
  const parts = getClinicTimeParts(clock.timeZone, at);
  // Checked in on an earlier day (a visit carried over): treat it as first thing today.
  return parts.date < clock.date ? 0 : parts.minutes;
}

export function slotState(
  row: Pick<AppointmentRecord, "timeSlot" | "source" | "visitDate" | "status" | "arrivedAt" | "slotKept">,
  clock: QueueClock,
): SlotState {
  // A walk-in has no booked time to keep, whatever slot the desk noted.
  const range = row.source === "walkin" || !row.timeSlot ? null : parseSlotRange(row.timeSlot);
  if (!range) return "none";
  const [start, end] = range;
  if (row.visitDate > clock.date) return "early";
  if (row.visitDate < clock.date) return "none";
  const due = clock.minutes >= start - SLOT_EARLY_MINUTES;
  // A booked time is kept until it ends (a 30-minute visit, a lab's 8–10 window), and at least the
  // grace period after it starts.
  const keptUntil = slotLostAfter(row, clock) ?? end;
  if (row.status === "arrived") {
    const arrived = arrivedMinutes(row, clock);
    if (!row.slotKept && arrived !== null && arrived > keptUntil) return "late";
    return due ? "due" : "early";
  }
  if (clock.minutes > keptUntil) return "late";
  return due ? "due" : "early";
}

/**
 * Who the doctor can call now: anyone checked in, or a patient not yet checked in whose time has
 * come (or who has no booked time). A timed patient is never called hours before their time.
 */
export function callableNow(row: AppointmentRecord, clock: QueueClock) {
  if (row.isHold) return false;
  if (row.status === "arrived") return true;
  return row.status === "booked" && slotState(row, clock) !== "early";
}

/**
 * The line in calling order. In the room first, then emergency and high priority. Then:
 *   1. checked in, booked time now (by booked time),
 *   2. checked in walk-ins and untimed bookings (by queue number); a patient who lost their booked
 *      time, or was marked missed and then came, stands here too, right after everyone who was already waiting when they arrived,
 *   3. checked in before their time (by booked time),
 *   4. not here yet, booked time now (by booked time),
 *   5. not here yet, untimed (by queue number),
 *   6. not here yet, time already passed (late),
 *   7. not here yet, time still to come (by booked time).
 * A patient at the clinic always goes before one still on the road.
 */
export function orderedActive<T extends AppointmentRecord>(rows: T[], clock: QueueClock = queueClock()) {
  const priorityRank = (p?: string) => {
    if (p === "emergency") return 0;
    if (p === "high") return 1;
    return 2;
  };
  const arrivedAt = (row: T) => (row.arrivedAt ? Date.parse(row.arrivedAt) || 0 : 0);
  // The walk-in line by priority, for placing a late patient by the moment they arrived.
  const walkInLine = rows
    .filter((row) => row.status === "arrived" && slotState(row, clock) === "none" && !row.cameBackAt)
    .map((row) => ({ rank: priorityRank(row.priority), token: row.tokenNo, at: arrivedAt(row) }));
  const lateAfterToken = (row: T) => {
    const rank = priorityRank(row.priority);
    const at = arrivedAt(row);
    const before = walkInLine.filter((other) => other.rank === rank && other.at <= at).map((other) => other.token);
    return Math.max(0, ...before) + 0.5;
  };
  const place = (row: T): [number, number, number?] => {
    const state = slotState(row, clock);
    const start = slotStartMinutes(row.timeSlot) ?? 0;
    if (row.status === "arrived") {
      if (state === "due") return [1, start];
      if (state === "none" && !row.cameBackAt) return [2, row.tokenNo];
      // Lost their time, or marked missed and came later: from the moment they arrived.
      if (state === "none" || state === "late") return [2, lateAfterToken(row), arrivedAt(row)];
      return [3, start];
    }
    if (state === "due") return [4, start];
    if (state === "none") return [5, row.tokenNo];
    if (state === "late") return [6, start];
    return [7, start];
  };
  return rows
    .filter((row) => ACTIVE.has(row.status))
    .map((row) => ({ row, at: place(row) }))
    .sort((a, b) => {
      if (a.row.status === "in_consultation" && b.row.status !== "in_consultation") return -1;
      if (b.row.status === "in_consultation" && a.row.status !== "in_consultation") return 1;
      const rankDiff = priorityRank(a.row.priority) - priorityRank(b.row.priority);
      if (rankDiff !== 0) return rankDiff;
      return a.at[0] - b.at[0] || a.at[1] - b.at[1] || (a.at[2] ?? 0) - (b.at[2] ?? 0) || a.row.tokenNo - b.row.tokenNo;
    })
    .map((entry) => entry.row);
}

/** Minutes the visit in the room still needs: long visits run over, so it is never counted as over. */
function minutesLeftInRoom(row: AppointmentRecord, avgMinutes: number, nowMs: number) {
  const started = row.startedAt ? Date.parse(row.startedAt) : Number.NaN;
  if (Number.isNaN(started)) return avgMinutes;
  const spent = Math.max(0, (nowMs - started) / 60_000);
  return Math.round(Math.max(avgMinutes - spent, avgMinutes / 3));
}

/**
 * Minutes until each waiting patient is likely called, by walking the line the way the doctor will:
 * booked patients go in at their time, and walk-ins fill the time around them. So a walk-in's wait
 * counts the booked patients who will go first, and a 5 PM patient is not told "16 minutes" at 1 PM.
 */
export function estimateTurns<T extends AppointmentRecord>(active: T[], clock: QueueClock, avgMinutes: number, delay = 0, nowMs = Date.now()) {
  const turns = new Map<string, number>();
  const serving = active.find((row) => row.status === "in_consultation");
  let at = delay + (serving ? minutesLeftInRoom(serving, avgMinutes, nowMs) : 0);
  if (serving) turns.set(serving.id, 0);
  const line: T[] = [];
  const timed: Array<{ row: T; start: number; from: number }> = [];
  for (const row of active) {
    if (row.status === "in_consultation") continue;
    const state = slotState(row, clock);
    const start = slotStartMinutes(row.timeSlot) ?? 0;
    // On hold: nobody waits for them, and they are called when the desk lifts it.
    if (row.isHold) turns.set(row.id, at);
    else if (state === "early") {
      timed.push({ row, start: start - clock.minutes, from: start - clock.minutes - (row.status === "arrived" ? SLOT_EARLY_MINUTES : 0) });
    } else if (state === "due" && row.status === "booked") {
      timed.push({ row, start: Math.max(0, start - clock.minutes), from: Math.max(0, start - clock.minutes) });
    } else line.push(row);
  }
  timed.sort((a, b) => a.start - b.start);
  const urgent = (row: T | undefined) => row !== undefined && ((row.priority ?? "normal") !== "normal" || slotState(row, clock) === "due");
  while (line.length > 0 || timed.length > 0) {
    const next = timed[0];
    if (next && (line.length === 0 || (next.from <= at && !urgent(line[0])))) {
      timed.shift();
      // Already here with an empty room: called at once. On the way: not before their time.
      const turn = next.row.status === "arrived" ? at : Math.max(at, next.start);
      turns.set(next.row.id, turn);
      at = turn + avgMinutes;
    } else {
      turns.set(line.shift()!.id, at);
      at += avgMinutes;
    }
  }
  return turns;
}

/** How long a walk-in who joins this line now would wait. */
export function walkInWait<T extends AppointmentRecord>(active: T[], clock: QueueClock, avgMinutes: number, delay = 0) {
  const joining = {
    id: "joining-now", tokenNo: Number.MAX_SAFE_INTEGER, status: "arrived", source: "walkin", priority: "normal",
    visitDate: clock.date, timeSlot: null, arrivedAt: new Date().toISOString(), isHold: false,
  } as unknown as T;
  return estimateTurns(orderedActive([...active, joining], clock), clock, avgMinutes, delay).get("joining-now") ?? 0;
}

/** Seconds until a booked time starts or stops counting, when the line changes with no one touching it. */
export function secondsToNextChange(rows: AppointmentRecord[], clock: QueueClock) {
  let next = Number.POSITIVE_INFINITY;
  for (const row of rows) {
    if (row.visitDate !== clock.date || row.source === "walkin" || !row.timeSlot || (row.status !== "booked" && row.status !== "arrived")) continue;
    const range = parseSlotRange(row.timeSlot);
    if (!range) continue;
    const lost = Math.max(range[0] + SLOT_GRACE_MINUTES, range[1]) + (clock.behind ?? 0) + 1;
    for (const minute of row.status === "booked" ? [range[0] - SLOT_EARLY_MINUTES, lost] : [range[0] - SLOT_EARLY_MINUTES]) {
      if (minute > clock.minutes) next = Math.min(next, (minute - clock.minutes) * 60);
    }
  }
  return Number.isFinite(next) ? next : null;
}

/**
 * Called when a patient checks in. Past their time, but the doctor is still on (or has waiting)
 * someone with the same or an earlier booked time: their turn has not been missed, so they keep it.
 * A long visit before them must never cost a patient their place.
 */
export async function keepTimeIfDoctorBehind(appointment: AppointmentRecord, timeZone: string | undefined) {
  const start = appointment.source === "walkin" ? null : slotStartMinutes(appointment.timeSlot);
  if (start === null) return;
  const clock = await readDoctorClock(timeZone, appointment.doctorId, appointment.visitDate);
  const rows = await listDayAppointments(appointment.doctorId, appointment.visitDate);
  const own = rows.find((row) => row.id === appointment.id);
  if (!own || slotState(own, clock) !== "late") return;
  const stillOnEarlier = rows.some((row) => {
    if (row.id === own.id || row.source === "walkin" || (row.status !== "in_consultation" && row.status !== "arrived")) return false;
    const other = slotStartMinutes(row.timeSlot);
    return other !== null && other <= start && slotState({ ...row, status: "arrived" }, clock) !== "late";
  });
  if (stillOnEarlier) await markSlotKept([own.id]);
}

async function requireDoctor(clinicId: string, doctorId: string): Promise<DoctorRecord> {
  const doctor = await findDoctor(clinicId, doctorId);
  if (!doctor) throw new AppError(404, "Doctor not found");
  return doctor;
}

async function requireActive(clinicId: string, appointmentId: string, onlyDoctorId?: string) {
  const appointment = await findAppointment(clinicId, appointmentId);
  if (!appointment) throw new AppError(404, "Visit not found");
  if (onlyDoctorId && appointment.doctorId !== onlyDoctorId) {
    throw new AppError(403, "You can only change visits in your own queue");
  }
  if (!ACTIVE.has(appointment.status)) throw new AppError(400, "That visit can no longer be changed");
  return appointment;
}

async function requireReschedulable(clinicId: string, appointmentId: string, onlyDoctorId?: string) {
  const appointment = await findAppointment(clinicId, appointmentId);
  if (!appointment) throw new AppError(404, "Visit not found");
  if (onlyDoctorId && appointment.doctorId !== onlyDoctorId) {
    throw new AppError(403, "You can only change visits in your own queue");
  }
  if (appointment.rescheduledToDate) {
    throw new AppError(400, "This visit was already moved. Open the new date instead.");
  }
  if (appointment.status === "done") {
    throw new AppError(400, "This visit is already completed. Book a new appointment for the next visit.");
  }
  if (appointment.status === "cancelled") {
    throw new AppError(400, "This visit was cancelled. Book a new appointment instead.");
  }
  if (!RESCHEDULABLE.has(appointment.status)) {
    throw new AppError(400, "That visit can no longer be changed");
  }
  return appointment;
}

// The dashboard and public pages poll every few seconds. A typical visit length moves slowly.
const learnedMinutes = createTtlCache<number | null>(10 * 60_000, 2_000);

export async function describeDay(clinicId: string, doctorId: string, visitDate: string) {
  const found = await requireDoctor(clinicId, doctorId);
  // Everything else at once: the desk waits for this list after every button.
  const [learned, delay, paused, dayRows, clinic] = await Promise.all([
    learnedMinutes.get(found.id, () => learnedConsultMinutes(found.id)),
    getDelay(found.id, visitDate),
    getPause(found.id, visitDate),
    listDayAppointments(found.id, visitDate),
    findClinicById(clinicId),
  ]);
  // Real visit lengths replace the number typed into the doctor's profile once there are enough.
  const avgConsultMinutes = learned ?? found.avgConsultMinutes;
  const doctor = { ...found, avgConsultMinutes };
  const rows = dayRows.map((row) => ({ ...row, avgConsultMinutes }));
  const clock = doctorClock(clinic?.timezone, delay, paused);
  const active = orderedActive(rows, clock);
  const serving = active.find((row) => row.status === "in_consultation") ?? null;
  return { doctor, delay, paused, rows, serving, clock };
}

/** Weekly or holiday open windows for a date. `open24` skips clinic-hour slot checks. */
export function clinicOpenWindowsForDate(
  clinic: NonNullable<Awaited<ReturnType<typeof findClinicById>>>,
  visitDate: string,
): Array<{ open: number; close: number }> | "closed" | "open24" {
  const holiday = (clinic.clinicHolidays ?? []).find((row) => row.date === visitDate);
  if (holiday) {
    if (holiday.closed) return "closed";
    if (holiday.open24Hours) return "open24";
    const shifts =
      Array.isArray(holiday.shifts) && holiday.shifts.length > 0
        ? holiday.shifts
        : holiday.openTime && holiday.closeTime
          ? [{ openTime: holiday.openTime, closeTime: holiday.closeTime }]
          : [];
    return shifts
      .map((shift) => ({ open: timeToMinutes(shift.openTime), close: timeToMinutes(shift.closeTime) }))
      .filter((row) => row.close > row.open);
  }
  const weekly = (clinic.clinicWeeklyHours ?? []).find((row) => row.weekday === weekdayOf(visitDate));
  if (!weekly) return "open24";
  if (weekly.closed) return "closed";
  if (weekly.open24Hours) return "open24";
  const shifts =
    Array.isArray(weekly.shifts) && weekly.shifts.length > 0
      ? weekly.shifts
      : weekly.openTime && weekly.closeTime
        ? [{ openTime: weekly.openTime, closeTime: weekly.closeTime }]
        : [];
  if (shifts.length === 0) return "open24";
  return shifts
    .map((shift) => ({ open: timeToMinutes(shift.openTime), close: timeToMinutes(shift.closeTime) }))
    .filter((row) => row.close > row.open);
}

function parseTimeMinutes(str: string): number | null {
  if (!str) return null;
  const match = str.trim().match(/^(\d{1,2}):(\d{2})\s*(AM|PM)?$/i);
  if (!match) return null;
  let hours = parseInt(match[1], 10);
  const minutes = parseInt(match[2], 10);
  const period = match[3]?.toUpperCase();
  if (period === "PM" && hours < 12) hours += 12;
  if (period === "AM" && hours === 12) hours = 0;
  return hours * 60 + minutes;
}

export function parseSlotRange(slotStr: string): [number, number] | null {
  if (!slotStr) return null;
  const parts = slotStr.split("-").map((s) => s.trim());
  if (parts.length >= 2) {
    const start = parseTimeMinutes(parts[0]);
    const end = parseTimeMinutes(parts[1]);
    if (start !== null && end !== null) return [start, end];
  }
  const single = parseTimeMinutes(parts[0]);
  if (single !== null) return [single, single + 15];
  return null;
}

function isSlotConflict(slotA: string, slotB: string): boolean {
  if (slotA.trim().toLowerCase() === slotB.trim().toLowerCase()) return true;
  const rangeA = parseSlotRange(slotA);
  const rangeB = parseSlotRange(slotB);
  if (!rangeA || !rangeB) return false;
  return Math.max(rangeA[0], rangeB[0]) < Math.min(rangeA[1], rangeB[1]);
}


/** Minutes after midnight a saved time slot starts at ("10:30 AM - 10:45 AM" → 630). */
export function slotStartMinutes(slot: string | null | undefined) {
  return slot ? (parseSlotRange(slot)?.[0] ?? null) : null;
}

/** A visit's own time kept on a moved day, or null when that time is already past today. */
function keptSlot(slot: string | null, visitDate: string, timeZone: string) {
  if (!slot) return null;
  const clock = getClinicTimeParts(timeZone);
  const start = parseSlotRange(slot)?.[0];
  return visitDate === clock.date && start !== undefined && start <= clock.minutes ? null : slot;
}
