import type {
  ApptPriority,
  ApptStatus,
  PatientVitals,
  PaymentMode,
  PaymentStatus,
  PrescriptionItem,
  RxLanguage,
  StaffRecord,
} from "../../domain.ts";
import { clinicOf } from "../../lib/access.ts";
import type { createQueueService } from "../../services/clinic/queue.service.ts";
import type { createBookingService } from "../../services/clinic/booking.service.ts";

type QueueService = ReturnType<typeof createQueueService>;
type BookingService = ReturnType<typeof createBookingService>;
type ActorFn = (header: string | undefined) => Promise<StaffRecord>;

export function createQueueController(queue: QueueService, booking: BookingService, actor: ActorFn) {
  return {
    dashboardOverview: async (header: string | undefined, date?: string) =>
      queue.dashboardOverview(await actor(header), date),
    queue: async (header: string | undefined, doctorId: string, date: string) =>
      queue.queue(await actor(header), doctorId, date),
    walkIn: async (
      header: string | undefined,
      body: {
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
        seeNow?: boolean;
        timeSlot?: string | null;
      },
    ) => queue.walkIn(await actor(header), body),
    remindNext: async (header: string | undefined, appointmentId: string) => queue.remindNext(await actor(header), appointmentId),
    remindPayment: async (header: string | undefined, appointmentId: string) =>
      queue.remindPayment(await actor(header), appointmentId),
    setStatus: async (header: string | undefined, appointmentId: string, status: ApptStatus, expectedStatus?: "booked") =>
      queue.setStatus(await actor(header), appointmentId, status, expectedStatus),
    cancelVisit: async (header: string | undefined, appointmentId: string) => {
      const staff = await actor(header);
      const clinicId = clinicOf(staff);
      await booking.cancel(clinicId, appointmentId, staff.role === "doctor" ? (staff.doctorId ?? "none") : undefined, {
        notifyPatient: true,
      });
      await booking.flush(clinicId);
      return { ok: true as const };
    },
    rescheduleVisit: async (
      header: string | undefined,
      appointmentId: string,
      body: { visitDate: string; timeSlot?: string | null },
    ) => {
      const staff = await actor(header);
      const clinicId = clinicOf(staff);
      const id = await booking.reschedule(
        clinicId,
        appointmentId,
        body.visitDate,
        staff.role === "doctor" ? (staff.doctorId ?? "none") : undefined,
        body.timeSlot,
        { byDesk: true },
      );
      await booking.flush(clinicId);
      return { id };
    },
    delay: async (header: string | undefined, doctorId: string, minutes: number) =>
      queue.delay(await actor(header), doctorId, minutes),
    nextPatient: async (header: string | undefined, doctorId: string) =>
      queue.nextPatient(await actor(header), doctorId),
    pauseQueue: async (header: string | undefined, doctorId: string, body: { paused: boolean; finishCurrent?: boolean; note?: string | null; backInMinutes?: number | null }) =>
      queue.pauseQueue(await actor(header), doctorId, body),
    finishWithFollowUp: async (
      header: string | undefined,
      appointmentId: string,
      body: { followUpDays?: number; followUpDate?: string; notes?: string },
    ) => queue.finishWithFollowUp(await actor(header), appointmentId, body),
    handoff: async (
      header: string | undefined,
      appointmentId: string,
      body: { targetDoctorId: string; notes?: string },
    ) => queue.handoff(await actor(header), appointmentId, body),
    handoffDay: async (header: string | undefined, doctorId: string, targetDoctorId: string) =>
      queue.handoffDay(await actor(header), doctorId, targetDoctorId),
    bookAppointment: async (
      header: string | undefined,
      body: {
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
    ) => queue.bookAppointment(await actor(header), body),
    listAppointments: async (
      header: string | undefined,
      filter: { doctorId?: string; visitDate?: string; fromDate?: string; toDate?: string },
    ) => queue.listAppointments(await actor(header), filter),
    visitHistory: async (header: string | undefined, input: Parameters<typeof queue.visitHistory>[1]) =>
      queue.visitHistory(await actor(header), input),
    doctorSlots: async (header: string | undefined, doctorId: string, date: string) =>
      queue.doctorSlots(await actor(header), doctorId, date),
    availableDoctorDays: async (header: string | undefined, doctorId: string) =>
      queue.availableDoctorDays(await actor(header), doctorId),
    setPriority: async (header: string | undefined, appointmentId: string, priority: ApptPriority) =>
      queue.setPriority(await actor(header), appointmentId, priority),
    setHold: async (
      header: string | undefined,
      appointmentId: string,
      body: { isHold: boolean; holdReason?: string | null },
    ) => queue.setHold(await actor(header), appointmentId, body.isHold, body.holdReason),
    setVitals: async (header: string | undefined, appointmentId: string, vitals: PatientVitals) =>
      queue.setVitals(await actor(header), appointmentId, vitals),
    setPayment: async (
      header: string | undefined,
      appointmentId: string,
      payment: { consultationFee?: number | null; paymentStatus: PaymentStatus; paymentMode?: PaymentMode | null },
    ) => queue.setPayment(await actor(header), appointmentId, payment),
    setBillingLines: async (
      header: string | undefined,
      appointmentId: string,
      lines: Array<{ kind?: "consultation" | "procedure" | "addon" | "other"; description: string; amountInr: number }>,
    ) => queue.setBillingLines(await actor(header), appointmentId, lines),
    invoicePdf: async (header: string | undefined, appointmentId: string) =>
      queue.invoicePdf(await actor(header), appointmentId),
    creditNotePdf: async (header: string | undefined, appointmentId: string) =>
      queue.creditNotePdf(await actor(header), appointmentId),
    sendReceipt: async (header: string | undefined, appointmentId: string) =>
      queue.sendReceipt(await actor(header), appointmentId),
    dayCloseSummary: async (header: string | undefined, date?: string) =>
      queue.dayCloseSummary(await actor(header), date),
    closeDay: async (
      header: string | undefined,
      body: { date?: string; note?: string | null; cashCountedInr?: number | null },
    ) => queue.closeDay(await actor(header), body),
    refundRiskList: async (header: string | undefined, date?: string) =>
      queue.refundRiskList(await actor(header), date),
    setRefundOutside: async (
      header: string | undefined,
      appointmentId: string,
      body: { done: boolean; note?: string | null },
    ) => queue.setRefundOutside(await actor(header), appointmentId, body),
    overpayRiskList: async (header: string | undefined, date?: string) =>
      queue.overpayRiskList(await actor(header), date),
    setOverpayCleared: async (
      header: string | undefined,
      appointmentId: string,
      body: { done: boolean; note?: string | null },
    ) => queue.setOverpayCleared(await actor(header), appointmentId, body),
    addDayExpense: async (
      header: string | undefined,
      body: {
        date?: string;
        label: string;
        amountInr: number;
        mode?: "cash" | "upi" | "other";
        note?: string | null;
      },
    ) => queue.addDayExpense(await actor(header), body),
    removeDayExpense: async (header: string | undefined, body: { date?: string; expenseId: string }) =>
      queue.removeDayExpense(await actor(header), body),
    dueAgingList: async (header: string | undefined) => queue.dueAgingList(await actor(header)),
    patientDuesList: async (header: string | undefined) => queue.patientDuesList(await actor(header)),
    settlementPdf: async (header: string | undefined, date?: string) =>
      queue.settlementPdf(await actor(header), date),
    savePrescription: async (
      header: string | undefined,
      appointmentId: string,
      rx: { accentColor?: string; complaints?: string; diagnosis?: string; advice?: string; followUpDays?: number; medicines: PrescriptionItem[]; language?: RxLanguage; doseReminders?: boolean; registrationNumber?: string },
    ) => queue.savePrescription(await actor(header), appointmentId, rx),
  };
}
