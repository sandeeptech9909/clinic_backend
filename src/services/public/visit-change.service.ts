import { collection, mongoOptions } from "../../db/database.ts";
import { clinicBookingPageUrl } from "../../lib/booking-link.ts";
import { formatClinicDate, getClinicToday, isValidIsoDate } from "../../lib/dates.ts";
import { AppError } from "../../lib/errors.ts";
import { readVisitChangeToken, signVisitChangeToken } from "../../lib/rebook-link.ts";
import { findAppointment, type AppointmentRecord } from "../../repositories/appointment.repository.ts";
import { findClinicById, type ClinicRecord } from "../../repositories/clinic.repository.ts";
import { findLabVisit } from "../../repositories/lab.repository.ts";
import { BOOKING_DAYS_SHOWN, slotStartMinutes, type createBookingService } from "../clinic/booking.service.ts";
import type { NotificationService } from "../whatsapp/notification.service.ts";

type BookingService = ReturnType<typeof createBookingService>;

/** How many upcoming days the page offers. */
const MAX_DAYS = BOOKING_DAYS_SHOWN;

/**
 * The page behind "Change date or time" on WhatsApp: the patient sees their visit and moves it to
 * another upcoming day and free time. The signed link names the visit and the number it went to,
 * so there is nothing to type, and the visit stays booked until the new time is confirmed.
 */
export function createVisitChangeService(booking: BookingService, notifications: NotificationService) {
  /** The visit behind a link, following it to its new day if it was moved since. */
  async function resolve(token: string) {
    const key = readVisitChangeToken(token);
    if (!key) throw new AppError(410, "This link has expired. Send CHANGE on WhatsApp to get a new one.");
    const clinic = await findClinicById(key.clinicId);
    if (!clinic || clinic.deletedAt) throw new AppError(404, "We could not find this clinic.");
    let visit: AppointmentRecord | undefined = await findAppointment(clinic.id, key.appointmentId);
    for (let hop = 0; visit?.rescheduledToDate && hop < 6; hop += 1) {
      const next: { _id: string } | null = await collection<{ _id: string }>("appointments").findOne(
        { clinicId: clinic.id, doctorId: visit.doctorId, visitDate: visit.rescheduledToDate, tokenNo: visit.rescheduledToToken, deletedAt: null } as never,
        mongoOptions(),
      );
      visit = next ? await findAppointment(clinic.id, next._id) : undefined;
    }
    if (!visit || visit.patientPhone !== key.phone) throw new AppError(404, "We could not find this visit. Send CHANGE on WhatsApp to get a new link.");
    return { clinic, visit, phone: key.phone };
  }

  /** Why this visit cannot be moved from the page, or null when it can. */
  function blockedReason(clinic: ClinicRecord, visit: AppointmentRecord) {
    const today = getClinicToday(clinic.timezone || "Asia/Kolkata");
    if (visit.status === "cancelled") return "This visit was cancelled. You can book a new visit instead.";
    if (visit.status === "done") return "This visit is already finished. You can book a new visit instead.";
    if (visit.status === "no_show") return "This visit was missed. You can book a new visit instead.";
    if (visit.status === "in_consultation") return "You are with the doctor right now, so this visit cannot be changed.";
    if (visit.status === "arrived") return "You are already checked in at the clinic. Please ask the desk to change the visit.";
    if (visit.visitDate < today) return "This visit's day has passed. You can book a new visit instead.";
    return null;
  }

  /** Upcoming open days only: never today or a past day. The visit's own day stays for a new time. */
  async function upcomingDays(clinic: ClinicRecord, visit: AppointmentRecord) {
    const today = getClinicToday(clinic.timezone || "Asia/Kolkata");
    const open = (await booking.getAvailableDays(clinic.id, visit.doctorId, undefined, { forPatients: true })).filter((day) => day.date > today);
    const days = open.map((day) => ({ date: day.date, remaining: day.remaining, current: day.date === visit.visitDate }));
    if (visit.visitDate > today && !days.some((day) => day.current)) days.push({ date: visit.visitDate, remaining: 0, current: true });
    if (!visit.timeSlot && clinic.kind !== "lab") return days.filter(day => !day.current).slice(0, MAX_DAYS);
    return days.sort((a, b) => a.date.localeCompare(b.date)).slice(0, MAX_DAYS);
  }

  function publicVisit(clinic: ClinicRecord, visit: AppointmentRecord, lab: Awaited<ReturnType<typeof findLabVisit>>) {
    return {
      patientName: visit.patientName,
      doctorName: visit.doctorName,
      visitDate: visit.visitDate,
      timeSlot: visit.timeSlot ?? null,
      tokenNo: visit.tokenNo,
      lab: lab ? { collection: lab.collection, tests: lab.tests.map((row) => row.name) } : null,
      queueUrl: notifications.queueLink(clinic.slug, visit.doctorId, visit.tokenNo),
    };
  }

  return {
    async info(token: string) {
      const { clinic, visit } = await resolve(token);
      const lab = await findLabVisit(clinic.id, visit.id);
      const blocked = blockedReason(clinic, visit);
      return {
        clinic: { name: clinic.name, slug: clinic.slug, address: clinic.address ?? null, phone: clinic.phone ?? null, logoUrl: clinic.logoUrl ?? null },
        visit: publicVisit(clinic, visit, lab),
        blocked,
        bookingUrl: clinicBookingPageUrl(clinic),
        days: blocked ? [] : await upcomingDays(clinic, visit),
        // A home collection needs a time; anyone else may also come in queue order.
        queueAllowed: lab?.collection !== "home",
      };
    },

    /** Only the free times of that day (the visit's own time is left out). */
    async slots(token: string, date: string) {
      const { clinic, visit } = await resolve(token);
      if ((!visit.timeSlot && clinic.kind !== "lab") || blockedReason(clinic, visit)) return { slots: [] };
      if (!(await upcomingDays(clinic, visit)).some((day) => day.date === date)) return { slots: [] };
      const current = date === visit.visitDate ? slotStartMinutes(visit.timeSlot) : null;
      const slots = (await booking.freeSlots(clinic.id, visit.doctorId, date)).filter((row) => row.free && slotStartMinutes(row.slot) !== current);
      return { slots: slots.map((row) => ({ slot: row.slot, start: row.start })) };
    },

    async change(token: string, input: { visitDate: string; timeSlot: string | null }) {
      const { clinic, visit, phone } = await resolve(token);
      const blocked = blockedReason(clinic, visit);
      if (blocked) throw new AppError(409, blocked);
      if (!isValidIsoDate(input.visitDate)) throw new AppError(400, "Choose a day.");
      if (!(await upcomingDays(clinic, visit)).some((day) => day.date === input.visitDate)) {
        throw new AppError(409, "That day is not open any more. Please choose another day.");
      }
      const lab = await findLabVisit(clinic.id, visit.id);
      const timeSlot = input.timeSlot?.trim() || null;
      if (timeSlot && !visit.timeSlot && !lab) throw new AppError(409, "Choose a visit day without a fixed time.");
      if (!timeSlot && lab?.collection === "home") throw new AppError(400, "Choose a time window for the home collection.");
      const before = `${formatClinicDate(visit.visitDate, clinic.dateFormat, { monthStyle: "short" })}${visit.timeSlot ? ` ${visit.timeSlot.split(" - ")[0]}` : ""}`;

      let movedId = visit.id;
      if (input.visitDate === visit.visitDate) {
        // Same day: a new time, the same queue number.
        const minutes = slotStartMinutes(timeSlot);
        if (minutes === null) throw new AppError(400, "Choose a new time on this day.");
        await booking.changeTime(clinic.id, visit.id, minutes);
      } else {
        if (timeSlot && !(await booking.freeSlots(clinic.id, visit.doctorId, input.visitDate)).some((row) => row.slot === timeSlot && row.free)) {
          throw new AppError(409, "That time was just taken. Please choose another time.");
        }
        try {
          // The visit moves (its old place frees up) and the new confirmation goes on WhatsApp.
          movedId = await booking.reschedule(clinic.id, visit.id, input.visitDate, undefined, timeSlot);
        } catch (error) {
          // Never name who holds a time.
          if (error instanceof AppError && /overlaps/i.test(error.message)) throw new AppError(409, "That time was just taken. Please choose another time.");
          if (error instanceof AppError && /already has an open visit/i.test(error.message)) {
            throw new AppError(409, "This patient already has a visit with this doctor on that day. Please choose another day.");
          }
          throw error;
        }
        await booking.flush(clinic.id);
      }
      const moved = (await findAppointment(clinic.id, movedId))!;
      const after = `${formatClinicDate(moved.visitDate, clinic.dateFormat, { monthStyle: "short" })}${moved.timeSlot ? ` ${moved.timeSlot.split(" - ")[0]}` : " (queue order)"}`;
      const { pushClinicInbox } = await import("../inbox.notify.ts");
      await pushClinicInbox({
        clinicId: clinic.id,
        type: "support",
        title: "Patient changed a visit online",
        body: `${moved.patientName}'s visit with ${moved.doctorName} moved from ${before} to ${after} (queue no. ${moved.tokenNo}).`,
        href: "/app/appointments",
      });
      return {
        visit: publicVisit(clinic, moved, await findLabVisit(clinic.id, moved.id)),
        sameDay: movedId === visit.id,
        // A fresh link for the moved visit, to change it again.
        token: signVisitChangeToken({ clinicId: clinic.id, appointmentId: moved.id, phone }),
      };
    },
  };
}

/** The "Change date or time" page for one visit, or null when links cannot be signed here. */
export function visitChangeUrl(clinic: Pick<ClinicRecord, "id" | "slug">, appointmentId: string, phone: string) {
  const token = signVisitChangeToken({ clinicId: clinic.id, appointmentId, phone });
  return token ? `${clinicBookingPageUrl(clinic)}/change?t=${token}` : null;
}
