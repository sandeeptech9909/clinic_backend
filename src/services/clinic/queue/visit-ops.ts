import { hasPermission } from "../../../lib/permissions.ts";
import { AppError } from "../../../lib/errors.ts";
import { type ApptPriority, type PatientVitals, type PaymentMode, type PaymentStatus, type StaffRecord } from "../../../domain.ts";
import { clinicOf } from "../../../lib/access.ts";
import { getClinicToday } from "../../../lib/dates.ts";
import { maskPhone } from "../../../lib/phone.ts";
import { listClinicAppointments, listDayAppointments, pageVisitHistory, type VisitHistoryFilter } from "../../../repositories/appointment.repository.ts";
import { findClinicById } from "../../../repositories/clinic.repository.ts";
import { assertClinicStaff, assertDeskPaymentMode, doctorForStaff, type QueueContext } from "./shared.ts";

/** Adding visits from the desk: walk-ins, booked appointments and the appointments list. */
export function createVisitOps(ctx: QueueContext) {
  const { booking } = ctx;
  return {
    async walkIn(
      staff: StaffRecord,
      input: {
        doctorId: string;
        name?: string;
        firstName?: string;
        lastName?: string;
        gender?: "male" | "female" | "other" | null;
        phone: string;
        patientId?: string | null;
        forceNewPatient?: boolean;
        age?: number | null;
        address?: string | null;
        guardianName?: string | null;
        birthDate?: string | null;
        consent: boolean;
        priority?: ApptPriority;
        consultationFee?: number | null;
        paymentStatus?: PaymentStatus;
        paymentMode?: PaymentMode | null;
        vitals?: PatientVitals | null;
        /**
         * "See now": the patient walked straight into an empty room. The walk-in is made and the
         * consultation starts in one step, so a doctor working alone does not queue someone first.
         */
        seeNow?: boolean;
        /** The patient will come back at a free time later today: a booked time, not a place in the line. */
        timeSlot?: string | null;
      },
    ) {
      // A doctor without reception does this for their own queue; doctorForStaff keeps them to it.
      assertClinicStaff(staff);
      const clinicId = clinicOf(staff);
      const clinic = await findClinicById(clinicId);
      assertDeskPaymentMode(clinic?.plan, clinic?.country, input.paymentStatus, input.paymentMode);
      const today = getClinicToday(clinic?.timezone || "Asia/Kolkata");
      if (input.seeNow && input.timeSlot) throw new AppError(400, "Choose either see now or a later time.");
      if (input.seeNow) {
        if (staff.role === "receptionist" || !hasPermission(staff, "doctorDesk")) {
          throw new AppError(403, "Add this walk-in to the queue. Starting a consultation requires a doctor or owner with Doctor Desk access.");
        }
        // Checked before anything is saved: the room must be free, or the doctor finishes first.
        const doctorId = await doctorForStaff(staff, input.doctorId);
        const inRoom = (await listDayAppointments(doctorId, today)).find((row) => row.status === "in_consultation");
        if (inRoom) throw new AppError(409, `Finish #${inRoom.tokenNo} ${inRoom.patientName} first, or add this patient to the line.`);
      }
      const computedName =
        input.name?.trim() ||
        `${input.firstName || ""} ${input.lastName || ""}`.trim() ||
        "Patient";
      const appointment = await booking.bookAndNotify({
        clinicId,
        doctorId: await doctorForStaff(staff, input.doctorId),
        visitDate: today,
        name: computedName,
        firstName: input.firstName,
        lastName: input.lastName,
        gender: input.gender,
        phone: input.phone,
        patientId: input.patientId ?? null,
        forceNewPatient: input.forceNewPatient === true,
        age: input.age ?? null,
        address: input.address,
        guardianName: input.guardianName ?? null,
        birthDate: input.birthDate ?? null,
        source: input.timeSlot ? "web" : "walkin",
        timeSlot: input.timeSlot ?? null,
        seeNow: input.seeNow === true,
        // The desk registers the walk-in either way; the switch decides only WhatsApp messages.
        consent: true,
        noWhatsApp: input.consent === false,
        priority: input.priority,
        consultationFee: input.consultationFee,
        paymentStatus: input.paymentStatus,
        paymentMode: input.paymentMode,
        vitals: input.vitals,
      });
      if (input.seeNow) {
        // The same step the queue uses, so timings, the line and the public page all stay right.
        const queue = this as unknown as { setStatus(staff: StaffRecord, appointmentId: string, status: "in_consultation"): Promise<unknown> };
        await queue.setStatus(staff, appointment.id, "in_consultation");
        return { id: appointment.id, caseId: appointment.caseId, tokenNo: appointment.tokenNo, patientId: appointment.patientId, status: "in_consultation" };
      }
      return {
        id: appointment.id,
        caseId: appointment.caseId,
        tokenNo: appointment.tokenNo,
        patientId: appointment.patientId,
        status: appointment.status,
      };
    },


    async bookAppointment(
      staff: StaffRecord,
      input: {
        doctorId: string;
        visitDate: string;
        name?: string;
        firstName?: string;
        lastName?: string;
        gender?: "male" | "female" | "other" | null;
        phone: string;
        patientId?: string | null;
        forceNewPatient?: boolean;
        age?: number | null;
        address?: string | null;
        guardianName?: string | null;
        birthDate?: string | null;
        source?: "whatsapp" | "walkin" | "web";
        consent?: boolean;
        timeSlot?: string | null;
        priority?: ApptPriority;
        consultationFee?: number | null;
        paymentStatus?: PaymentStatus;
        paymentMode?: PaymentMode | null;
        vitals?: PatientVitals | null;
      },
    ) {
      // A doctor without reception does this for their own queue; doctorForStaff keeps them to it.
      assertClinicStaff(staff);
      const clinic = await findClinicById(clinicOf(staff));
      assertDeskPaymentMode(clinic?.plan, clinic?.country, input.paymentStatus, input.paymentMode);
      const computedName =
        input.name?.trim() ||
        `${input.firstName || ""} ${input.lastName || ""}`.trim() ||
        "Patient";
      const scopedDoctor = await doctorForStaff(staff, input.doctorId);
      const appointment = await booking.bookAndNotify({
        clinicId: clinicOf(staff),
        doctorId: scopedDoctor,
        visitDate: input.visitDate,
        name: computedName,
        firstName: input.firstName,
        lastName: input.lastName,
        gender: input.gender,
        phone: input.phone,
        patientId: input.patientId ?? null,
        forceNewPatient: input.forceNewPatient === true,
        age: input.age ?? null,
        address: input.address,
        guardianName: input.guardianName ?? null,
        birthDate: input.birthDate ?? null,
        source: input.source || "web",
        consent: input.consent ?? true,
        timeSlot: input.timeSlot ?? null,
        priority: input.priority,
        consultationFee: input.consultationFee,
        paymentStatus: input.paymentStatus,
        paymentMode: input.paymentMode,
        vitals: input.vitals,
      });
      const approxWait = Math.max(0, (appointment.tokenNo - 1) * (appointment.avgConsultMinutes || 8));
      return {
        id: appointment.id,
        caseId: appointment.caseId,
        tokenNo: appointment.tokenNo,
        visitDate: appointment.visitDate,
        doctorName: appointment.doctorName,
        patientName: appointment.patientName,
        estWaitMinutes: approxWait,
      };
    },


    async listAppointments(
      staff: StaffRecord,
      filter: { doctorId?: string; visitDate?: string; fromDate?: string; toDate?: string },
    ) {
      assertClinicStaff(staff);
      // A doctor sees only their own visits.
      if (staff.role === "doctor") filter = { ...filter, doctorId: staff.doctorId ?? "none" };
      const clinicId = clinicOf(staff);
      const rows = await listClinicAppointments(clinicId, filter);
      // Extra guard: never surface a visit that was replaced by a newer booking.
      return rows.filter((r) => !r.rescheduledToDate).map((r) => {
        const estWaitMinutes = Math.max(0, (r.tokenNo - 1) * (r.avgConsultMinutes || 8));
        return {
          id: r.id,
          caseId: r.caseId,
          tokenNo: r.tokenNo,
          doctorId: r.doctorId,
          doctorName: r.doctorName,
          patientId: r.patientId,
          patientName: r.patientName,
          patientFirstName: r.patientFirstName ?? null,
          patientLastName: r.patientLastName ?? null,
          patientGender: r.patientGender ?? null,
          patientAge: r.patientAge,
          patientPhoneMasked: maskPhone(r.patientPhone),
          source: r.source,
          status: r.status,
          visitDate: r.visitDate,
          estWaitMinutes,
          avgConsultMinutes: r.avgConsultMinutes || 8,
          followUpDate: r.followUpDate ?? null,
          timeSlot: r.timeSlot ?? null,
          priority: r.priority ?? "normal",
          isHold: r.isHold ?? false,
          holdReason: r.holdReason ?? null,
          patientReply: r.patientReply ?? null,
          patientReplyAt: r.patientReplyAt ?? null,
          online: r.online === true,
          phoneVerified: r.phoneVerified ?? null,
          consultationFee: r.consultationFee ?? null,
          paymentStatus: r.paymentStatus ?? "pending",
          paymentMode: r.paymentMode ?? null,
          advancePaidInr: r.advancePaidInr ?? null,
          paymentSource: r.paymentSource ?? null,
          paidOnline: r.paymentSource === "razorpay",
          vitals: r.vitals ?? null,
          digitalRx: r.digitalRx ?? null,
        };
      });
    },

    /** Every visit in a range, newest first, a page at a time (the History table). A doctor sees their own. */
    async visitHistory(staff: StaffRecord, input: VisitHistoryFilter) {
      assertClinicStaff(staff);
      if (input.fromDate > input.toDate) throw new AppError(400, "The start date is after the end date");
      const days = (Date.parse(input.toDate) - Date.parse(input.fromDate)) / 86_400_000;
      if (days > 366) throw new AppError(400, "Pick a range of up to a year");
      const filter = staff.role === "doctor" ? { ...input, doctorId: staff.doctorId ?? "none" } : input;
      const result = await pageVisitHistory(clinicOf(staff), filter);
      return {
        items: result.rows.map((r) => ({
          caseId: r.caseId!,
          id: r.id,
          tokenNo: r.tokenNo,
          visitDate: r.visitDate,
          timeSlot: r.timeSlot ?? null,
          doctorId: r.doctorId,
          doctorName: r.doctorName,
          patientId: r.patientId,
          patientName: r.patientName,
          patientGender: r.patientGender ?? null,
          patientAge: r.patientAge ?? null,
          patientPhoneMasked: maskPhone(r.patientPhone),
          source: r.source,
          online: r.online === true,
          status: r.status,
          priority: r.priority ?? "normal",
          consultationFee: r.consultationFee ?? null,
          paymentStatus: r.paymentStatus ?? "pending",
          paymentMode: r.paymentMode ?? null,
          createdAt: r.createdAt,
          arrivedAt: r.arrivedAt ?? null,
        })),
        total: result.total,
        page: input.page,
        pageSize: input.pageSize,
        byStatus: result.byStatus,
        bySource: result.bySource,
      };
    },
  };
}
