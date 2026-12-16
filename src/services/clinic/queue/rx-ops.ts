import { type DigitalRx, type PrescriptionItem, type RxLanguage, type StaffRecord, planLimitsFor } from "../../../domain.ts";
import { clinicOf } from "../../../lib/access.ts";
import { AppError } from "../../../lib/errors.ts";
import { addDays, getClinicToday } from "../../../lib/dates.ts";
import { longestCourseDays, readRxToken } from "../../../lib/rx-link.ts";
import { findAppointment, findAppointmentById, recordFollowUp, savePrescription, scheduleRefill } from "../../../repositories/appointment.repository.ts";
import { afterVisitChanged, prescriptionChanged } from "../after-visit.ts";
import { writeAudit } from "../../../repositories/audit.repository.ts";
import { findClinicById } from "../../../repositories/clinic.repository.ts";
import { findDoctor, findDoctorByRegistration, setDoctorRegistration } from "../../../repositories/doctor.repository.ts";
import { findPatient } from "../../../repositories/patient.repository.ts";
import { renderPrescriptionPdf } from "../rx-pdf.service.ts";
import { dosePlan } from "../../../lib/dose-schedule.ts";
import { MIN_REFILL_COURSE_DAYS, REFILL_LEAD_DAYS, doctorForStaff, type QueueContext } from "./shared.ts";

/** Prescriptions: saving the doctor's Rx (with refill and follow-up reminders) and the patient's PDF. */
export function createRxOps(ctx: QueueContext) {
  const { notifications } = ctx;
  return {
    async savePrescription(
      staff: StaffRecord,
      appointmentId: string,
      rxInput: {
        accentColor?: string;
        complaints?: string;
        diagnosis?: string;
        advice?: string;
        followUpDays?: number;
        medicines: PrescriptionItem[];
        language?: RxLanguage;
        doseReminders?: boolean;
        registrationNumber?: string;
      },
    ) {
      // A prescription carries the doctor's name, so reception may print one but never write it.
      if (staff.role === "receptionist") {
        throw new AppError(403, "Only the doctor or the clinic owner can write a prescription");
      }
      const appointment = await findAppointment(clinicOf(staff), appointmentId);
      if (!appointment) throw new AppError(404, "Visit not found");
      await doctorForStaff(staff, appointment.doctorId);
      const rxClinic = await findClinicById(clinicOf(staff));
      if (rxClinic && !planLimitsFor(rxClinic).allowDigitalRx) {
        throw new AppError(403, "Digital prescriptions are not included in this clinic's plan.");
      }

      const doctor = await findDoctor(clinicOf(staff), appointment.doctorId);
      // The medical council number typed in the prescription window is kept on the doctor's profile.
      // It is optional: a prescription without one is still saved.
      const typed = rxInput.registrationNumber?.trim() ?? "";
      if (typed && doctor && !doctor.registrationNumber?.trim()) {
        if (!/\d/.test(typed)) throw new AppError(400, "Enter the registration number as given by the medical council, such as G-45213.");
        if (await findDoctorByRegistration(clinicOf(staff), typed, { excludeDoctorId: appointment.doctorId })) {
          throw new AppError(409, "Another doctor in this clinic already has this registration number.");
        }
        await setDoctorRegistration(clinicOf(staff), appointment.doctorId, typed);
        await writeAudit({ clinicId: clinicOf(staff), actor: staff.id, action: "set_registration_number", entity: "doctor", entityId: appointment.doctorId });
      }
      const rx: DigitalRx = {
        rxId: crypto.randomUUID(),
        accentColor: rxInput.accentColor?.toUpperCase() ?? appointment.digitalRx?.accentColor,
        doctorId: appointment.doctorId,
        doctorName: doctor?.name ?? appointment.doctorName,
        createdAt: new Date().toISOString(),
        complaints: (rxInput.complaints ?? appointment.digitalRx?.complaints)?.trim() || undefined,
        diagnosis: rxInput.diagnosis,
        advice: rxInput.advice,
        followUpDays: rxInput.followUpDays,
        medicines: rxInput.medicines,
        ...(rxInput.language && rxInput.language !== "en" ? { language: rxInput.language } : {}),
        // Only when the clinic has the add-on and at least one medicine has clear dose times.
        ...(rxInput.doseReminders && rxClinic?.automation.doseReminders && dosePlan(rxInput).rows.length > 0 ? { doseReminders: true } : {}),
      };

      await savePrescription(appointment.id, rx, appointment.patientAddress ?? null);
      const courseDays = longestCourseDays(rx.medicines.map((med) => med.duration));
      const rxToday = getClinicToday(rxClinic?.timezone || "Asia/Kolkata");
      await scheduleRefill(
        appointment.id,
        courseDays !== null && courseDays >= MIN_REFILL_COURSE_DAYS ? addDays(rxToday, courseDays - REFILL_LEAD_DAYS) : null,
      );

      if (rxInput.followUpDays && rxInput.followUpDays > 0) {
        const computedDate = addDays(getClinicToday(rxClinic?.timezone || "Asia/Kolkata"), rxInput.followUpDays);
        await recordFollowUp(appointment.id, computedDate, rxInput.advice ?? null);
      }

      // The prescription goes with the bill as one message when both are ready; a change to one the
      // patient already got goes as "Prescription updated" (after-visit.ts).
      if (appointment.digitalRx) await prescriptionChanged(notifications, clinicOf(staff), appointment.id);
      else await afterVisitChanged(notifications, clinicOf(staff), appointment.id);

      return { ok: true as const, appointmentId, rx };
    },


    /** Null for an expired, forged, or deleted link, so the route answers the same 404 for all. */
    async prescriptionPdf(token: string, secret: string) {
      const appointmentId = readRxToken(token, secret);
      if (!appointmentId) return null;
      const row = await findAppointmentById(appointmentId);
      if (!row?.digitalRx || !row.patientPhone) return null;
      const clinic = await findClinicById(row.clinicId);
      if (!clinic || clinic.deletedAt) return null;
      const patient = await findPatient(row.clinicId, row.patientId);
      if (!patient) return null;
      const { findPatientCare } = await import("../../../repositories/care.repository.ts");
      const abha = row.patientId ? (await findPatientCare(clinic.id, row.patientId)).abha : null;
      const { findDoctor } = await import("../../../repositories/doctor.repository.ts");
      const doctor = await findDoctor(clinic.id, row.doctorId);
      return renderPrescriptionPdf({
        clinic,
        appointment: row,
        rx: row.digitalRx,
        abha,
        doctor: doctor ? { name: doctor.name, qualification: doctor.qualification, registrationNumber: doctor.registrationNumber, specialty: doctor.specialty } : null,
      });
    },
  };
}
