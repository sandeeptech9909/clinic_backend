import { AppError } from "../../lib/errors.ts";
import { clinicBookingLink, clinicBookingPageUrl } from "../../lib/booking-link.ts";
import { isTrialExpired } from "../../lib/subscription.ts";
import { findClinicBySlug, type ClinicRecord } from "../../repositories/clinic.repository.ts";
import { listDoctors } from "../../repositories/doctor.repository.ts";
import type { createBookingService } from "../clinic/booking.service.ts";
import type { NotificationService } from "../whatsapp/notification.service.ts";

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
  consent: true;
};

/**
 * The page a patient reaches from the clinic's QR stand: pick a doctor and a day, give their
 * details, and the visit is booked at once, with the confirmation sent on WhatsApp. It works
 * even when the WhatsApp chat bot cannot, because nothing waits on an incoming message.
 */
export function createPublicBookingService(booking: BookingService, notifications: NotificationService) {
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
        open: !reason,
        closedReason: reason,
        doctors: withDays,
        whatsappLink: clinicBookingLink(clinic),
        pageUrl: clinicBookingPageUrl(clinic),
      };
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
      const appointment = await booking.bookAndNotify({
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
      });
      return {
        tokenNo: appointment.tokenNo,
        visitDate: appointment.visitDate,
        doctorName: appointment.doctorName,
        patientName: appointment.patientName,
        queueUrl: notifications.queueLink(clinic.slug, appointment.doctorId, appointment.tokenNo),
      };
    },
  };
}
