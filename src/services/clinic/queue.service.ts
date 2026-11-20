import { cachedRead } from "../../lib/sync-cache.ts";
import { createHash } from "node:crypto";

import { transaction } from "../../db/database.ts";
import { recordConsent, recordPatientView } from "./patient-privacy.service.ts";
import {
  PLAN_LIMITS,
  effectiveAutomation,
  isDeskModeAllowed,
  type ApptPriority,
  type ApptStatus,
  type ClinicCountry,
  type ClinicPlan,
  type DigitalRx,
  type PatientVitals,
  type PaymentMode,
  type PaymentStatus,
  type PrescriptionItem,
  type StaffRecord,
  doctorNameWithoutTitle,
} from "../../domain.ts";
import { clinicOf } from "../../lib/access.ts";
import { AppError } from "../../lib/errors.ts";
import { assertActiveSubscription } from "../../lib/subscription.ts";
import { addDays, addMonths, formatClinicDate, getClinicToday, isValidIsoDate, weekdayOf } from "../../lib/dates.ts";
import { outreachFlagOn } from "../../whatsapp/template-catalog.ts";
import { assertRateLimit } from "../../lib/rate-limit.ts";
import { createTtlCache } from "../../lib/ttl-cache.ts";
import { maskPhone, toE164 } from "../../lib/phone.ts";
import { longestCourseDays, readRxToken } from "../../lib/rx-link.ts";
import { readInvoiceToken } from "../../lib/invoice-link.ts";
import {
  autoClosePastAppointments,
  countActive,
  countCompletedByDoctorIds,
  findAppointment,
  findAppointmentById,
  insertAppointment,
  listClinicAppointments,
  listClinicPendingPaymentAppointments,
  markFollowUpBooked,
  listDayAppointments,
  listPatientVisits,
  nextToken,
  recordFollowUp,
  savePrescription,
  scheduleRefill,
  updateHold,
  markRefundOutside,
  markOverpayCleared,
  updateBillingLines,
  setCreditNoteDocumentId,
  updatePayment,
  updatePriority,
  updateStatus,
  updateVitals,
  type BillingLine,
} from "../../repositories/appointment.repository.ts";
import { writeAudit } from "../../repositories/audit.repository.ts";
import { findClinicById, findClinicBySlug } from "../../repositories/clinic.repository.ts";
import { findDoctor, findLeave, getPause, listDoctors, listSchedules, setDelay, setPause } from "../../repositories/doctor.repository.ts";
import {
  findPatient,
  findLikelyPatientOnPhone,
  insertPatientOrFindExisting,
  findPatientByPhoneAndName,
  findPatientsByPhone,
  searchPatients,
  setPatientRecall,
  softDeletePatient,
  updatePatientDetails,
  pagePatients,
  type PatientGenderFilter,
  type PatientSort,
} from "../../repositories/patient.repository.ts";
import {
  chatPhones,
  clearAdvancePaymentReceipt,
  listMessages,
  recentInboundPhones,
} from "../../repositories/message.repository.ts";
import { collection, mongoOptions } from "../../db/database.ts";
import { logicalTemplateName, templateNameFamily } from "../../whatsapp/template-catalog.ts";
import type { AppointmentRecord } from "../../repositories/appointment.repository.ts";
import type { ClinicRecord } from "../../repositories/clinic.repository.ts";
import { renderPrescriptionPdf } from "./rx-pdf.service.ts";
import { describeDay, orderedActive, queueTurnAlerts, type createBookingService } from "./booking.service.ts";
import type { NotificationService } from "../whatsapp/notification.service.ts";

type BookingService = ReturnType<typeof createBookingService>;

const transitions: Record<string, ApptStatus[]> = {
  booked: ["arrived", "in_consultation", "no_show", "cancelled"],
  arrived: ["in_consultation", "no_show", "cancelled"],
  in_consultation: ["done", "arrived", "no_show", "cancelled"],
};

type PublicSnapshot = {
  base: {
    clinicName: string;
    clinicLogoUrl: string | null;
    country: string;
    currency: string;
    currencySymbol: string;
    dateFormat: string;
    timezone: string;
    doctorName: string;
    doctorSpecialty: string | null;
    doctorPhotoUrl: string | null;
    roomNumber: string | null;
    /** The doctor has stepped out (rounds, a break): nobody is called until they are back. */
    doctorAway: boolean;
    nowServing: number | null;
    nowServingPatientName: string | null;
    recentCompleted: number[];
    lastCalled: number | null;
    waitingTokens: number[];
    waitingList: Array<{
      tokenNo: number;
      patientName: string;
      gender: string | null;
      age: number | null;
      status: string;
      position: number;
      priority: string;
      isHold: boolean;
    }>;
  };
  rows: Array<{ id: string; tokenNo: number; status: string; activeIndex: number }>;
  avgConsultMinutes: number;
  delayMinutes: number;
};

/** "Ravi Kumar Sharma" becomes "R. K. S." so a public screen never shows a full patient name. */
function initialsOf(name: string) {
  const letters = name
    .trim()
    .split(/\s+/)
    .filter(Boolean)
    .map((part) => `${part.charAt(0).toUpperCase()}.`);
  return letters.length > 0 ? letters.join(" ") : "Patient";
}

// Closing past visits writes to the database. Doing it on every 2 second poll is wasteful,
// so each clinic runs it at most once a minute per clinic day.
const AUTO_CLOSE_INTERVAL_MS = 60_000;
const lastAutoClose = new Map<string, number>();

/** Cached reads are dropped on every change anyway; this only bounds how long an idle copy lives. */
const CACHE_TTL_MS = 2 * 60_000;

async function autoCloseThrottled(clinicId: string, today: string) {
  const key = `${clinicId}:${today}`;
  const now = Date.now();
  const last = lastAutoClose.get(key);
  if (last !== undefined && now - last < AUTO_CLOSE_INTERVAL_MS) return;
  if (lastAutoClose.size > 5_000) lastAutoClose.clear();
  lastAutoClose.set(key, now);
  await autoClosePastAppointments(clinicId, today);
}

export type QueueServiceOptions = {
  /** Show full patient names, ages, and genders on the public queue page. Off by default. */
  publicQueueExposeNames?: boolean;
  /** Patient-facing link to the prescription PDF. Without it the WhatsApp summary has no link. */
  rxLink?: (appointmentId: string) => string;
  /** Patient-facing link to the payment receipt / GST invoice PDF. */
  invoiceLink?: (appointmentId: string) => string;
};

/** Only courses this long get a refill reminder. A 5-day antibiotic course simply ends. */
const MIN_REFILL_COURSE_DAYS = 14;
const REFILL_LEAD_DAYS = 3;

export function createQueueService(
  booking: BookingService,
  notifications: NotificationService,
  options: QueueServiceOptions = {},
) {
  const publicSnapshots = createTtlCache<PublicSnapshot>(2_000);
  return {
    async queue(staff: StaffRecord, doctorId: string, visitDate: string) {
      const clinicId = clinicOf(staff);
      const clinic = await findClinicById(clinicId);
      const today = getClinicToday(clinic?.timezone || "Asia/Kolkata");
      if (visitDate >= today) {
        await autoCloseThrottled(clinicId, today);
      }
      const scopedDoctor = await doctorForStaff(staff, doctorId);
      // Same answer for every desk role; served from cache until this clinic's queue changes.
      return cachedRead(clinicId, ["queue", "doctors"], `queue:${scopedDoctor}:${visitDate}`, CACHE_TTL_MS, async () => {
      const day = await describeDay(clinicId, scopedDoctor, visitDate);
      const active = orderedActive(day.rows);
      const waitingRows = active.filter((row) => row.status === "booked" || row.status === "arrived");
      // When each waiting patient was told their turn is close, and asked to come in now.
      const alerts = await turnMessagesFor(clinicId, waitingRows.map((row) => row.id));
      return {
        doctor: { id: day.doctor.id, name: day.doctor.name },
        delayMinutes: day.delay,
        paused: day.paused,
        nowServing: day.serving ? toCard(day.serving, active, day.delay) : null,
        waiting: waitingRows.map((row) => ({
          ...toCard(row, active, day.delay),
          hasWhatsApp: Boolean(row.patientPhone) && !row.noWhatsApp,
          alertedAt: alerts.get(row.id)?.alertedAt ?? null,
          remindedAt: alerts.get(row.id)?.remindedAt ?? null,
        })),
        done: day.rows
          .filter((row) => row.status === "done" || row.status === "no_show" || row.status === "cancelled")
          .map((row) => toCard(row, active, day.delay)),
      };
      });
    },

    async dashboardOverview(staff: StaffRecord, targetDate?: string) {
      const clinicId = clinicOf(staff);
      const clinic = await findClinicById(clinicId);
      const today = getClinicToday(clinic?.timezone || "Asia/Kolkata");
      await autoCloseThrottled(clinicId, today);
      const date = targetDate || today;
      // A doctor sees only their own lane, so their copy is cached apart from the desk's.
      const scope = staff.role === "doctor" && staff.doctorId ? staff.doctorId : "desk";
      return cachedRead(clinicId, ["queue", "doctors"], `dashboard:${date}:${scope}`, CACHE_TTL_MS, async () => {
      const allDoctors = await listDoctors(clinicId);
      const scopedDoctors = allDoctors.filter(
        (doc) => doc.isActive && (staff.role !== "doctor" || !staff.doctorId || doc.id === staff.doctorId),
      );

      const lanes = [];
      const servingList = [];
      const waitingCards = [];
      let doneCount = 0;
      let delayedCount = 0;
      let totalConsultMinutes = 0;

      const days = await Promise.all(scopedDoctors.map((doctor) => describeDay(clinicId, doctor.id, date)));
      const completedTotals = await countCompletedByDoctorIds(scopedDoctors.map((doctor) => doctor.id));
      let patientsCheckedTotal = 0;
      for (const [index, doctor] of scopedDoctors.entries()) {
        const day = days[index];
        if (!day) continue;
        const active = orderedActive(day.rows);
        const nowServingCard = day.serving ? toCard(day.serving, active, day.delay) : null;
        const waiting = active
          .filter((row) => row.status === "booked" || row.status === "arrived")
          .map((row) => toCard(row, active, day.delay));
        // Closed visits stay on the board (cancelled / no-show included); "checked/done" KPIs count only status=done.
        const done = day.rows
          .filter((row) => row.status === "done" || row.status === "no_show" || row.status === "cancelled")
          .map((row) => toCard(row, active, day.delay));
        const checkedToday = day.rows.filter((row) => row.status === "done").length;
        const patientsChecked = completedTotals.get(doctor.id) ?? 0;
        patientsCheckedTotal += patientsChecked;

        const docSummary = {
          id: doctor.id,
          name: doctor.name,
          specialty: doctor.specialty ?? null,
          avgConsultMinutes: doctor.avgConsultMinutes || 8,
          roomNumber: doctor.roomNumber ?? null,
          qualification: doctor.qualification ?? null,
          experienceYears: doctor.experienceYears ?? null,
          photoUrl: doctor.photoUrl ?? null,
        };

        if (day.delay > 0) delayedCount++;
        doneCount += checkedToday;
        totalConsultMinutes += doctor.avgConsultMinutes || 8;

        if (nowServingCard) {
          servingList.push({ doctor: docSummary, card: nowServingCard });
        }

        for (const card of waiting) {
          waitingCards.push({ doctor: docSummary, card });
        }

        lanes.push({
          doctor: docSummary,
          delayMinutes: day.delay,
          paused: day.paused,
          nowServing: nowServingCard,
          waiting,
          done,
          patientsCheckedTotal: patientsChecked,
        });
      }

      const waitingCount = waitingCards.length;
      const servingCount = servingList.length;
      const totalToday = waitingCount + servingCount + doneCount;
      const completionRate = totalToday > 0 ? Math.round((doneCount / totalToday) * 100) : 0;
      const whatsappWaiting = waitingCards.filter((c) => c.card.source === "whatsapp").length;
      const walkinWaiting = waitingCards.filter((c) => c.card.source === "walkin").length;
      const webWaiting = waitingCards.filter((c) => c.card.source === "web").length;
      const avgConsultMinutes =
        scopedDoctors.length > 0 ? Math.round(totalConsultMinutes / scopedDoctors.length) : 8;

      const nextUp = waitingCards.slice(0, 6);

      return {
        date,
        summary: {
          waiting: waitingCount,
          serving: servingCount,
          done: doneCount,
          delayedLanes: delayedCount,
          whatsappWaiting,
          walkinWaiting,
          webWaiting,
          totalToday,
          completionRate,
          avgConsultMinutes,
          patientsCheckedTotal,
        },
        serving: servingList,
        nextUp,
        lanes,
      };
      });
    },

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
        guardianName?: string | null;
        consent: boolean;
        priority?: ApptPriority;
        consultationFee?: number | null;
        paymentStatus?: PaymentStatus;
        paymentMode?: PaymentMode | null;
        vitals?: PatientVitals | null;
      },
    ) {
      // A doctor without reception does this for their own queue; doctorForStaff keeps them to it.
      assertClinicStaff(staff);
      const clinicId = clinicOf(staff);
      const clinic = await findClinicById(clinicId);
      assertDeskPaymentMode(clinic?.plan, clinic?.country, input.paymentStatus, input.paymentMode);
      const today = getClinicToday(clinic?.timezone || "Asia/Kolkata");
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
        guardianName: input.guardianName ?? null,
        source: "walkin",
        // The desk registers the walk-in either way; the switch decides only WhatsApp messages.
        consent: true,
        noWhatsApp: input.consent === false,
        priority: input.priority,
        consultationFee: input.consultationFee,
        paymentStatus: input.paymentStatus,
        paymentMode: input.paymentMode,
        vitals: input.vitals,
      });
      return {
        id: appointment.id,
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
        guardianName?: string | null;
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
        guardianName: input.guardianName ?? null,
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

    async availableDoctorDays(staff: StaffRecord, doctorId: string) {
      // A doctor without reception does this for their own queue; doctorForStaff keeps them to it.
      assertClinicStaff(staff);
      const scopedDoctor = await doctorForStaff(staff, doctorId);
      return booking.getAvailableDays(clinicOf(staff), scopedDoctor);
    },

    /**
     * "You are next": the doctor or desk asks a waiting patient to come in now. Once per visit; a
     * patient already at the clinic, or one with no WhatsApp number, is not messaged.
     */
    async remindNext(staff: StaffRecord, appointmentId: string) {
      const clinic = await findClinicById(clinicOf(staff));
      if (clinic) assertActiveSubscription(clinic);
      const appointment = await findAppointment(clinicOf(staff), appointmentId);
      if (!appointment) throw new AppError(404, "Visit not found");
      await doctorForStaff(staff, appointment.doctorId);
      if (appointment.status === "arrived") throw new AppError(409, "This patient is already at the clinic.");
      if (appointment.status !== "booked") throw new AppError(409, "Only a patient still waiting can be reminded.");
      if (appointment.visitDate !== getClinicToday(clinic?.timezone || "Asia/Kolkata")) throw new AppError(409, "This visit is not today.");
      if (!appointment.patientPhone) throw new AppError(400, "This patient has no WhatsApp number. Please call them.");
      if (appointment.noWhatsApp) throw new AppError(400, "This patient asked for no WhatsApp messages. Please call them.");
      // Queued or sent already (a quick second tap): once is enough.
      if ((await turnMessagesFor(clinicOf(staff), [appointment.id])).get(appointment.id)?.remindedAt) return { ok: true as const, alreadySent: true };
      const doctor = await findDoctor(clinicOf(staff), appointment.doctorId);
      let queued: Awaited<ReturnType<typeof notifications.queueTemplate>>;
      try {
        queued = await notifications.queueTemplate({
        clinicId: clinicOf(staff),
        appointmentId: appointment.id,
        template: "turn_reminder",
        to: appointment.patientPhone,
        params: [
          appointment.patientName,
          doctor?.name ?? appointment.doctorName,
          String(appointment.tokenNo),
          notifications.queueLink(clinic?.slug ?? "", appointment.doctorId, appointment.tokenNo),
        ],
        });
      } catch (error) {
        // Two taps at once: the other one already queued it.
        if (error instanceof Error && /E11000|duplicate key/i.test(error.message)) return { ok: true as const, alreadySent: true };
        throw error;
      }
      if (queued.skipped === "off") throw new AppError(409, "Turn messages are switched off in Settings → Messages.");
      if (queued.skipped === "credits") throw new AppError(409, "No WhatsApp credits left this month. Add credits in Settings.");
      await notifications.deliverQueued(clinicOf(staff));
      return { ok: true as const, alreadySent: false };
    },

    /**
     * Due fee: desk asks the patient on WhatsApp to pay (Razorpay link, UPI id, or pay at desk).
     * Once per visit. Amount is remaining after any online advance.
     */
    async remindPayment(staff: StaffRecord, appointmentId: string) {
      assertDesk(staff);
      const clinic = await findClinicById(clinicOf(staff));
      if (clinic) assertActiveSubscription(clinic);
      const appointment = await findAppointment(clinicOf(staff), appointmentId);
      if (!appointment) throw new AppError(404, "Visit not found");
      await doctorForStaff(staff, appointment.doctorId);
      const today = getClinicToday(clinic?.timezone || "Asia/Kolkata");
      // Today or past Due (aging list). Future visits wait until the day.
      if (appointment.visitDate > today) {
        throw new AppError(409, "Payment reminders are for today’s or past Due visits.");
      }
      if (appointment.status === "cancelled" || appointment.status === "no_show") {
        throw new AppError(409, "This visit is closed. Open a new booking if they still need to pay.");
      }
      if (!["booked", "arrived", "in_consultation", "done"].includes(appointment.status)) {
        throw new AppError(409, "This visit cannot take a payment reminder right now.");
      }
      if (appointment.paymentStatus === "paid" || appointment.paymentStatus === "free") {
        throw new AppError(409, "This visit is already paid.");
      }
      const fee = appointment.consultationFee ?? 0;
      const advance = appointment.advancePaidInr ?? 0;
      const amount = Math.max(0, Math.round((fee - advance) * 100) / 100);
      if (fee <= 0) throw new AppError(400, "No fee is set on this visit.");
      if (amount <= 0) throw new AppError(409, "Nothing left to collect — advance already covers the fee.");
      if (!appointment.patientPhone) throw new AppError(400, "This patient has no WhatsApp number. Please call them.");
      if (appointment.noWhatsApp) throw new AppError(400, "This patient asked for no WhatsApp messages. Please call them.");
      if ((await paymentReminderSent(clinicOf(staff), appointment.id))) {
        const prior = await latestOutboundDelivery(clinicOf(staff), appointment.id, "visit_payment_due");
        return { ok: true as const, alreadySent: true, delivery: prior.status, failReason: prior.failReason };
      }
      if (clinic && !effectiveAutomation(clinic.plan, clinic.automation).paymentReminder) {
        throw new AppError(409, "Payment reminders are switched off in Settings → Messages.");
      }

      let payHint = "at the desk (cash or UPI)";
      if (clinic && PLAN_LIMITS[clinic.plan || "starter"].allowDeskUpi) {
        const { createVisitPaymentLink, clinicHasRazorpay } = await import("./clinic-razorpay.service.ts");
        if (clinicHasRazorpay(clinic)) {
          const link = await createVisitPaymentLink({
            clinic,
            appointmentId: appointment.id,
            amountInr: amount,
            patientName: appointment.patientName,
            patientPhone: appointment.patientPhone,
            description: `${clinic.name} · token ${appointment.tokenNo}`,
          });
          if (link) payHint = link;
        }
        if (payHint === "at the desk (cash or UPI)" && clinic.deskUpiVpa) {
          payHint = `UPI ${clinic.deskUpiVpa} (₹${amount.toLocaleString("en-IN")})`;
        }
      }

      let queued: Awaited<ReturnType<typeof notifications.queueTemplate>>;
      try {
        queued = await notifications.queueTemplate({
          clinicId: clinicOf(staff),
          appointmentId: appointment.id,
          template: "visit_payment_due",
          to: appointment.patientPhone,
          params: [
            appointment.patientName,
            `₹${amount.toLocaleString("en-IN")}`,
            clinic?.name ?? "Clinic",
            String(appointment.tokenNo),
            payHint,
          ],
        });
      } catch (error) {
        if (error instanceof Error && /E11000|duplicate key/i.test(error.message)) {
          const prior = await latestOutboundDelivery(clinicOf(staff), appointment.id, "visit_payment_due");
          return { ok: true as const, alreadySent: true, delivery: prior.status, failReason: prior.failReason };
        }
        throw error;
      }
      if (queued.skipped === "off") throw new AppError(409, "Payment reminders are switched off in Settings → Messages.");
      if (queued.skipped === "credits") throw new AppError(409, "No WhatsApp credits left this month. Add credits in Settings.");
      // Desk action: send this message now (do not only enqueue — toast would always say "queued").
      if (queued.id) {
        try {
          await notifications.sendOne(queued.id);
        } catch {
          // Failure is stored on the message row; delivery status below tells the desk.
        }
      } else {
        await notifications.deliverQueued(clinicOf(staff));
      }
      const delivery = await latestOutboundDelivery(clinicOf(staff), appointment.id, "visit_payment_due");
      return { ok: true as const, alreadySent: false, delivery: delivery.status, failReason: delivery.failReason };
    },

    async setStatus(staff: StaffRecord, appointmentId: string, status: ApptStatus) {
      const clinic = await findClinicById(clinicOf(staff));
      if (clinic) assertActiveSubscription(clinic);
      const appointment = await findAppointment(clinicOf(staff), appointmentId);
      if (!appointment) throw new AppError(404, "Visit not found");
      await doctorForStaff(staff, appointment.doctorId);
      const allowed = transitions[appointment.status] ?? [];
      if (!allowed.includes(status)) throw new AppError(400, "That status change is not allowed");
      if (
        (status === "arrived" || status === "in_consultation") &&
        appointment.visitDate > getClinicToday(clinic?.timezone || "Asia/Kolkata")
      ) {
        throw new AppError(400, "This visit is booked for a later date. Reschedule it to today first.");
      }
      if (status === "in_consultation") {
        const serving = (await listDayAppointments(appointment.doctorId, appointment.visitDate)).find(
          (row) => row.status === "in_consultation",
        );
        if (serving) throw new AppError(409, "Finish the current consultation first");
      }
      const now = new Date().toISOString();
      await transaction(async () => {
        // Only change the row if nobody else moved it since we read it.
        const changed = await updateStatus(
          appointment.id,
          status,
          {
            arrivedAt: status === "arrived" ? now : null,
            startedAt: status === "in_consultation" ? now : null,
            completedAt: status === "done" || status === "no_show" || status === "cancelled" ? now : null,
          },
          appointment.status,
        );
        if (!changed) throw new AppError(409, "This visit was just updated by someone else. Refresh and try again.");
        if (status === "arrived") {
          const { pushClinicInbox, pushDoctorWaiting } = await import("../inbox.notify.ts");
          await pushClinicInbox({
            clinicId: clinicOf(staff),
            type: "arrival",
            title: "Patient arrived",
            body: `Token ${appointment.tokenNo} · ${appointment.patientName}`,
            href: "/app/queue",
          });
          await pushDoctorWaiting({
            clinicId: clinicOf(staff),
            doctorId: appointment.doctorId,
            appointmentId: appointment.id,
            tokenNo: appointment.tokenNo,
            patientName: appointment.patientName,
          });
        }
        // A patient waiting outside or in the car hears it is their turn. Sent once per visit.
        if (status === "in_consultation" && appointment.patientPhone) {
          const doctor = await findDoctor(clinicOf(staff), appointment.doctorId);
          await notifications.queueTemplate({
            clinicId: clinicOf(staff),
            appointmentId: appointment.id,
            template: "your_turn",
            to: appointment.patientPhone,
            params: [appointment.patientName, doctor?.name ?? appointment.doctorName, String(appointment.tokenNo)],
          });
        }
        // Starting a visit moves the line forward just as finishing one does.
        if (status === "in_consultation" || status === "done" || status === "no_show" || status === "cancelled") {
          await queueTurnAlerts(notifications, clinicOf(staff), appointment.doctorId, appointment.visitDate);
        }
        if (status === "done" && appointment.patientPhone) {
          const doctor = await findDoctor(clinicOf(staff), appointment.doctorId);
          const docName = doctor?.name ?? "Doctor";
          const clinicRow = clinic ?? (await findClinicById(clinicOf(staff)));
          const planLimits = PLAN_LIMITS[clinicRow?.plan || "starter"];
          // Review / CSAT ping is Pro+ (allowGoogleReview).
          if (planLimits.allowGoogleReview && clinicRow?.googleReviewUrl) {
            await notifications.queueTemplate({
              clinicId: clinicOf(staff),
              appointmentId: appointment.id,
              template: "nps_feedback",
              to: appointment.patientPhone,
              params: [appointment.patientName, doctorNameWithoutTitle(docName), clinicRow.googleReviewUrl],
            });
          }
        }
        // Desk marked missed → rebook WhatsApp now (cron still catches auto-closed no-shows).
        if (status === "no_show" && appointment.patientPhone) {
          const clinicRow = clinic ?? (await findClinicById(clinicOf(staff)));
          if (clinicRow?.automation?.noShowRebook && (outreachFlagOn() || !process.env.WHATSAPP_TOKEN)) {
            const day = formatClinicDate(appointment.visitDate, clinicRow.dateFormat, { monthStyle: "short" });
            await notifications.queueTemplate({
              clinicId: clinicOf(staff),
              appointmentId: appointment.id,
              template: clinicRow.kind === "lab" ? "lab_missed" : "no_show_rebook",
              to: appointment.patientPhone,
              params:
                clinicRow.kind === "lab"
                  ? [appointment.patientName.split(" ")[0] ?? appointment.patientName, clinicRow.name, day, "your tests"]
                  : [appointment.patientName, doctorNameWithoutTitle(appointment.doctorName), day],
            });
          }
        }
      });
      await notifications.deliverQueued(clinicOf(staff));
      // Lobby TV / public queue poll from a short TTL cache — drop it when the desk moves a visit.
      publicSnapshots.clear();
      return { ok: true as const };
    },

    async finishWithFollowUp(
      staff: StaffRecord,
      appointmentId: string,
      followUp: { followUpDays?: number; followUpDate?: string; notes?: string },
    ) {
      const appointment = await findAppointment(clinicOf(staff), appointmentId);
      if (!appointment) throw new AppError(404, "Visit not found");
      await doctorForStaff(staff, appointment.doctorId);

      const clinicNow = await findClinicById(clinicOf(staff));
      const today = getClinicToday(clinicNow?.timezone || "Asia/Kolkata");
      let computedDate: string | null = null;
      if (followUp.followUpDate) {
        if (!isValidIsoDate(followUp.followUpDate)) throw new AppError(400, "Enter a valid follow-up date");
        if (followUp.followUpDate < today) throw new AppError(400, "Follow-up date cannot be in the past");
        computedDate = followUp.followUpDate;
      } else if (followUp.followUpDays && followUp.followUpDays > 0) {
        computedDate = addDays(today, followUp.followUpDays);
      }

      await this.setStatus(staff, appointmentId, "done");
      if (computedDate || followUp.notes) {
        await recordFollowUp(appointmentId, computedDate, followUp.notes ?? null);
      }

      // When a recall date is set, also book the next visit (completed visit stays on record).
      let nextAppointmentId: string | null = null;
      let nextTokenNo: number | null = null;
      let nextBooked = false;
      if (computedDate) {
        try {
          const next = await booking.bookAndNotify({
            clinicId: clinicOf(staff),
            doctorId: appointment.doctorId,
            visitDate: computedDate,
            name: appointment.patientName,
            firstName: appointment.patientFirstName,
            lastName: appointment.patientLastName,
            gender: appointment.patientGender,
            phone: appointment.patientPhone,
            age: appointment.patientAge,
            source: "web",
            consent: true,
            timeSlot: null,
          });
          nextAppointmentId = next.id;
          nextTokenNo = next.tokenNo;
          nextBooked = true;
          // The next visit exists, so the recall message asking them to book must not go out.
          await markFollowUpBooked(appointmentId);
        } catch {
          // Leave / full day / schedule gaps must not undo discharge — desk can book next from Appointments.
          nextBooked = false;
        }
      }

      return {
        ok: true as const,
        appointmentId,
        followUpDate: computedDate,
        nextAppointmentId,
        nextTokenNo,
        nextBooked,
      };
    },

    async handoff(
      staff: StaffRecord,
      appointmentId: string,
      input: { targetDoctorId: string; notes?: string },
    ) {
      const clinic = await findClinicById(clinicOf(staff));
      if (clinic) assertActiveSubscription(clinic);
      const sourceAppt = await findAppointment(clinicOf(staff), appointmentId);
      if (!sourceAppt) throw new AppError(404, "Source visit not found");
      await doctorForStaff(staff, sourceAppt.doctorId);
      if (!["booked", "arrived", "in_consultation"].includes(sourceAppt.status)) {
        throw new AppError(400, "Only a visit that is still open can be handed off");
      }
      if (sourceAppt.visitDate !== getClinicToday(clinic?.timezone || "Asia/Kolkata")) {
        throw new AppError(400, "Only today's visits can be handed off. Reschedule other days instead.");
      }

      const targetDoctor = await findDoctor(clinicOf(staff), input.targetDoctorId);
      if (!targetDoctor) throw new AppError(404, "Destination doctor not found");
      if (!targetDoctor.isActive) throw new AppError(400, "Destination doctor is not active");
      if (targetDoctor.id === sourceAppt.doctorId) throw new AppError(400, "Choose a different doctor");

      const today = getClinicToday(clinic?.timezone || "Asia/Kolkata");
      const daySchedules = (await listSchedules(targetDoctor.id)).filter((row) => row.weekday === weekdayOf(today));
      if (daySchedules.length === 0) throw new AppError(400, "The destination doctor does not work today");
      if (await findLeave(targetDoctor.id, today)) throw new AppError(400, "The destination doctor is on leave today");
      const totalMaxTokens = daySchedules.reduce((sum, s) => sum + s.maxTokens, 0);
      if ((await countActive(targetDoctor.id, today)) >= totalMaxTokens) {
        throw new AppError(409, "The destination doctor's day is full");
      }

      const newId = crypto.randomUUID();
      const now = new Date().toISOString();
      let token = 0;

      await transaction(async () => {
        // Close as cancelled so handoff does not inflate "done" consult stats.
        const closed = await updateStatus(sourceAppt.id, "cancelled", { completedAt: now }, sourceAppt.status);
        if (!closed) throw new AppError(409, "This visit was just updated by someone else. Refresh and try again.");
        token = await nextToken(targetDoctor.id, today);
        await insertAppointment({
          id: newId,
          clinicId: clinicOf(staff),
          doctorId: targetDoctor.id,
          patientId: sourceAppt.patientId,
          visitDate: today,
          tokenNo: token,
          priority: "high",
          source: sourceAppt.source,
          createdAt: now,
          consultationFee: sourceAppt.consultationFee ?? null,
          paymentStatus: sourceAppt.paymentStatus ?? "pending",
          paymentMode: sourceAppt.paymentMode ?? null,
          vitals: sourceAppt.vitals ?? null,
          followUpNotes: input.notes ? `Referred from Dr. ${doctorNameWithoutTitle(sourceAppt.doctorName)}: ${input.notes}` : null,
        });
        // Move money with the patient — otherwise the cancelled source looks like a refund owed.
        await updatePayment(newId, {
          consultationFee: sourceAppt.consultationFee ?? null,
          paymentStatus: sourceAppt.paymentStatus ?? "pending",
          paymentMode: sourceAppt.paymentMode ?? null,
          advancePaidInr: sourceAppt.advancePaidInr ?? null,
          paymentSource: sourceAppt.paymentSource ?? null,
        });
        await updatePayment(sourceAppt.id, {
          consultationFee: null,
          paymentStatus: "pending",
          paymentMode: null,
          advancePaidInr: null,
          paymentSource: null,
        });
        if ((await countActive(targetDoctor.id, today)) > totalMaxTokens) {
          throw new AppError(409, "The destination doctor's day is full");
        }

        await notifications.queueTemplate({
          clinicId: clinicOf(staff),
          appointmentId: newId,
          template: "chamber_handoff_v2",
          to: sourceAppt.patientPhone,
          params: [sourceAppt.patientName, doctorNameWithoutTitle(sourceAppt.doctorName), targetDoctor.name, String(token)],
        });
      });

      await notifications.deliverQueued(clinicOf(staff));
      publicSnapshots.clear();
      return { ok: true as const, targetDoctorName: targetDoctor.name, tokenNo: token, appointmentId: newId };
    },

    async nextPatient(staff: StaffRecord, doctorId: string) {
      const clinic = await findClinicById(clinicOf(staff));
      if (clinic) assertActiveSubscription(clinic);
      const scoped = await doctorForStaff(staff, doctorId);
      const today = getClinicToday(clinic?.timezone || "Asia/Kolkata");
      if (await getPause(scoped, today)) {
        throw new AppError(409, "The queue is paused. Resume it to call the next patient.");
      }
      const rows = orderedActive(await listDayAppointments(scoped, today));
      const current = rows.find((row) => row.status === "in_consultation");
      if (current) await this.setStatus(staff, current.id, "done");
      const next = orderedActive(await listDayAppointments(scoped, today)).find(
        (row) => (row.status === "arrived" || row.status === "booked") && !row.isHold,
      );
      if (!next) return { ok: true as const, appointmentId: null };
      await this.setStatus(staff, next.id, next.status === "booked" ? "arrived" : "in_consultation");
      if (next.status === "booked") await this.setStatus(staff, next.id, "in_consultation");
      return { ok: true as const, appointmentId: next.id };
    },

    /**
     * Stops calling patients for today (rounds, a break) until the doctor resumes. Pausing can close
     * the visit in the room first, so the room is empty while the doctor is away. Waiting patients
     * keep their places; nobody is messaged, and no one is called in until resume.
     */
    async pauseQueue(
      staff: StaffRecord,
      doctorId: string,
      input: { paused: boolean; finishCurrent?: boolean; note?: string | null; backInMinutes?: number | null },
    ) {
      const scoped = await doctorForStaff(staff, doctorId);
      const clinic = await findClinicById(clinicOf(staff));
      const today = getClinicToday(clinic?.timezone || "Asia/Kolkata");
      const existing = await getPause(scoped, today);
      let told = 0;
      if (input.paused) {
        if (input.finishCurrent) {
          const current = orderedActive(await listDayAppointments(scoped, today)).find((row) => row.status === "in_consultation");
          if (current) await this.setStatus(staff, current.id, "done");
        }
        const since = existing?.since ?? new Date().toISOString();
        await setPause(scoped, today, { since, note: input.note?.trim().slice(0, 80) || null });
        // A new pause: everyone still waiting away from the clinic hears that the doctor stepped out.
        if (!existing && clinic) told = await tellPaused(notifications, clinic, scoped, today, input.backInMinutes ?? null);
      } else {
        await setPause(scoped, today, null);
        // Back: the patients near the front who were told about the pause are asked to come in now.
        if (existing && clinic) told = await tellResumed(notifications, clinic, scoped, today, existing.since);
      }
      publicSnapshots.clear();
      return { ok: true as const, paused: input.paused, told };
    },

    async setPriority(staff: StaffRecord, appointmentId: string, priority: ApptPriority) {
      const appointment = await findAppointment(clinicOf(staff), appointmentId);
      if (!appointment) throw new AppError(404, "Visit not found");
      await doctorForStaff(staff, appointment.doctorId);
      await updatePriority(appointment.id, priority);
      publicSnapshots.clear();
      return { ok: true as const, appointmentId, priority };
    },

    async setHold(staff: StaffRecord, appointmentId: string, isHold: boolean, holdReason?: string | null) {
      const appointment = await findAppointment(clinicOf(staff), appointmentId);
      if (!appointment) throw new AppError(404, "Visit not found");
      await doctorForStaff(staff, appointment.doctorId);
      await updateHold(appointment.id, isHold, holdReason);
      publicSnapshots.clear();
      return { ok: true as const, appointmentId, isHold, holdReason: holdReason ?? null };
    },

    async setVitals(staff: StaffRecord, appointmentId: string, vitals: PatientVitals) {
      const appointment = await findAppointment(clinicOf(staff), appointmentId);
      if (!appointment) throw new AppError(404, "Visit not found");
      await doctorForStaff(staff, appointment.doctorId);
      await updateVitals(appointment.id, vitals);
      return { ok: true as const, appointmentId, vitals };
    },

    async setPayment(
      staff: StaffRecord,
      appointmentId: string,
      payment: { consultationFee?: number | null; paymentStatus: PaymentStatus; paymentMode?: PaymentMode | null },
    ) {
      const appointment = await findAppointment(clinicOf(staff), appointmentId);
      if (!appointment) throw new AppError(404, "Visit not found");
      await doctorForStaff(staff, appointment.doctorId);
      const payClinic = await findClinicById(clinicOf(staff));
      assertDeskPaymentMode(payClinic?.plan, payClinic?.country, payment.paymentStatus, payment.paymentMode);
      // Closing a Due visit that already took an online advance: keep advance on the row for the
      // collection strip (Online + desk remainder), mark source desk only when there was no advance.
      const priorAdvance = appointment.advancePaidInr ?? 0;
      const hadOnline = appointment.paymentSource === "razorpay" || priorAdvance > 0;
      await updatePayment(appointment.id, {
        ...payment,
        ...(payment.paymentStatus === "paid"
          ? {
              paymentSource: hadOnline ? ("razorpay" as const) : ("desk" as const),
              // Keep advance amount so dashboard can split Online vs desk; clear only when none.
              advancePaidInr: hadOnline && priorAdvance > 0 ? priorAdvance : null,
            }
          : {}),
      });
      // Snapshot tax invoice / receipt for the GST register (Enterprise CSV).
      if (payClinic && (payment.paymentStatus === "paid" || payment.paymentStatus === "free")) {
        try {
          const refreshed = (await findAppointment(clinicOf(staff), appointmentId)) ?? appointment;
          const fee = payment.consultationFee ?? refreshed.consultationFee ?? 0;
          const { findLabVisit } = await import("../../repositories/lab.repository.ts");
          const lab = await findLabVisit(payClinic.id, refreshed.id);
          const lines = lab?.tests?.length
            ? [
                ...lab.tests.map((test) => ({ description: test.name, amountInr: test.price })),
                ...(lab.homeCharge ? [{ description: "Home collection", amountInr: lab.homeCharge }] : []),
                ...(lab.discount?.amount
                  ? [
                      {
                        description: `Discount${lab.discount.reason ? ` (${lab.discount.reason})` : ""}`,
                        amountInr: -lab.discount.amount,
                      },
                    ]
                  : []),
              ]
            : refreshed.billingLines?.length
              ? refreshed.billingLines.map((row) => ({ description: row.description, amountInr: row.amountInr }))
              : [{ description: "Consultation fee", amountInr: fee }];
          const totalInr = lab?.total ?? fee;
          const {
            deriveInvoiceNo,
            ensureSaleDocument,
          } = await import("../../repositories/tax-document.repository.ts");
          await ensureSaleDocument({
            clinicId: payClinic.id,
            appointmentId: refreshed.id,
            documentNo: deriveInvoiceNo(payClinic.invoicePrefix, refreshed.visitDate, refreshed.tokenNo),
            kind: payClinic.gstin && payClinic.gstRatePercent > 0 ? "tax_invoice" : "receipt",
            visitDate: refreshed.visitDate,
            patientName: refreshed.patientName,
            doctorName: refreshed.doctorName,
            lines,
            totalInr,
            gstRatePercent: payClinic.gstRatePercent,
            gstin: payClinic.gstin,
            paymentMode: payment.paymentMode ?? refreshed.paymentMode ?? null,
          });
        } catch {
          // Payment is saved; register snapshot must not undo the desk action.
        }
      }
      // Auto WhatsApp receipt when the desk marks Paid/Free (idempotent once per visit).
      // If an online advance already sent a receipt, clear it so the final amount goes out.
      if (
        (payment.paymentStatus === "paid" || payment.paymentStatus === "free") &&
        payClinic &&
        effectiveAutomation(payClinic.plan, payClinic.automation).paymentReceipt &&
        appointment.patientPhone &&
        !appointment.noWhatsApp &&
        options.invoiceLink
      ) {
        try {
          await clearAdvancePaymentReceipt(appointment.id);
          const fee = payment.consultationFee ?? appointment.consultationFee ?? 0;
          await notifications.queueTemplate({
            clinicId: payClinic.id,
            appointmentId: appointment.id,
            template: "payment_receipt",
            to: appointment.patientPhone,
            params: [
              appointment.patientName.split(" ")[0] ?? appointment.patientName,
              fee > 0 ? `₹${Math.round(fee).toLocaleString("en-IN")}` : "Free",
              payClinic.name,
              String(appointment.tokenNo),
              options.invoiceLink(appointment.id),
            ],
          });
          await notifications.deliverQueued(payClinic.id);
        } catch {
          // Payment is saved; WhatsApp failure must not undo the desk action.
        }
      }
      return { ok: true as const, appointmentId, payment };
    },

    /** Desk tap: send (or re-check) the receipt WhatsApp with a private PDF link. */
    async sendReceipt(staff: StaffRecord, appointmentId: string) {
      assertDesk(staff);
      const clinic = await findClinicById(clinicOf(staff));
      if (clinic) assertActiveSubscription(clinic);
      const appointment = await findAppointment(clinicOf(staff), appointmentId);
      if (!appointment) throw new AppError(404, "Visit not found");
      await doctorForStaff(staff, appointment.doctorId);
      if (appointment.paymentStatus !== "paid" && appointment.paymentStatus !== "free") {
        throw new AppError(409, "Record payment first, then send the receipt.");
      }
      if (!appointment.patientPhone) throw new AppError(400, "This patient has no WhatsApp number.");
      if (appointment.noWhatsApp) throw new AppError(400, "This patient asked for no WhatsApp messages.");
      if (!options.invoiceLink) throw new AppError(500, "Receipt links are not configured.");
      if (clinic && !effectiveAutomation(clinic.plan, clinic.automation).paymentReceipt) {
        throw new AppError(409, "Payment receipts are switched off in Settings → Messages.");
      }
      // Full settle after online advance: drop the advance-only receipt so the final amount can send.
      await clearAdvancePaymentReceipt(appointment.id);
      if (await receiptSent(clinicOf(staff), appointment.id)) {
        const prior = await latestOutboundDelivery(clinicOf(staff), appointment.id, "payment_receipt");
        return { ok: true as const, alreadySent: true, delivery: prior.status, failReason: prior.failReason };
      }
      const fee = appointment.consultationFee ?? 0;
      let queued: Awaited<ReturnType<typeof notifications.queueTemplate>>;
      try {
        queued = await notifications.queueTemplate({
          clinicId: clinicOf(staff),
          appointmentId: appointment.id,
          template: "payment_receipt",
          to: appointment.patientPhone,
          params: [
            appointment.patientName.split(" ")[0] ?? appointment.patientName,
            fee > 0 ? `₹${Math.round(fee).toLocaleString("en-IN")}` : "Free",
            clinic?.name ?? "Clinic",
            String(appointment.tokenNo),
            options.invoiceLink(appointment.id),
          ],
        });
      } catch (error) {
        if (error instanceof Error && /E11000|duplicate key/i.test(error.message)) {
          const prior = await latestOutboundDelivery(clinicOf(staff), appointment.id, "payment_receipt");
          return { ok: true as const, alreadySent: true, delivery: prior.status, failReason: prior.failReason };
        }
        throw error;
      }
      if (queued.skipped === "off") throw new AppError(409, "Payment receipts are switched off in Settings → Messages.");
      if (queued.skipped === "credits") throw new AppError(409, "No WhatsApp credits left this month. Add credits in Settings.");
      if (queued.id) {
        try {
          await notifications.sendOne(queued.id);
        } catch {
          // Delivery status below.
        }
      } else {
        await notifications.deliverQueued(clinicOf(staff));
      }
      const delivery = await latestOutboundDelivery(clinicOf(staff), appointment.id, "payment_receipt");
      return { ok: true as const, alreadySent: false, delivery: delivery.status, failReason: delivery.failReason };
    },

    /** Tax invoice / receipt PDF for a paid visit (GSTIN from clinic settings when set). */
    /** Pro+: itemized consultation + procedure / add-on lines. Total syncs to consultationFee. */
    async setBillingLines(
      staff: StaffRecord,
      appointmentId: string,
      lines: Array<{ kind?: BillingLine["kind"]; description: string; amountInr: number }>,
    ) {
      assertDesk(staff);
      const clinic = await findClinicById(clinicOf(staff));
      if (!clinic) throw new AppError(404, "Clinic not found");
      if (!PLAN_LIMITS[clinic.plan || "starter"].allowReports) {
        throw new AppError(403, "Itemized billing needs Pro or Enterprise.");
      }
      if (clinic.kind === "lab") {
        throw new AppError(409, "Lab bills use the test catalogue — edit tests on the sample desk.");
      }
      const appointment = await findAppointment(clinic.id, appointmentId);
      if (!appointment) throw new AppError(404, "Visit not found");
      await doctorForStaff(staff, appointment.doctorId);
      if (lines.length > 20) throw new AppError(400, "Keep the bill to 20 lines or fewer.");
      // Empty list clears itemized lines (desk switched back to a single fee).
      if (lines.length === 0) {
        await updateBillingLines(appointment.id, null);
        await writeAudit({
          clinicId: clinic.id,
          actor: staff.id,
          action: "billing_lines_clear",
          entity: "appointment",
          entityId: appointment.id,
        });
        return {
          ok: true as const,
          appointmentId,
          billingLines: [] as BillingLine[],
          consultationFee: appointment.consultationFee ?? 0,
        };
      }
      const normalized: BillingLine[] = lines.map((row, index) => ({
        id: crypto.randomUUID(),
        kind: row.kind === "procedure" || row.kind === "addon" || row.kind === "other" ? row.kind : "consultation",
        description: row.description.trim().slice(0, 80) || (index === 0 ? "Consultation fee" : `Item ${index + 1}`),
        amountInr: Math.max(0, Math.round(Number(row.amountInr) || 0)),
      }));
      if (normalized.every((row) => row.amountInr <= 0)) throw new AppError(400, "Enter at least one amount.");
      await updateBillingLines(appointment.id, normalized);
      const total = normalized.reduce((sum, row) => sum + row.amountInr, 0);
      await writeAudit({
        clinicId: clinic.id,
        actor: staff.id,
        action: "billing_lines",
        entity: "appointment",
        entityId: appointment.id,
      });
      return { ok: true as const, appointmentId, billingLines: normalized, consultationFee: total };
    },

    async invoicePdf(staff: StaffRecord, appointmentId: string) {
      const clinic = await findClinicById(clinicOf(staff));
      if (!clinic) throw new AppError(404, "Clinic not found");
      const appointment = await findAppointment(clinic.id, appointmentId);
      if (!appointment) throw new AppError(404, "Visit not found");
      await doctorForStaff(staff, appointment.doctorId);
      if (appointment.paymentStatus !== "paid" && appointment.paymentStatus !== "free") {
        throw new AppError(409, "Record payment first, then download the invoice.");
      }
      return buildInvoicePdf(clinic, appointment, "full");
    },

    /** Public receipt link (full paid, or online advance only). */
    async publicInvoicePdf(token: string, secret: string) {
      const appointmentId = readInvoiceToken(token, secret);
      if (!appointmentId) return null;
      const appointment = await findAppointmentById(appointmentId);
      // Token is the credential — phone not required (walk-in / online pay both).
      if (!appointment) return null;
      const clinic = await findClinicById(appointment.clinicId);
      if (!clinic || clinic.deletedAt) return null;
      const advance = appointment.advancePaidInr ?? 0;
      const full = appointment.paymentStatus === "paid" || appointment.paymentStatus === "free";
      if (!full && advance <= 0) return null;
      return buildInvoicePdf(clinic, appointment, full ? "full" : "advance");
    },

    /** Desk vs Online vs Due for one clinic day — evening cash tally. */
    async dayCloseSummary(staff: StaffRecord, date?: string) {
      assertDesk(staff);
      const clinic = await findClinicById(clinicOf(staff));
      if (!clinic) throw new AppError(404, "Clinic not found");
      const day = date && isValidIsoDate(date) ? date : getClinicToday(clinic.timezone || "Asia/Kolkata");
      const rows = await listClinicAppointments(clinic.id, { visitDate: day });
      const moneyOpts = { includeBookedPending: clinic.kind === "lab" };
      const totals = tallyDayMoney(rows, moneyOpts);
      const { findDayClose } = await import("../../repositories/day-close.repository.ts");
      const dayRow = await findDayClose(clinic.id, day);
      const expenses = dayRow?.expenses ?? [];
      const expensesTotalInr = dayRow?.expensesTotalInr ?? 0;
      const cashExpenses = expenses.filter((row) => row.mode === "cash").reduce((sum, row) => sum + row.amountInr, 0);
      const overpayOpen = rows
        .filter((row) => (row.overpayOpenInr ?? 0) > 0 && !row.overpayClearedAt)
        .reduce((sum, row) => sum + (row.overpayOpenInr ?? 0), 0);
      const closed = dayRow?.closedAt
        ? {
            id: dayRow.id,
            note: dayRow.note,
            cashCountedInr: dayRow.cashCountedInr,
            expectedCash: dayRow.expectedCash,
            deskTotal: dayRow.deskTotal,
            onlineTotal: dayRow.onlineTotal,
            pendingAmount: dayRow.pendingAmount,
            closedAt: dayRow.closedAt,
          }
        : null;
      return {
        date: day,
        ...totals,
        expenses,
        expensesTotalInr,
        netExpectedCash: Math.max(0, totals.expectedCash - cashExpenses),
        overpayOpen,
        closed,
      };
    },

    async closeDay(
      staff: StaffRecord,
      input: { date?: string; note?: string | null; cashCountedInr?: number | null },
    ) {
      assertDesk(staff);
      if (staff.role !== "owner" && staff.role !== "receptionist") {
        throw new AppError(403, "Only the desk can close the day.");
      }
      const clinic = await findClinicById(clinicOf(staff));
      if (!clinic) throw new AppError(404, "Clinic not found");
      const day =
        input.date && isValidIsoDate(input.date) ? input.date : getClinicToday(clinic.timezone || "Asia/Kolkata");
      const rows = await listClinicAppointments(clinic.id, { visitDate: day });
      const totals = tallyDayMoney(rows, { includeBookedPending: clinic.kind === "lab" });
      const cashCounted =
        input.cashCountedInr == null || input.cashCountedInr === undefined
          ? null
          : Math.round(Number(input.cashCountedInr));
      if (cashCounted !== null && (!Number.isFinite(cashCounted) || cashCounted < 0 || cashCounted > 10_000_000)) {
        throw new AppError(400, "Enter the cash counted in rupees.");
      }
      const { findDayClose, upsertDayClose } = await import("../../repositories/day-close.repository.ts");
      const prior = await findDayClose(clinic.id, day);
      const cashExpenses = (prior?.expenses ?? [])
        .filter((row) => row.mode === "cash")
        .reduce((sum, row) => sum + row.amountInr, 0);
      // Snapshot what should be in the drawer after petty-cash spends — matches the desk count field.
      const expectedCashInDrawer = Math.max(0, totals.expectedCash - cashExpenses);
      await upsertDayClose({
        clinicId: clinic.id,
        date: day,
        note: input.note?.trim().slice(0, 500) || null,
        cashCountedInr: cashCounted,
        expectedCash: expectedCashInDrawer,
        deskTotal: totals.deskTotal,
        onlineTotal: totals.onlineTotal,
        pendingAmount: totals.pending.amount,
        closedBy: staff.id,
      });
      await writeAudit({
        clinicId: clinic.id,
        actor: staff.id,
        action: "day_close",
        entity: "clinic",
        entityId: clinic.id,
      });
      return this.dayCloseSummary(staff, day);
    },

    /** Cancelled / no-show visits that still have money — for the refund tracker. */
    async refundRiskList(staff: StaffRecord, date?: string) {
      assertDesk(staff);
      const clinic = await findClinicById(clinicOf(staff));
      if (!clinic) throw new AppError(404, "Clinic not found");
      const day = date && isValidIsoDate(date) ? date : getClinicToday(clinic.timezone || "Asia/Kolkata");
      const rows = await listClinicAppointments(clinic.id, { visitDate: day });
      const items = rows
        .filter((row) => row.status === "cancelled" || row.status === "no_show")
        .map((row) => {
          const money = refundMoneyOnVisit(row);
          const amount = money.online + money.desk;
          return {
            id: row.id,
            tokenNo: row.tokenNo,
            patientName: row.patientName,
            doctorName: row.doctorName,
            status: row.status as "cancelled" | "no_show",
            onlineInr: money.online,
            deskInr: money.desk,
            amountInr: amount,
            refundOutsideAt: row.refundOutsideAt ?? null,
            refundOutsideNote: row.refundOutsideNote ?? null,
            creditNoteDocumentId: row.creditNoteDocumentId ?? null,
          };
        })
        .filter((row) => row.amountInr > 0)
        .sort((a, b) => Number(Boolean(a.refundOutsideAt)) - Number(Boolean(b.refundOutsideAt)) || b.amountInr - a.amountInr);
      const open = items.filter((row) => !row.refundOutsideAt);
      return {
        date: day,
        items,
        openOnline: open.reduce((sum, row) => sum + row.onlineInr, 0),
        openDesk: open.reduce((sum, row) => sum + row.deskInr, 0),
      };
    },

    async setRefundOutside(
      staff: StaffRecord,
      appointmentId: string,
      input: { done: boolean; note?: string | null },
    ) {
      assertDesk(staff);
      if (staff.role !== "owner" && staff.role !== "receptionist") {
        throw new AppError(403, "Only the desk can mark refunds.");
      }
      const clinic = await findClinicById(clinicOf(staff));
      if (!clinic) throw new AppError(404, "Clinic not found");
      const appointment = await findAppointment(clinic.id, appointmentId);
      if (!appointment) throw new AppError(404, "Visit not found");
      if (appointment.status !== "cancelled" && appointment.status !== "no_show") {
        throw new AppError(409, "Mark refunds only on cancelled or missed visits.");
      }
      const money = refundMoneyOnVisit(appointment);
      const amountInr = money.online + money.desk;
      if (amountInr <= 0) throw new AppError(409, "This visit has no money to refund.");
      const note = input.note?.trim().slice(0, 200) || null;
      await markRefundOutside(appointment.id, input.done ? { by: staff.id, note } : null);

      let creditNoteDocumentId: string | null = appointment.creditNoteDocumentId ?? null;
      let creditNoteNo: string | null = null;
      if (input.done && PLAN_LIMITS[clinic.plan || "starter"].allowReports) {
        const issued = await issueCreditNoteForRefund(clinic, appointment, amountInr, note);
        creditNoteDocumentId = issued?.id ?? creditNoteDocumentId;
        creditNoteNo = issued?.documentNo ?? null;
        if (issued) await setCreditNoteDocumentId(appointment.id, issued.id);
      } else if (!input.done && PLAN_LIMITS[clinic.plan || "starter"].allowReports) {
        const { voidCreditNote } = await import("../../repositories/tax-document.repository.ts");
        await voidCreditNote(clinic.id, appointment.id);
        await setCreditNoteDocumentId(appointment.id, null);
        creditNoteDocumentId = null;
      }

      await writeAudit({
        clinicId: clinic.id,
        actor: staff.id,
        action: input.done ? "refund_outside" : "refund_outside_clear",
        entity: "appointment",
        entityId: appointment.id,
      });
      return {
        ok: true as const,
        appointmentId,
        refundOutsideAt: input.done ? new Date().toISOString() : null,
        refundOutsideNote: input.done ? note : null,
        creditNoteDocumentId,
        creditNoteNo,
      };
    },

    async creditNotePdf(staff: StaffRecord, appointmentId: string) {
      assertDesk(staff);
      const clinic = await findClinicById(clinicOf(staff));
      if (!clinic) throw new AppError(404, "Clinic not found");
      if (!PLAN_LIMITS[clinic.plan || "starter"].allowReports) {
        throw new AppError(403, "Credit notes need Pro or Enterprise.");
      }
      const appointment = await findAppointment(clinic.id, appointmentId);
      if (!appointment) throw new AppError(404, "Visit not found");
      const { findCreditNote, findSaleDocument } = await import("../../repositories/tax-document.repository.ts");
      let note = await findCreditNote(clinic.id, appointmentId);
      if (!note) {
        const money = refundMoneyOnVisit(appointment);
        const amount = money.online + money.desk;
        if (amount <= 0 || !appointment.refundOutsideAt) {
          throw new AppError(404, "No credit note for this visit yet. Mark refunded outside first.");
        }
        note = await issueCreditNoteForRefund(clinic, appointment, amount, appointment.refundOutsideNote ?? null);
        if (note) await setCreditNoteDocumentId(appointment.id, note.id);
      }
      if (!note) throw new AppError(404, "Credit note not found.");
      const sale = await findSaleDocument(clinic.id, appointmentId);
      const { renderInvoicePdf } = await import("./invoice-pdf.service.ts");
      const pdf = await renderInvoicePdf({
        clinic,
        appointment,
        lines: note.lines.map((line) => ({ description: line.description, amountInr: Math.abs(line.amountInr) })),
        totalInr: Math.abs(note.totalInr),
        paymentMode: note.paymentMode,
        kind: "credit_note",
        documentNo: note.documentNo,
        relatesToDocumentNo: note.relatesToDocumentNo ?? sale?.documentNo ?? null,
      });
      return { pdf, fileName: `${note.documentNo}.pdf` };
    },

    /** Online pay after desk already marked Paid — refund outside ClinicTurn. Pro+. */
    async overpayRiskList(staff: StaffRecord, date?: string) {
      assertDesk(staff);
      const clinic = await findClinicById(clinicOf(staff));
      if (!clinic) throw new AppError(404, "Clinic not found");
      if (!PLAN_LIMITS[clinic.plan || "starter"].allowDeskUpi) {
        throw new AppError(403, "Overpay tracking needs Pro or Enterprise.");
      }
      const day = date && isValidIsoDate(date) ? date : getClinicToday(clinic.timezone || "Asia/Kolkata");
      const rows = await listClinicAppointments(clinic.id, { visitDate: day });
      const items = rows
        .filter((row) => (row.overpayOpenInr ?? 0) > 0)
        .map((row) => ({
          id: row.id,
          tokenNo: row.tokenNo,
          patientName: row.patientName,
          doctorName: row.doctorName,
          amountInr: row.overpayOpenInr ?? 0,
          overpayOpenAt: row.overpayOpenAt ?? null,
          overpayClearedAt: row.overpayClearedAt ?? null,
          overpayClearedNote: row.overpayClearedNote ?? null,
        }))
        .sort(
          (a, b) =>
            Number(Boolean(a.overpayClearedAt)) - Number(Boolean(b.overpayClearedAt)) || b.amountInr - a.amountInr,
        );
      const open = items.filter((row) => !row.overpayClearedAt);
      return {
        date: day,
        openTotal: open.reduce((sum, row) => sum + row.amountInr, 0),
        items,
      };
    },

    async setOverpayCleared(
      staff: StaffRecord,
      appointmentId: string,
      input: { done: boolean; note?: string | null },
    ) {
      assertDesk(staff);
      if (staff.role !== "owner" && staff.role !== "receptionist") {
        throw new AppError(403, "Only the desk can clear overpays.");
      }
      const clinic = await findClinicById(clinicOf(staff));
      if (clinic && !PLAN_LIMITS[clinic.plan || "starter"].allowDeskUpi) {
        throw new AppError(403, "Overpay tracking needs Pro or Enterprise.");
      }
      const appointment = await findAppointment(clinicOf(staff), appointmentId);
      if (!appointment) throw new AppError(404, "Visit not found");
      if ((appointment.overpayOpenInr ?? 0) <= 0) throw new AppError(409, "This visit has no overpay to clear.");
      const note = input.note?.trim().slice(0, 200) || null;
      await markOverpayCleared(appointment.id, input.done ? { by: staff.id, note } : null);
      await writeAudit({
        clinicId: clinicOf(staff),
        actor: staff.id,
        action: input.done ? "overpay_cleared" : "overpay_clear_undo",
        entity: "appointment",
        entityId: appointment.id,
      });
      return {
        ok: true as const,
        appointmentId,
        overpayClearedAt: input.done ? new Date().toISOString() : null,
        overpayClearedNote: input.done ? note : null,
      };
    },

    async addDayExpense(
      staff: StaffRecord,
      input: {
        date?: string;
        label: string;
        amountInr: number;
        mode?: "cash" | "upi" | "other";
        note?: string | null;
      },
    ) {
      assertDesk(staff);
      if (staff.role !== "owner" && staff.role !== "receptionist") {
        throw new AppError(403, "Only the desk can log expenses.");
      }
      const clinic = await findClinicById(clinicOf(staff));
      if (!clinic) throw new AppError(404, "Clinic not found");
      if (!PLAN_LIMITS[clinic.plan || "starter"].allowReports) {
        throw new AppError(403, "Day expenses need Pro or Enterprise.");
      }
      const day =
        input.date && isValidIsoDate(input.date) ? input.date : getClinicToday(clinic.timezone || "Asia/Kolkata");
      const { addDayExpense, findDayClose } = await import("../../repositories/day-close.repository.ts");
      const existing = await findDayClose(clinic.id, day);
      if (existing?.closedAt) throw new AppError(409, "Day is already closed. Re-open is not supported — note the spend in the handover.");
      const label = input.label.trim().slice(0, 80);
      if (label.length < 2) throw new AppError(400, "Enter what the expense was for.");
      const amount = Math.round(Number(input.amountInr));
      if (!Number.isFinite(amount) || amount <= 0 || amount > 10_000_000) {
        throw new AppError(400, "Enter the expense amount in rupees.");
      }
      await addDayExpense({
        clinicId: clinic.id,
        date: day,
        label,
        amountInr: amount,
        mode: input.mode,
        note: input.note,
        createdBy: staff.id,
      });
      return this.dayCloseSummary(staff, day);
    },

    async removeDayExpense(staff: StaffRecord, input: { date?: string; expenseId: string }) {
      assertDesk(staff);
      if (staff.role !== "owner" && staff.role !== "receptionist") {
        throw new AppError(403, "Only the desk can remove expenses.");
      }
      const clinic = await findClinicById(clinicOf(staff));
      if (!clinic) throw new AppError(404, "Clinic not found");
      if (!PLAN_LIMITS[clinic.plan || "starter"].allowReports) {
        throw new AppError(403, "Day expenses need Pro or Enterprise.");
      }
      const day =
        input.date && isValidIsoDate(input.date) ? input.date : getClinicToday(clinic.timezone || "Asia/Kolkata");
      const { findDayClose, removeDayExpense } = await import("../../repositories/day-close.repository.ts");
      const existing = await findDayClose(clinic.id, day);
      if (existing?.closedAt) throw new AppError(409, "Day is already closed — expenses are locked.");
      await removeDayExpense(clinic.id, day, input.expenseId);
      return this.dayCloseSummary(staff, day);
    },

    /**
     * Pro+: patients with open dues across visits (running balance), not just one day.
     * Desk can chase from here or open the patient card.
     */
    async patientDuesList(staff: StaffRecord) {
      assertDesk(staff);
      const clinic = await findClinicById(clinicOf(staff));
      if (!clinic) throw new AppError(404, "Clinic not found");
      if (!PLAN_LIMITS[clinic.plan || "starter"].allowReports) {
        throw new AppError(403, "Patient dues ledger needs Pro or Enterprise.");
      }
      const today = getClinicToday(clinic.timezone || "Asia/Kolkata");
      const from = addDays(today, -365);
      const rows = await listClinicPendingPaymentAppointments(clinic.id, {
        fromDate: from,
        toDate: today,
        includeBooked: clinic.kind === "lab",
      });
      const byPatient = new Map<
        string,
        {
          patientId: string;
          patientName: string;
          dueInr: number;
          openVisits: number;
          oldestVisitDate: string;
          newestVisitDate: string;
          items: Array<{
            id: string;
            visitDate: string;
            tokenNo: number;
            doctorName: string;
            dueInr: number;
            status: string;
            reminderSent: boolean;
            canRemind: boolean;
          }>;
        }
      >();
      for (const row of rows) {
        const fee = row.consultationFee ?? 0;
        const advance = row.advancePaidInr ?? 0;
        const dueInr = Math.max(0, fee - advance);
        if (dueInr <= 0) continue;
        const entry = byPatient.get(row.patientId) ?? {
          patientId: row.patientId,
          patientName: row.patientName,
          dueInr: 0,
          openVisits: 0,
          oldestVisitDate: row.visitDate,
          newestVisitDate: row.visitDate,
          items: [],
        };
        entry.dueInr += dueInr;
        entry.openVisits += 1;
        if (row.visitDate < entry.oldestVisitDate) entry.oldestVisitDate = row.visitDate;
        if (row.visitDate > entry.newestVisitDate) entry.newestVisitDate = row.visitDate;
        entry.items.push({
          id: row.id,
          visitDate: row.visitDate,
          tokenNo: row.tokenNo,
          doctorName: row.doctorName,
          dueInr,
          status: row.status,
          reminderSent: false,
          canRemind: Boolean(row.patientPhone) && !row.noWhatsApp,
        });
        byPatient.set(row.patientId, entry);
      }
      const patients = [...byPatient.values()]
        .map((row) => ({
          ...row,
          items: row.items.sort((a, b) => a.visitDate.localeCompare(b.visitDate) || a.tokenNo - b.tokenNo),
        }))
        .sort((a, b) => b.dueInr - a.dueInr || a.oldestVisitDate.localeCompare(b.oldestVisitDate));
      const topPatients = patients.slice(0, 80);
      // Reminder flags for visits shown on the first page (avoid N queries on huge lists).
      const remindTargets = topPatients.flatMap((row) => row.items.slice(0, 4));
      await Promise.all(
        remindTargets.map(async (item) => {
          item.reminderSent = await paymentReminderSent(clinic.id, item.id);
        }),
      );
      return {
        asOf: today,
        count: patients.length,
        amountInr: patients.reduce((sum, row) => sum + row.dueInr, 0),
        patients: topPatients,
      };
    },

    /** Unpaid visits (not booked) up to today — aging buckets + remind. Pro+. */
    async dueAgingList(staff: StaffRecord) {
      assertDesk(staff);
      const clinic = await findClinicById(clinicOf(staff));
      if (!clinic) throw new AppError(404, "Clinic not found");
      if (!PLAN_LIMITS[clinic.plan || "starter"].allowReports) {
        throw new AppError(403, "Due aging needs Pro or Enterprise.");
      }
      const today = getClinicToday(clinic.timezone || "Asia/Kolkata");
      const from = addDays(today, -90);
      const rows = await listClinicPendingPaymentAppointments(clinic.id, {
        fromDate: from,
        toDate: today,
        includeBooked: clinic.kind === "lab",
      });
      const items = [];
      for (const row of rows) {
        const fee = row.consultationFee ?? 0;
        const advance = row.advancePaidInr ?? 0;
        const dueInr = Math.max(0, fee - advance);
        if (dueInr <= 0) continue;
        const daysPastDue = Math.max(0, isoDateDiffDays(row.visitDate, today));
        items.push({
          id: row.id,
          visitDate: row.visitDate,
          daysPastDue,
          tokenNo: row.tokenNo,
          patientName: row.patientName,
          doctorName: row.doctorName,
          status: row.status,
          dueInr,
          reminderSent: false as boolean,
          canRemind: Boolean(row.patientPhone) && !row.noWhatsApp,
        });
      }
      items.sort((a, b) => b.daysPastDue - a.daysPastDue || b.dueInr - a.dueInr);
      // Reminder flags for the first page of open dues (avoid N queries on huge lists).
      const top = items.slice(0, 80);
      await Promise.all(
        top.map(async (row) => {
          row.reminderSent = await paymentReminderSent(clinic.id, row.id);
        }),
      );
      const buckets = { d0: 0, d1to7: 0, d8to30: 0, d31plus: 0 };
      let amountInr = 0;
      for (const row of items) {
        amountInr += row.dueInr;
        if (row.daysPastDue <= 0) buckets.d0 += 1;
        else if (row.daysPastDue <= 7) buckets.d1to7 += 1;
        else if (row.daysPastDue <= 30) buckets.d8to30 += 1;
        else buckets.d31plus += 1;
      }
      return { asOf: today, count: items.length, amountInr, buckets, items: top };
    },

    /** Owner/reception evening PDF: desk vs online per doctor. */
    async settlementPdf(staff: StaffRecord, date?: string) {
      assertDesk(staff);
      if (staff.role !== "owner" && staff.role !== "receptionist") {
        throw new AppError(403, "Only the desk can download settlement.");
      }
      const clinic = await findClinicById(clinicOf(staff));
      if (!clinic) throw new AppError(404, "Clinic not found");
      const day = date && isValidIsoDate(date) ? date : getClinicToday(clinic.timezone || "Asia/Kolkata");
      const rows = await listClinicAppointments(clinic.id, { visitDate: day });
      const moneyOpts = { includeBookedPending: clinic.kind === "lab" };
      const totals = tallyDayMoney(rows, moneyOpts);
      const doctors = doctorSettlementRows(rows, moneyOpts);
      const { findDayClose } = await import("../../repositories/day-close.repository.ts");
      const dayRow = await findDayClose(clinic.id, day);
      const expenses = dayRow?.expenses ?? [];
      const expensesTotalInr = dayRow?.expensesTotalInr ?? 0;
      const cashExpenses = expenses.filter((row) => row.mode === "cash").reduce((sum, row) => sum + row.amountInr, 0);
      const overpayOpen = rows
        .filter((row) => (row.overpayOpenInr ?? 0) > 0 && !row.overpayClearedAt)
        .reduce((sum, row) => sum + (row.overpayOpenInr ?? 0), 0);
      const { renderSettlementPdf } = await import("./settlement-pdf.service.ts");
      const pdf = await renderSettlementPdf({
        clinic,
        date: day,
        totals: {
          ...totals,
          expensesTotalInr,
          netExpectedCash: Math.max(0, totals.expectedCash - cashExpenses),
          overpayOpen,
        },
        doctors,
      });
      return { pdf, fileName: `settlement-${day}.pdf` };
    },

    async savePrescription(
      staff: StaffRecord,
      appointmentId: string,
      rxInput: {
        diagnosis?: string;
        advice?: string;
        followUpDays?: number;
        medicines: PrescriptionItem[];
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
      if (rxClinic && !PLAN_LIMITS[rxClinic.plan || "starter"].allowDigitalRx) {
        throw new AppError(403, "Digital prescriptions are not included in this clinic's plan.");
      }

      const doctor = await findDoctor(clinicOf(staff), appointment.doctorId);
      const rx: DigitalRx = {
        rxId: crypto.randomUUID(),
        doctorId: appointment.doctorId,
        doctorName: doctor?.name ?? appointment.doctorName,
        createdAt: new Date().toISOString(),
        diagnosis: rxInput.diagnosis,
        advice: rxInput.advice,
        followUpDays: rxInput.followUpDays,
        medicines: rxInput.medicines,
      };

      await savePrescription(appointment.id, rx);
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

      if (appointment.patientPhone) {
        const medicines = rx.medicines
          .map((med) => [med.medicineName, med.dosage, med.duration, med.instruction].map((part) => part.trim()).filter(Boolean).join(" "))
          .filter(Boolean)
          .join("; ");
        const detail = [
          rx.diagnosis?.trim() ? `Diagnosis: ${rx.diagnosis.trim()}` : "",
          rx.advice?.trim() ? `Advice: ${rx.advice.trim()}` : "",
          rx.followUpDays && rx.followUpDays > 0 ? `Follow-up in ${rx.followUpDays} days.` : "",
          options.rxLink ? `PDF: ${options.rxLink(appointment.id)}` : "",
        ]
          .filter(Boolean)
          .join(" ");
        await notifications.queueTemplate({
          clinicId: clinicOf(staff),
          appointmentId: appointment.id,
          template: "prescription_summary",
          to: appointment.patientPhone,
          params: [
            rxClinic?.name || "Your clinic",
            appointment.patientName,
            rx.doctorName || appointment.doctorName,
            medicines || "As advised at the clinic",
            detail || "Please follow the clinic advice.",
          ],
        });
        await notifications.deliverQueued(clinicOf(staff));
      }

      return { ok: true as const, appointmentId, rx };
    },

    async delay(staff: StaffRecord, doctorId: string, minutes: number) {
      const scoped = await doctorForStaff(staff, doctorId);
      // 0 means back on time. It only corrects wait estimates, so nobody is messaged about it.
      if (minutes !== 0 && (minutes < 5 || minutes > 180)) throw new AppError(400, "Delay must be between 5 and 180 minutes");
      const clinic = await findClinicById(clinicOf(staff));
      const today = getClinicToday(clinic?.timezone || "Asia/Kolkata");
      if (minutes === 0) {
        await setDelay(scoped, today, 0);
        publicSnapshots.clear();
        return { sent: 0 };
      }
      const doctor = await findDoctor(clinicOf(staff), scoped);
      if (!doctor) throw new AppError(404, "Doctor not found");
      const active = orderedActive(await listDayAppointments(scoped, today));
      await transaction(async () => {
        await setDelay(scoped, today, minutes);
        for (const appointment of active) {
          await notifications.queueTemplate({
            clinicId: clinicOf(staff),
            appointmentId: appointment.id,
            template: "delay_notice_v2",
            to: appointment.patientPhone,
            params: [doctor.name, String(minutes), String(appointment.tokenNo)],
          });
        }
      });
      await notifications.deliverQueued(clinicOf(staff));
      return { sent: active.length };
    },

    /** A page of patients, searched, filtered, and sorted in the database. */
    async patientsPage(
      staff: StaffRecord,
      input: { q: string; gender: PatientGenderFilter; sort: PatientSort; page: number; pageSize: number },
    ) {
      assertClinicStaff(staff);
      const result = await pagePatients(clinicOf(staff), { query: input.q, gender: input.gender, sort: input.sort, page: input.page, pageSize: input.pageSize });
      return {
        items: result.rows.map((patient) => ({
          id: patient.id,
          name: patient.name,
          firstName: patient.firstName ?? null,
          lastName: patient.lastName ?? null,
          gender: patient.gender ?? null,
          age: patient.age,
          phoneMasked: maskPhone(patient.phoneE164),
        })),
        total: result.total,
        page: input.page,
        pageSize: input.pageSize,
        counts: result.counts,
      };
    },

    async patients(staff: StaffRecord, query: string) {
      assertClinicStaff(staff);
      return (await searchPatients(clinicOf(staff), query)).map((patient) => ({
        id: patient.id,
        name: patient.name,
        firstName: patient.firstName ?? null,
        lastName: patient.lastName ?? null,
        gender: patient.gender ?? null,
        age: patient.age,
        phoneMasked: maskPhone(patient.phoneE164),
      }));
    },

    async patientsByPhone(staff: StaffRecord, rawPhone: string) {
      assertClinicStaff(staff);
      const clinic = await findClinicById(clinicOf(staff));
      const phone = toE164(rawPhone, clinic?.country || "IN");
      const patients = [...(await findPatientsByPhone(clinicOf(staff), phone))].sort((a, b) =>
        a.name.localeCompare(b.name, undefined, { sensitivity: "base" }),
      );
      const rows = [];
      for (const patient of patients) {
        const visits = await listPatientVisits(clinicOf(staff), patient.id, patient.phoneE164);
        const ownVisits = visits.filter((visit) => visit.patientId === patient.id);
        rows.push({
          id: patient.id,
          name: patient.name,
          firstName: patient.firstName ?? null,
          lastName: patient.lastName ?? null,
          gender: patient.gender ?? null,
          age: patient.age,
          phoneMasked: maskPhone(patient.phoneE164),
          guardianName: patient.guardianName,
          visitCount: ownVisits.length,
          lastVisit: ownVisits[0]
            ? {
                visitDate: ownVisits[0].visitDate,
                tokenNo: ownVisits[0].tokenNo,
                status: ownVisits[0].status,
                doctorName: ownVisits[0].doctorName,
                source: ownVisits[0].source,
                timeSlot: ownVisits[0].timeSlot,
                consultationFee: ownVisits[0].consultationFee,
                paymentStatus: ownVisits[0].paymentStatus,
                paymentMode: ownVisits[0].paymentMode,
                patientId: ownVisits[0].patientId,
                patientName: ownVisits[0].patientName,
                rescheduledFromDate: ownVisits[0].rescheduledFromDate,
                rescheduledFromToken: ownVisits[0].rescheduledFromToken,
                rescheduledToDate: ownVisits[0].rescheduledToDate,
                rescheduledToToken: ownVisits[0].rescheduledToToken,
              }
            : null,
        });
      }
      return { matched: rows.length > 0, count: rows.length, patients: rows };
    },

    async patientDetail(staff: StaffRecord, patientId: string) {
      assertClinicStaff(staff);
      const clinic = await findClinicById(clinicOf(staff));
      const patient = await findPatient(clinicOf(staff), patientId);
      if (!patient) throw new AppError(404, "Patient not found");
      await recordPatientView(staff, patient.id);
      const visits = await listPatientVisits(clinicOf(staff), patient.id, patient.phoneE164);
      const includeBooked = clinic?.kind === "lab";
      const openDues = visits
        .filter(
          (row) =>
            row.paymentStatus === "pending" &&
            row.status !== "cancelled" &&
            row.status !== "no_show" &&
            (includeBooked || row.status !== "booked"),
        )
        .map((row) => {
          const fee = row.consultationFee ?? 0;
          const advance = row.advancePaidInr ?? 0;
          const dueInr = Math.max(0, fee - advance);
          return {
            id: row.id,
            visitDate: row.visitDate,
            tokenNo: row.tokenNo,
            doctorName: row.doctorName,
            dueInr,
            status: row.status,
          };
        })
        .filter((row) => row.dueInr > 0);
      return {
        id: patient.id,
        name: patient.name,
        firstName: patient.firstName ?? null,
        lastName: patient.lastName ?? null,
        gender: patient.gender ?? null,
        age: patient.age,
        phoneMasked: maskPhone(patient.phoneE164),
        guardianName: patient.guardianName,
        recallEveryMonths: patient.recallEveryMonths,
        nextRecallDate: patient.nextRecallDate,
        visits,
        dues: {
          totalDueInr: openDues.reduce((sum, row) => sum + row.dueInr, 0),
          openVisits: openDues.length,
          items: openDues,
        },
      };
    },

    async createPatient(
      staff: StaffRecord,
      input: {
        firstName?: string;
        lastName?: string;
        name?: string;
        gender?: "male" | "female" | "other" | null;
        phone: string;
        patientId?: string | null;
        forceNewPatient?: boolean;
        age?: number | null;
        guardianName?: string | null;
      },
    ) {
      // A doctor without reception does this for their own queue; doctorForStaff keeps them to it.
      assertClinicStaff(staff);
      const clinic = await findClinicById(clinicOf(staff));
      const phone = toE164(input.phone, clinic?.country || "IN");
      const nameParts = (input.name ?? "").trim().split(/\s+/).filter(Boolean);
      const firstName = input.firstName?.trim() || nameParts[0] || "";
      const lastName = input.lastName?.trim() || nameParts.slice(1).join(" ") || "";
      const fullName = (input.name?.trim() || `${firstName} ${lastName}`.trim()).replace(/\s+/g, " ");
      if (fullName.length < 2) throw new AppError(400, "Patient name must be at least 2 characters");
      if (input.age != null && input.age < 18 && !input.guardianName?.trim()) {
        // Selected patient may already have a guardian on file.
        const selected = input.patientId ? await findPatient(clinicOf(staff), input.patientId) : undefined;
        if (!selected?.guardianName) {
          throw new AppError(400, "A parent or guardian name is required");
        }
      }

      // Desk picked a person from phone lookup — prefer that id over fuzzy name matching.
      let existing = input.patientId ? await findPatient(clinicOf(staff), input.patientId) : undefined;
      if (input.patientId) {
        if (!existing) throw new AppError(404, "Patient not found");
        if (existing.phoneE164 !== phone) {
          throw new AppError(400, "That patient is registered on a different phone number");
        }
      } else {
        // Exact spelling always reuses. Fuzzy merge skipped when desk chose "New person".
        existing = await findPatientByPhoneAndName(clinicOf(staff), phone, fullName);
        if (!existing && !input.forceNewPatient) {
          existing = await findLikelyPatientOnPhone(clinicOf(staff), phone, fullName);
        }
      }
      if (existing) {
        const guardian = input.guardianName?.trim() || null;
        const deskPicked = Boolean(input.patientId);
        await updatePatientDetails(clinicOf(staff), existing.id, {
          // Never rename the stored patient; only fill blanks and refresh demographics.
          firstName: existing.firstName?.trim() ? existing.firstName : firstName || null,
          lastName: existing.lastName?.trim() ? existing.lastName : lastName || null,
          // Fuzzy auto-reuse must not overwrite stored age/gender with form defaults (null / "male").
          gender: deskPicked ? (input.gender ?? existing.gender) : (existing.gender ?? input.gender ?? null),
          age: deskPicked
            ? input.age != null
              ? input.age
              : existing.age
            : (existing.age ?? input.age ?? null),
          guardianName: existing.guardianName || guardian,
        });
        return { id: existing.id, name: existing.name, ok: true as const, existing: true as const };
      }

      const patientId = crypto.randomUUID();
      const now = new Date().toISOString();
      const inserted = await insertPatientOrFindExisting({
        id: patientId,
        clinicId: clinicOf(staff),
        firstName,
        lastName,
        name: fullName,
        gender: input.gender ?? null,
        phoneE164: phone,
        age: input.age ?? null,
        consentAt: now,
        consentVersion: "2026-10-19",
        guardianName: input.guardianName?.trim() || null,
      });
      if (inserted.created) {
        await recordConsent({
          clinicId: clinicOf(staff),
          patientId: inserted.patient.id,
          phone,
          event: "given",
          channel: "desk",
          version: "2026-10-19",
          actor: staff.id,
        });
      }

      return {
        id: inserted.patient.id,
        name: inserted.patient.name,
        ok: true as const,
        existing: !inserted.created,
      };
    },

    async revealPhone(staff: StaffRecord, patientId: string) {
      // Desk (owner/reception) only — doctors must not unmask the whole clinic directory.
      assertDesk(staff);
      await assertRateLimit(`reveal:${staff.id}`, 60, 60 * 60_000);
      const patient = await findPatient(clinicOf(staff), patientId);
      if (!patient) throw new AppError(404, "Patient not found");
      await writeAudit({
        clinicId: clinicOf(staff),
        actor: staff.id,
        action: "reveal_phone",
        entity: "patient",
        entityId: patient.id,
      });
      return { phone: patient.phoneE164 };
    },

    async removePatient(staff: StaffRecord, patientId: string) {
      if (staff.role !== "owner") throw new AppError(403, "Only the owner can delete a patient");
      const clinicId = clinicOf(staff);
      const patient = await findPatient(clinicId, patientId);
      if (!patient) throw new AppError(404, "Patient not found");
      // Only this patient's open visits — siblings on the same number must not block delete.
      const openVisits = await listPatientVisits(clinicId, patient.id);
      const openCount = openVisits.filter(
        (row) =>
          (row.patientId === patient.id || !row.patientId) &&
          (row.status === "booked" || row.status === "arrived" || row.status === "in_consultation"),
      ).length;
      if (openCount > 0) {
        throw new AppError(
          400,
          `Finish or cancel ${openCount} open visit${openCount === 1 ? "" : "s"} for this patient before deleting.`,
        );
      }
      await softDeletePatient(clinicId, patient.id, new Date().toISOString());
      await writeAudit({
        clinicId,
        actor: staff.id,
        action: "delete_patient",
        entity: "patient",
        entityId: patient.id,
      });
      return { ok: true as const };
    },

    /**
     * A person at the desk answers a patient in the chat. WhatsApp only allows free text within
     * 24 hours of the patient's last message, so older chats are refused instead of failing silently.
     */
    async replyInChat(staff: StaffRecord, input: { thread: string; text: string }) {
      assertDesk(staff);
      const clinic = await findClinicById(clinicOf(staff));
      if (!clinic || !PLAN_LIMITS[clinic.plan || "starter"].allowDedicatedWhatsApp) {
        throw new AppError(403, "Replying on WhatsApp is included on Pro and Enterprise plans.");
      }
      const since = new Date(Date.now() - 24 * 60 * 60 * 1000).toISOString();
      const phone = (await recentInboundPhones(clinic.id, since)).find((row) => chatThread(clinic.id, row) === input.thread);
      if (!phone) {
        throw new AppError(409, "WhatsApp allows a typed reply only within 24 hours of the patient's last message. Please call the patient instead.");
      }
      const queued = await notifications.queueText({ clinicId: clinic.id, to: phone, text: input.text.trim(), author: "desk" });
      await notifications.deliverQueued(clinic.id);
      return { ok: true as const, id: queued.id };
    },
    /** The full number behind a chat, for calling the patient. Rate limited and audited like a patient reveal. */
    async revealChatPhone(staff: StaffRecord, thread: string) {
      assertDesk(staff);
      await assertRateLimit(`reveal:${staff.id}`, 60, 60 * 60_000);
      const clinicId = clinicOf(staff);
      const phone = (await chatPhones(clinicId)).find((row) => chatThread(clinicId, row) === thread);
      if (!phone) throw new AppError(404, "Chat not found");
      await writeAudit({ clinicId, actor: staff.id, action: "reveal_phone", entity: "chat", entityId: thread });
      return { phone };
    },
    async messages(staff: StaffRecord) {
      assertDesk(staff);
      const clinic = await findClinicById(clinicOf(staff));
      if (!clinic || !PLAN_LIMITS[clinic.plan || "starter"].allowDedicatedWhatsApp) {
        throw new AppError(403, "WhatsApp message log is included on Pro and Enterprise plans.");
      }
      // Phone numbers are masked in every staff-facing response; revealing one is audited.
      return cachedRead(clinic.id, ["messages"], "messages", CACHE_TTL_MS, async () =>
        (await listMessages(clinic.id)).map((row) => ({
          ...row,
          thread: row.to ? chatThread(clinic.id, row.to) : null,
          to: row.to ? maskPhone(row.to) : row.to,
        })),
      );
    },

    async publicTv(slug: string, doctorId: string | undefined) {
      const clinic = await findClinicBySlugSafe(slug);
      if (!PLAN_LIMITS[clinic.plan || "starter"].allowTvDisplay) {
        throw new AppError(403, "Waiting-room TV is included on Pro and Enterprise plans.");
      }
      return this.publicQueue(slug, doctorId, undefined);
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
      return renderPrescriptionPdf({ clinic, appointment: row, rx: row.digitalRx });
    },

    async setRecall(staff: StaffRecord, patientId: string, everyMonths: number | null) {
      assertDesk(staff);
      const clinicId = clinicOf(staff);
      const patient = await findPatient(clinicId, patientId);
      if (!patient) throw new AppError(404, "Patient not found");
      const clinic = await findClinicById(clinicId);
      const nextDate = everyMonths ? addMonths(getClinicToday(clinic?.timezone || "Asia/Kolkata"), everyMonths) : null;
      await setPatientRecall(clinicId, patientId, everyMonths, nextDate);
      return { ok: true as const, recallEveryMonths: everyMonths, nextRecallDate: nextDate };
    },

    async publicQueue(slug: string, doctorId: string | undefined, token: number | undefined) {
      const snapshot = await publicSnapshots.get(`${slug}|${doctorId ?? ""}`, () => buildPublicSnapshot(slug, doctorId));
      const yours =
        token === undefined
          ? undefined
          : (snapshot.rows.find((row) => row.tokenNo === token && row.activeIndex >= 0) ??
            snapshot.rows.find((row) => row.tokenNo === token));
      return {
        ...snapshot.base,
        yourToken: yours
          ? {
              tokenNo: yours.tokenNo,
              status: yours.status,
              position: Math.max(0, yours.activeIndex),
              estWaitMinutes:
                yours.activeIndex > 0 ? yours.activeIndex * snapshot.avgConsultMinutes + snapshot.delayMinutes : null,
            }
          : null,
      };
    },
  };

  async function buildPublicSnapshot(slug: string, doctorId: string | undefined): Promise<PublicSnapshot> {
    const clinic = await findClinicBySlugSafe(slug);
    let targetDoctorId = doctorId;
    if (!targetDoctorId || targetDoctorId === "default") {
      const doctors = await listDoctors(clinic.id);
      const activeDoctor = doctors.find((d) => d.isActive) ?? doctors[0];
      if (!activeDoctor) throw new AppError(404, "No active doctors found for this clinic");
      targetDoctorId = activeDoctor.id;
    }
    const today = getClinicToday(clinic.timezone);
    const day = await describeDay(clinic.id, targetDoctorId, today);
    const active = orderedActive(day.rows);
    // Everyone still in line except the patient currently with the doctor.
    const waitingRows = active.filter((row) => row.status !== "in_consultation");
    // Recently finished visits (token order) — patients scan the QR to see who already went.
    const completedOrdered = day.rows
      .filter((row) => row.status === "done")
      .sort((a, b) => a.tokenNo - b.tokenNo);
    const recentCompleted = completedOrdered.slice(-8).map((row) => row.tokenNo);
    const lastCalled = recentCompleted.length > 0 ? recentCompleted[recentCompleted.length - 1]! : null;
    const expose = options.publicQueueExposeNames === true;
    return {
      base: {
        clinicName: clinic.name,
        clinicLogoUrl: clinic.logoUrl ?? null,
        country: clinic.country,
        currency: clinic.currency,
        currencySymbol: clinic.currencySymbol,
        dateFormat: clinic.dateFormat,
        timezone: clinic.timezone,
        doctorName: day.doctor.name,
        doctorSpecialty: day.doctor.specialty ?? null,
        doctorPhotoUrl: day.doctor.photoUrl ?? null,
        roomNumber: day.doctor.roomNumber ?? null,
        doctorAway: Boolean(day.paused),
        nowServing: day.serving?.tokenNo ?? null,
        // This endpoint has no login. Show initials only, and no age or gender, unless the
        // operator explicitly turned names on with PUBLIC_QUEUE_EXPOSE_NAMES.
        nowServingPatientName: day.serving ? (expose ? day.serving.patientName : initialsOf(day.serving.patientName)) : null,
        recentCompleted,
        lastCalled,
        waitingTokens: waitingRows.map((row) => row.tokenNo),
        waitingList: waitingRows.map((row, index) => ({
          tokenNo: row.tokenNo,
          patientName: expose ? row.patientName : initialsOf(row.patientName),
          gender: expose ? (row.patientGender ?? null) : null,
          age: expose ? (row.patientAge ?? null) : null,
          status: row.status,
          position: index + 1,
          priority: row.priority ?? "normal",
          isHold: row.isHold === true,
        })),
      },
      avgConsultMinutes: day.doctor.avgConsultMinutes || 8,
      delayMinutes: day.delay,
      rows: day.rows.map((row) => ({
        id: row.id,
        tokenNo: row.tokenNo,
        status: row.status,
        activeIndex: active.findIndex((item) => item.id === row.id),
      })),
    };
  }
}

function toCard(row: ReturnType<typeof orderedActive>[number], active: ReturnType<typeof orderedActive>, delay: number) {
  const position = Math.max(0, active.findIndex((item) => item.id === row.id));
  const minutes = position * row.avgConsultMinutes + delay;
  let waitLabel = position === 0 ? "Now" : `${Math.max(0, Math.round(minutes * 0.7))}–${Math.round(minutes * 1.3)} min`;
  if (row.isHold) {
    waitLabel = "On Hold";
  } else if (row.priority === "emergency") {
    waitLabel = "⚡ Emergency";
  }
  return {
    id: row.id,
    tokenNo: row.tokenNo,
    patientName: row.patientName,
    firstName: row.patientFirstName ?? null,
    lastName: row.patientLastName ?? null,
    gender: row.patientGender ?? null,
    age: row.patientAge,
    source: row.source,
    status: row.status,
    phoneMasked: maskPhone(row.patientPhone),
    patientId: row.patientId,
    position,
    waitLabel,
    followUpDate: row.followUpDate ?? null,
    followUpNotes: row.followUpNotes ?? null,
    followUpStatus: row.followUpStatus ?? null,
    timeSlot: row.timeSlot ?? null,
    priority: row.priority ?? "normal",
    isHold: row.isHold ?? false,
    holdReason: row.holdReason ?? null,
    patientReply: row.patientReply ?? null,
    patientReplyAt: row.patientReplyAt ?? null,
    online: row.online === true,
    phoneVerified: row.phoneVerified ?? null,
    consultationFee: row.consultationFee ?? null,
    paymentStatus: row.paymentStatus ?? "pending",
    paymentMode: row.paymentMode ?? null,
    advancePaidInr: row.advancePaidInr ?? null,
    paymentSource: row.paymentSource ?? null,
    paidOnline: row.paymentSource === "razorpay",
    billingLines: row.billingLines ?? null,
    refundOutsideAt: row.refundOutsideAt ?? null,
    refundOutsideNote: row.refundOutsideNote ?? null,
    creditNoteDocumentId: row.creditNoteDocumentId ?? null,
    referredBy: row.referredBy ?? null,
    vitals: row.vitals ?? null,
    digitalRx: row.digitalRx ?? null,
  };
}

async function paymentReminderSent(clinicId: string, appointmentId: string) {
  // Only Meta-accepted sends count — a stuck "queued" row must not block a desk retry.
  const row = await collection<{ _id: string }>("messages").findOne(
    {
      clinicId,
      appointmentId,
      direction: "out",
      status: { $in: ["sent", "delivered", "read"] },
      template: { $in: templateNameFamily("visit_payment_due") },
    } as never,
    mongoOptions(),
  );
  return Boolean(row);
}

async function receiptSent(clinicId: string, appointmentId: string) {
  const row = await collection<{ _id: string }>("messages").findOne(
    {
      clinicId,
      appointmentId,
      direction: "out",
      status: { $in: ["sent", "delivered", "read"] },
      template: { $in: templateNameFamily("payment_receipt") },
    } as never,
    mongoOptions(),
  );
  return Boolean(row);
}

async function buildInvoicePdf(
  clinic: ClinicRecord,
  appointment: AppointmentRecord,
  kind: "full" | "advance",
) {
  const { findLabVisit } = await import("../../repositories/lab.repository.ts");
  const { renderInvoicePdf } = await import("./invoice-pdf.service.ts");
  if (kind === "advance") {
    const advance = appointment.advancePaidInr ?? 0;
    const pdf = await renderInvoicePdf({
      clinic,
      appointment,
      lines: [{ description: "Online advance", amountInr: advance }],
      totalInr: advance,
      paymentMode: "upi",
      kind: "advance",
    });
    const prefix = (clinic.invoicePrefix?.trim() || "INV").replace(/[^A-Za-z0-9-]/g, "").slice(0, 12) || "INV";
    return { pdf, fileName: `${prefix}-${appointment.visitDate}-${appointment.tokenNo}-advance.pdf` };
  }
  const lab = await findLabVisit(clinic.id, appointment.id);
  const billingLines = appointment.billingLines;
  const lines = lab?.tests?.length
    ? [
        ...lab.tests.map((test) => ({ description: test.name, amountInr: test.price })),
        ...(lab.homeCharge ? [{ description: "Home collection", amountInr: lab.homeCharge }] : []),
        ...(lab.discount?.amount
          ? [
              {
                description: `Discount${lab.discount.reason ? ` (${lab.discount.reason})` : ""}`,
                amountInr: -lab.discount.amount,
              },
            ]
          : []),
      ]
    : billingLines?.length
      ? billingLines.map((row) => ({ description: row.description, amountInr: row.amountInr }))
      : [{ description: "Consultation fee", amountInr: appointment.consultationFee ?? 0 }];
  const totalInr =
    lab?.total ??
    (billingLines?.length ? billingLines.reduce((sum, row) => sum + row.amountInr, 0) : null) ??
    appointment.consultationFee ??
    0;
  const {
    deriveInvoiceNo,
    ensureSaleDocument,
  } = await import("../../repositories/tax-document.repository.ts");
  const documentNo = deriveInvoiceNo(clinic.invoicePrefix, appointment.visitDate, appointment.tokenNo);
  const docKind = clinic.gstin && clinic.gstRatePercent > 0 ? ("tax_invoice" as const) : ("receipt" as const);
  if (appointment.paymentStatus === "paid" || appointment.paymentStatus === "free") {
    await ensureSaleDocument({
      clinicId: clinic.id,
      appointmentId: appointment.id,
      documentNo,
      kind: docKind,
      visitDate: appointment.visitDate,
      patientName: appointment.patientName,
      doctorName: appointment.doctorName,
      lines,
      totalInr,
      gstRatePercent: clinic.gstRatePercent,
      gstin: clinic.gstin,
      paymentMode: appointment.paymentMode ?? null,
    });
  }
  const pdf = await renderInvoicePdf({
    clinic,
    appointment,
    lines,
    totalInr,
    paymentMode: appointment.paymentMode ?? null,
    kind: "full",
    documentNo,
  });
  return { pdf, fileName: `${documentNo}.pdf` };
}

async function issueCreditNoteForRefund(
  clinic: ClinicRecord,
  appointment: AppointmentRecord,
  amountInr: number,
  reason: string | null,
) {
  const {
    deriveInvoiceNo,
    ensureCreditNote,
    ensureSaleDocument,
    findSaleDocument,
    formatCreditNoteNo,
    nextCreditNoteSeq,
  } = await import("../../repositories/tax-document.repository.ts");
  let sale = await findSaleDocument(clinic.id, appointment.id);
  if (!sale) {
    const lines = appointment.billingLines?.length
      ? appointment.billingLines.map((row) => ({ description: row.description, amountInr: row.amountInr }))
      : [{ description: "Consultation fee", amountInr: amountInr }];
    sale = await ensureSaleDocument({
      clinicId: clinic.id,
      appointmentId: appointment.id,
      documentNo: deriveInvoiceNo(clinic.invoicePrefix, appointment.visitDate, appointment.tokenNo),
      kind: clinic.gstin && clinic.gstRatePercent > 0 ? "tax_invoice" : "receipt",
      visitDate: appointment.visitDate,
      patientName: appointment.patientName,
      doctorName: appointment.doctorName,
      lines,
      totalInr: amountInr,
      gstRatePercent: clinic.gstRatePercent,
      gstin: clinic.gstin,
      paymentMode: appointment.paymentMode ?? null,
    });
  }
  const year = appointment.visitDate.slice(0, 4);
  const seq = await nextCreditNoteSeq(clinic.id);
  const documentNo = formatCreditNoteNo(clinic.invoicePrefix, year, seq);
  return ensureCreditNote({
    clinicId: clinic.id,
    appointmentId: appointment.id,
    documentNo,
    relatesToDocumentNo: sale?.documentNo ?? null,
    visitDate: appointment.visitDate,
    patientName: appointment.patientName,
    doctorName: appointment.doctorName,
    lines: [{ description: "Refund / cancellation", amountInr }],
    totalInr: amountInr,
    gstRatePercent: clinic.gstRatePercent,
    gstin: clinic.gstin,
    paymentMode: appointment.paymentMode ?? null,
    reason,
  });
}

function refundMoneyOnVisit(row: AppointmentRecord): { online: number; desk: number } {
  const fee = row.consultationFee ?? 0;
  const adv = row.advancePaidInr ?? 0;
  const onlinePaid = row.paymentSource === "razorpay";
  let online = 0;
  let desk = 0;
  if (adv > 0) {
    online += adv;
    if (row.paymentStatus === "paid" && fee > adv) desk += fee - adv;
  } else if (row.paymentStatus === "paid" && fee > 0) {
    if (onlinePaid) online += fee;
    else desk += fee;
  }
  return { online, desk };
}

/** Whole calendar days from `from` to `to` (ISO YYYY-MM-DD). */
function isoDateDiffDays(from: string, to: string): number {
  const [y1, m1, d1] = from.split("-").map(Number);
  const [y2, m2, d2] = to.split("-").map(Number);
  const a = Date.UTC(y1 ?? 0, (m1 ?? 1) - 1, d1 ?? 1);
  const b = Date.UTC(y2 ?? 0, (m2 ?? 1) - 1, d2 ?? 1);
  return Math.round((b - a) / (1000 * 60 * 60 * 24));
}

/** Same Desk / Online / Due rules as the dashboard collection strip. */
function tallyDayMoney(rows: AppointmentRecord[], opts?: { includeBookedPending?: boolean }) {
  const modes = { cash: 0, upi: 0, card: 0, online: 0, other: 0 };
  let collected = 0;
  let advance = 0;
  let refundOnline = 0;
  let refundDesk = 0;
  let refundOnlineOpen = 0;
  let refundDeskOpen = 0;
  const pending = { count: 0, amount: 0 };
  let visits = 0;
  const countBookedPending = opts?.includeBookedPending === true;

  for (const row of rows) {
    const fee = row.consultationFee ?? 0;
    const adv = row.advancePaidInr ?? 0;
    const onlinePaid = row.paymentSource === "razorpay";
    const deskMode =
      row.paymentMode === "cash" || row.paymentMode === "upi" || row.paymentMode === "card" ? row.paymentMode : "other";

    if (row.status === "cancelled" || row.status === "no_show") {
      const money = refundMoneyOnVisit(row);
      refundOnline += money.online;
      refundDesk += money.desk;
      if (!row.refundOutsideAt) {
        refundOnlineOpen += money.online;
        refundDeskOpen += money.desk;
      }
      continue;
    }

    visits += 1;
    if (adv > 0 && row.paymentStatus === "pending") advance += adv;

    if (row.paymentStatus === "paid" && fee > 0) {
      collected += fee;
      if (adv > 0 && onlinePaid) {
        modes.online += adv;
        const rest = Math.max(0, fee - adv);
        if (rest > 0) modes[deskMode] += rest;
      } else if (onlinePaid) {
        modes.online += fee;
      } else {
        modes[deskMode] += fee;
      }
    } else if (
      row.paymentStatus === "pending" &&
      fee > 0 &&
      (countBookedPending || row.status !== "booked")
    ) {
      pending.count += 1;
      pending.amount += Math.max(0, fee - adv);
    }
  }

  const deskTotal = modes.cash + modes.upi + modes.card + modes.other;
  return {
    collected,
    modes,
    pending,
    advance,
    refundOnline,
    refundDesk,
    refundOnlineOpen,
    refundDeskOpen,
    visits,
    deskTotal,
    onlineTotal: modes.online,
    expectedCash: modes.cash,
  };
}

function doctorSettlementRows(rows: AppointmentRecord[], opts?: { includeBookedPending?: boolean }) {
  const byDoctor = new Map<
    string,
    {
      doctorId: string;
      doctorName: string;
      visits: number;
      collected: number;
      desk: number;
      online: number;
      pending: number;
      refundOpen: number;
    }
  >();
  const countBookedPending = opts?.includeBookedPending === true;
  for (const row of rows) {
    const key = row.doctorId;
    const entry = byDoctor.get(key) ?? {
      doctorId: row.doctorId,
      doctorName: row.doctorName,
      visits: 0,
      collected: 0,
      desk: 0,
      online: 0,
      pending: 0,
      refundOpen: 0,
    };
    if (row.status === "cancelled" || row.status === "no_show") {
      if (!row.refundOutsideAt) {
        const money = refundMoneyOnVisit(row);
        entry.refundOpen += money.online + money.desk;
      }
      byDoctor.set(key, entry);
      continue;
    }
    entry.visits += 1;
    const fee = row.consultationFee ?? 0;
    const adv = row.advancePaidInr ?? 0;
    const onlinePaid = row.paymentSource === "razorpay";
    if (row.paymentStatus === "paid" && fee > 0) {
      entry.collected += fee;
      if (adv > 0 && onlinePaid) {
        entry.online += adv;
        entry.desk += Math.max(0, fee - adv);
      } else if (onlinePaid) {
        entry.online += fee;
      } else {
        entry.desk += fee;
      }
    } else if (
      row.paymentStatus === "pending" &&
      fee > 0 &&
      (countBookedPending || row.status !== "booked")
    ) {
      entry.pending += Math.max(0, fee - adv);
    }
    byDoctor.set(key, entry);
  }
  return [...byDoctor.values()]
    .filter((row) => row.visits > 0 || row.collected > 0 || row.pending > 0 || row.refundOpen > 0)
    .sort((a, b) => b.collected - a.collected || a.doctorName.localeCompare(b.doctorName));
}

/** After deliverQueued: whether Meta accepted the pay reminder (or it is still queued / failed). */
async function latestOutboundDelivery(
  clinicId: string,
  appointmentId: string,
  logical: string,
): Promise<{ status: "sent" | "queued" | "failed"; failReason: string | null }> {
  const row = await collection<{ status: string; error?: string | null }>("messages").findOne(
    {
      clinicId,
      appointmentId,
      direction: "out",
      template: { $in: templateNameFamily(logical) },
    } as never,
    { sort: { createdAt: -1 }, ...mongoOptions() },
  );
  if (!row) return { status: "queued", failReason: null };
  if (row.status === "failed" || row.status === "undelivered") {
    return { status: "failed", failReason: row.error?.trim() || "WhatsApp could not send this message." };
  }
  if (row.status === "sent" || row.status === "delivered" || row.status === "read") {
    return { status: "sent", failReason: null };
  }
  return { status: "queued", failReason: null };
}

async function doctorForStaff(staff: StaffRecord, doctorId: string) {
  if (staff.role === "doctor") {
    if (!staff.doctorId || staff.doctorId !== doctorId) throw new AppError(403, "You can only open your own queue");
    return staff.doctorId;
  }
  if (!(await findDoctor(clinicOf(staff), doctorId))) throw new AppError(404, "Doctor not found");
  return doctorId;
}

function assertDesk(staff: StaffRecord) {
  if (staff.role === "doctor") throw new AppError(403, "Reception or the owner can do that");
}

/** Owner, reception, and doctors may search/view the patient list (masked phones). */
function assertClinicStaff(staff: StaffRecord) {
  if (staff.role !== "owner" && staff.role !== "receptionist" && staff.role !== "doctor") {
    throw new AppError(403, "Sign in to the clinic desk to do that");
  }
}

function assertDeskPaymentMode(
  plan: ClinicPlan | undefined,
  country: ClinicCountry | undefined,
  paymentStatus?: PaymentStatus,
  paymentMode?: PaymentMode | null,
) {
  if (paymentStatus !== "paid") return;
  if (!paymentMode) {
    throw new AppError(400, "Choose how the fee was collected (cash, UPI, card, …).");
  }
  if (!isDeskModeAllowed(plan || "starter", country || "IN", paymentMode)) {
    throw new AppError(403, "That payment mode is not included in this clinic's plan.");
  }
}

async function findClinicBySlugSafe(slug: string) {
  const clinic = await findClinicBySlug(slug);
  if (!clinic) throw new AppError(404, "Clinic not found");
  if (clinic.status && clinic.status !== "active") {
    // Anyone can open this page: the clinic's internal reason (billing, a dispute) stays private.
    throw new AppError(403, "The live queue for this clinic is not available right now. Please contact the clinic.");
  }
  return clinic;
}

/** A stable id for one patient's chat, so the desk can group and answer it without the phone number. */
function chatThread(clinicId: string, phone: string) {
  return createHash("sha256").update(`${clinicId}:${phone}`).digest("hex").slice(0, 16);
}

/** The turn alert and "you are next" sent to each visit, by when they went out. */
async function turnMessagesFor(clinicId: string, appointmentIds: string[]) {
  const out = new Map<string, { alertedAt: string | null; remindedAt: string | null }>();
  if (appointmentIds.length === 0) return out;
  const rows = await collection<{ appointmentId: string; template: string | null; createdAt: string; status: string }>("messages")
    .find({ clinicId, appointmentId: { $in: appointmentIds }, direction: "out", status: { $ne: "failed" }, template: { $ne: null } } as never, mongoOptions())
    .project<{ appointmentId: string; template: string; createdAt: string }>({ appointmentId: 1, template: 1, createdAt: 1 })
    .toArray();
  for (const row of rows) {
    const logical = logicalTemplateName(row.template);
    if (logical !== "turn_alert" && logical !== "turn_reminder") continue;
    const entry = out.get(row.appointmentId) ?? { alertedAt: null, remindedAt: null };
    if (logical === "turn_alert") entry.alertedAt = row.createdAt;
    else entry.remindedAt = row.createdAt;
    out.set(row.appointmentId, entry);
  }
  return out;
}

/** "Back in about 30 minutes", or "soon" when the doctor did not say. */
function backInLabel(minutes: number | null) {
  if (!minutes || minutes <= 0) return "soon";
  if (minutes % 60 === 0) return `about ${minutes / 60} ${minutes === 60 ? "hour" : "hours"}`;
  return `about ${minutes} minutes`;
}

/** Waiting patients who are not at the clinic yet and can get WhatsApp. */
function reachable(row: AppointmentRecord) {
  return row.status === "booked" && Boolean(row.patientPhone) && !row.noWhatsApp;
}

async function tellPaused(notifications: NotificationService, clinic: ClinicRecord, doctorId: string, today: string, backInMinutes: number | null) {
  const doctor = await findDoctor(clinic.id, doctorId);
  const waiting = orderedActive(await listDayAppointments(doctorId, today)).filter(reachable);
  let count = 0;
  for (const row of waiting) {
    const queued = await notifications.queueTemplate({
      clinicId: clinic.id,
      appointmentId: row.id,
      template: "queue_paused",
      to: row.patientPhone,
      params: [
        row.patientName.split(" ")[0] ?? row.patientName,
        doctor?.name ?? row.doctorName,
        String(row.tokenNo),
        backInLabel(backInMinutes),
        notifications.queueLink(clinic.slug, doctorId, row.tokenNo),
      ],
    });
    if (queued.created) count += 1;
  }
  await notifications.deliverQueued(clinic.id);
  return count;
}

async function tellResumed(notifications: NotificationService, clinic: ClinicRecord, doctorId: string, today: string, pausedSince: string) {
  const doctor = await findDoctor(clinic.id, doctorId);
  const active = orderedActive(await listDayAppointments(doctorId, today));
  // The next few in line (as many as the turn alert covers) who heard about the pause.
  const front = active
    .filter((row) => row.status === "booked" || row.status === "arrived")
    .slice(0, Math.max(1, clinic.turnAlertAhead))
    .filter(reachable);
  if (front.length === 0) return 0;
  const told = await collection<{ appointmentId: string }>("messages")
    .find({ clinicId: clinic.id, appointmentId: { $in: front.map((row) => row.id) }, template: { $in: templateNameFamily("queue_paused") }, createdAt: { $gte: pausedSince } } as never, mongoOptions())
    .project<{ appointmentId: string }>({ appointmentId: 1 })
    .toArray();
  const toldIds = new Set(told.map((row) => row.appointmentId));
  const already = await turnMessagesFor(clinic.id, front.map((row) => row.id));
  let count = 0;
  for (const row of front) {
    if (!toldIds.has(row.id) || already.get(row.id)?.remindedAt) continue;
    try {
      const queued = await notifications.queueTemplate({
        clinicId: clinic.id,
        appointmentId: row.id,
        template: "turn_reminder",
        to: row.patientPhone,
        params: [row.patientName, doctor?.name ?? row.doctorName, String(row.tokenNo), notifications.queueLink(clinic.slug, doctorId, row.tokenNo)],
      });
      if (queued.created) count += 1;
    } catch (error) {
      if (!(error instanceof Error && /E11000|duplicate key/i.test(error.message))) throw error;
    }
  }
  await notifications.deliverQueued(clinic.id);
  return count;
}
