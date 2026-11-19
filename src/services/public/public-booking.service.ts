import { AppError } from "../../lib/errors.ts";
import { PLAN_LIMITS } from "../../domain.ts";
import { clinicBookingLink, clinicBookingPageUrl } from "../../lib/booking-link.ts";
import { isTrialExpired } from "../../lib/subscription.ts";
import { findClinicBySlug, type ClinicRecord } from "../../repositories/clinic.repository.ts";
import { listDoctors } from "../../repositories/doctor.repository.ts";
import type { createBookingService } from "../clinic/booking.service.ts";
import type { NotificationService } from "../whatsapp/notification.service.ts";
import type { LabService } from "../lab/lab.service.ts";
import { listLabTests } from "../../repositories/lab.repository.ts";

type BookingService = ReturnType<typeof createBookingService>;

export type PublicBookingInput = {
  doctorId: string;
  visitDate: string;
  firstName: string;
  lastName?: string | null;
  phone: string;
  age: number;
  gender?: "male" | "female" | "other" | null;
  guardianName?: string | null;
  /** A time picked on the page, "10:30 AM - 10:45 AM". Without one the patient joins the day's queue. */
  timeSlot?: string | null;
  /** Labs only: the tests picked, and where the sample is taken. */
  tests?: string[] | null;
  collection?: "lab" | "home" | null;
  address?: { line: string; pincode: string; landmark?: string | null } | null;
  consent: true;
};

/**
 * The page a patient reaches from the clinic's QR stand: pick a doctor and a day, give their
 * details, and the visit is booked at once, with the confirmation sent on WhatsApp. It works
 * even when the WhatsApp chat bot cannot, because nothing waits on an incoming message.
 */
export function createPublicBookingService(booking: BookingService, notifications: NotificationService, lab?: LabService) {
  async function openClinic(slug: string) {
    const clinic = await findClinicBySlug(slug.trim().toLowerCase());
    if (!clinic || clinic.deletedAt) throw new AppError(404, "We could not find this clinic. Please scan the QR again or ask the reception.");
    return clinic;
  }

  function closedReason(clinic: ClinicRecord) {
    if ((clinic.status && clinic.status !== "active") || isTrialExpired(clinic)) {
      // The plan and billing are between the clinic and ClinicTurn; patients only need the next step.
      return `Online booking is paused right now. Please contact the reception${clinic.phone ? ` at ${clinic.phone}` : ""}.`;
    }
    return null;
  }

  return {
    async info(slug: string) {
      const clinic = await openClinic(slug);
      const reason = closedReason(clinic);
      const doctors = reason ? [] : (await listDoctors(clinic.id)).filter((doctor) => doctor.isActive && doctor.onDuty);
      const withDays = await Promise.all(
        doctors.map(async (doctor) => ({
          id: doctor.id,
          name: doctor.name,
          specialty: doctor.specialty ?? null,
          qualification: doctor.qualification ?? null,
          photoUrl: doctor.photoUrl ?? null,
          consultationFee: doctor.consultationFee ?? null,
          labCounter: doctor.labCounter ?? null,
          days: (await booking.getAvailableDays(clinic.id, doctor.id, undefined, { forPatients: true })).slice(0, 7),
        })),
      );
      return {
        clinic: {
          name: clinic.name,
          slug: clinic.slug,
          logoUrl: clinic.logoUrl ?? null,
          address: clinic.address ?? null,
          phone: clinic.phone ?? null,
          googleMapsUrl: clinic.googleMapsUrl ?? null,
          country: clinic.country || "IN",
          currencySymbol: clinic.currencySymbol || "₹",
        },
        kind: clinic.kind,
        open: !reason,
        closedReason: reason,
        // A lab offers its two counters; home collection only on plans that include it.
        doctors:
          clinic.kind === "lab"
            ? withDays.filter((row) => row.labCounter && (row.labCounter !== "home" || PLAN_LIMITS[clinic.plan || "starter"].allowHomeCollection))
            : withDays,
        // A lab's test menu: what each costs, how to prepare, and whether it can be done at home.
        tests:
          clinic.kind === "lab" && !reason
            ? (await listLabTests(clinic.id, { activeOnly: true })).map((test) => ({
                id: test.id,
                name: test.name,
                price: test.price,
                sampleType: test.sampleType,
                fastingHours: test.fastingHours,
                reportTime: test.reportTime,
                homeCollection: test.homeCollection,
              }))
            : [],
        whatsappLink: clinicBookingLink(clinic),
        pageUrl: clinicBookingPageUrl(clinic),
      };
    },

    /** Times to pick for one doctor on one open day. */
    async slots(slug: string, doctorId: string, visitDate: string) {
      const clinic = await openClinic(slug);
      if (closedReason(clinic)) return { slots: [] };
      const doctor = (await listDoctors(clinic.id)).find((row) => row.id === doctorId && row.isActive && row.onDuty);
      if (!doctor) throw new AppError(404, "This doctor is not taking bookings right now.");
      const open = await booking.getAvailableDays(clinic.id, doctor.id, undefined, { forPatients: true });
      if (!open.some((day) => day.date === visitDate)) return { slots: [] };
      return { slots: await booking.freeSlots(clinic.id, doctor.id, visitDate) };
    },

    async book(slug: string, input: PublicBookingInput) {
      const clinic = await openClinic(slug);
      const reason = closedReason(clinic);
      if (reason) throw new AppError(403, reason);
      if (input.consent !== true) throw new AppError(400, "Please agree to the clinic storing your details to book.");
      const name = [input.firstName, input.lastName ?? ""].map((part) => part.trim()).filter(Boolean).join(" ");
      // The day must still be open: the page may have been left open while it filled up or the shift ended.
      const open = await booking.getAvailableDays(clinic.id, input.doctorId, undefined, { forPatients: true });
      if (!open.some((day) => day.date === input.visitDate)) {
        throw new AppError(409, "That day just filled up or is no longer open. Please pick another day.");
      }
      const timeSlot = input.timeSlot?.trim() || null;
      // A lab booking carries its tests; the counter must match where the sample is taken.
      let labVisit = null;
      if (clinic.kind === "lab") {
        if (!lab) throw new AppError(503, "Lab booking is not available right now.");
        const counter = (await listDoctors(clinic.id)).find((row) => row.id === input.doctorId);
        const collectionPlace = input.collection === "home" ? "home" : "lab";
        if (!counter || counter.labCounter !== (collectionPlace === "home" ? "home" : "visit")) {
          throw new AppError(400, collectionPlace === "home" ? "Choose a home collection time." : "Choose a lab visit time.");
        }
        labVisit = await lab.buildVisit(clinic, { testIds: input.tests ?? [], collection: collectionPlace, address: input.address ?? null });
      }
      if (timeSlot) {
        const offered = await booking.freeSlots(clinic.id, input.doctorId, input.visitDate);
        if (!offered.some((row) => row.slot === timeSlot && row.free)) {
          throw new AppError(409, "That time was just taken. Please pick another time.");
        }
      }
      let appointment;
      try {
        appointment = await booking.bookAndNotify({
        clinicId: clinic.id,
        doctorId: input.doctorId,
        visitDate: input.visitDate,
        name,
        firstName: input.firstName.trim(),
        lastName: input.lastName?.trim() || null,
        gender: input.gender ?? null,
        phone: input.phone,
        age: input.age,
        guardianName: input.guardianName?.trim() || null,
        source: "web",
        selfBooked: true,
        consent: true,
        timeSlot,
        // A lab sends its own confirmation, with the tests, price and how to prepare.
        ...(labVisit ? { confirmInChat: true } : {}),
      });
      } catch (error) {
        // Never show who holds a time: the desk's message names the other patient.
        if (error instanceof AppError && /overlaps/i.test(error.message)) {
          throw new AppError(409, "That time was just taken. Please pick another time.");
        }
        throw error;
      }
      if (labVisit && lab) {
        const { setLabVisit } = await import("../../repositories/lab.repository.ts");
        await setLabVisit(appointment.id, labVisit);
        await lab.sendBooked(clinic, appointment, labVisit);
      }
      return {
        lab: labVisit ? { total: labVisit.total, tests: labVisit.tests.map((row) => row.name), collection: labVisit.collection, fastingHours: labVisit.fastingHours } : null,
        timeSlot: appointment.timeSlot ?? null,
        tokenNo: appointment.tokenNo,
        visitDate: appointment.visitDate,
        doctorName: appointment.doctorName,
        patientName: appointment.patientName,
        queueUrl: notifications.queueLink(clinic.slug, appointment.doctorId, appointment.tokenNo),
      };
    },
  };
}
