import { randomUUID } from "node:crypto";
import { effectiveAutomation, isDeskModeAllowed, type PaymentMode, type StaffRecord, canRunDesk, planLimitsFor } from "../../domain.ts";
import { listClinicStaff } from "../../repositories/staff.repository.ts";
import { clinicOf } from "../../lib/access.ts";
import { formatClinicDate, getClinicToday, isValidIsoDate } from "../../lib/dates.ts";
import { AppError } from "../../lib/errors.ts";
import { signLabReportToken, readLabReportToken } from "../../lib/lab-report-link.ts";
import { clinicBookingPageUrl } from "../../lib/booking-link.ts";
import { signDeskToken } from "../../lib/rebook-link.ts";
import { signInvoiceToken } from "../../lib/invoice-link.ts";
import { maskPhone } from "../../lib/phone.ts";
import { findAppointment, updatePayment, updateStatus } from "../../repositories/appointment.repository.ts";
import { writeAudit } from "../../repositories/audit.repository.ts";
import { findClinicById, type ClinicRecord } from "../../repositories/clinic.repository.ts";
import { clearAdvancePaymentReceipt } from "../../repositories/message.repository.ts";
import { insertDoctor, listDoctors, replaceSchedules, setDoctorDuty } from "../../repositories/doctor.repository.ts";
import {
  findLabReport,
  findLabVisit,
  getLabSettings,
  homeChargeFor,
  saveLabSettings,
  insertLabReport,
  insertLabTest,
  labVisitsFor,
  listLabTests,
  updateLabTest,
  updateLabVisit,
  type LabSettings,
  type LabTest,
  type LabVisit,
  type SampleStatus,
  type SampleType,
} from "../../repositories/lab.repository.ts";
import { collection, mongoOptions } from "../../db/database.ts";
import type { NotificationService } from "../whatsapp/notification.service.ts";
import { preparationLine, testNames } from "./lab-messages.ts";
import { renderLabTestOrderPdf } from "./lab-order-pdf.service.ts";
import { createLabResults } from "./lab-results.service.ts";
import { fetchLogo } from "../clinic/rx-pdf.service.ts";

const SAMPLE_TYPES: SampleType[] = ["blood", "urine", "stool", "swab", "other"];
/** Largest report PDF a lab can upload. */
export const MAX_REPORT_BYTES = 8 * 1024 * 1024;

export type LabTestInput = {
  name: string;
  price: number;
  sampleType: SampleType;
  fastingHours: number;
  reportTime: string;
  homeCollection: boolean;
  active?: boolean;
  /** For a package: the ids of the tests it bundles (2 or more). */
  includes?: string[];
};

function cleanTest(input: LabTestInput) {
  const name = input.name.trim().replace(/\s+/g, " ");
  if (name.length < 2 || name.length > 80) throw new AppError(400, "Enter the test name, like CBC or Thyroid profile.");
  if (!Number.isFinite(input.price) || input.price < 0 || input.price > 200000) throw new AppError(400, "Enter the price in rupees.");
  if (!SAMPLE_TYPES.includes(input.sampleType)) throw new AppError(400, "Choose the sample type.");
  if (!Number.isInteger(input.fastingHours) || input.fastingHours < 0 || input.fastingHours > 16) throw new AppError(400, "Fasting is 0 to 16 hours.");
  return {
    name,
    price: Math.round(input.price),
    sampleType: input.sampleType,
    fastingHours: input.fastingHours,
    reportTime: input.reportTime.trim().slice(0, 40) || "Same day",
    homeCollection: Boolean(input.homeCollection),
  };
}

/**
 * A package's details come from the tests inside it: the longest fast, one sample type (or
 * "other" for a mix), and home collection only when every test inside can be collected at home.
 */
function packageFrom(clean: ReturnType<typeof cleanTest>, includes: string[] | undefined, catalogue: LabTest[], selfId?: string) {
  const ids = [...new Set(includes ?? [])];
  if (ids.length === 0) return { ...clean, includes: [] as string[] };
  if (ids.length < 2) throw new AppError(400, "A package needs at least 2 tests.");
  if (ids.length > 40) throw new AppError(400, "A package can have up to 40 tests.");
  const inside = ids.map((id) => catalogue.find((row) => row.id === id));
  if (inside.some((row) => !row || row.id === selfId)) throw new AppError(400, "Choose the package's tests from your list.");
  const tests = inside as LabTest[];
  if (tests.some((row) => row.includes.length > 0)) throw new AppError(400, "A package cannot hold another package. Choose single tests.");
  const sampleTypes = [...new Set(tests.map((row) => row.sampleType))];
  return {
    ...clean,
    fastingHours: Math.max(0, ...tests.map((row) => row.fastingHours)),
    sampleType: sampleTypes.length === 1 ? sampleTypes[0]! : ("other" as SampleType),
    homeCollection: clean.homeCollection && tests.every((row) => row.homeCollection),
    includes: tests.map((row) => row.id),
  };
}

/** The lab part of a visit as the desk and the collector see it, with the package contents spelled out. */
function priced(lab: LabVisit) {
  return {
    ...lab,
    subtotal: lab.subtotal ?? lab.total + (lab.discount?.amount ?? 0) - (lab.homeCharge ?? 0),
    homeCharge: lab.homeCharge ?? 0,
    discount: lab.discount ?? null,
    referredBy: lab.referredBy ?? null,
    paidTo: lab.paidTo ?? null,
  };
}

/** A lab's desk and its collectors. A collector only ever reaches the visits it is sent on. */
async function labForCollector(staff: StaffRecord) {
  if (!canRunDesk(staff) && staff.role !== "collector") throw new AppError(403, "This is for the lab's team.");
  const clinic = await findClinicById(clinicOf(staff));
  if (!clinic) throw new AppError(404, "Lab not found");
  if (clinic.kind !== "lab") throw new AppError(403, "This is for labs on ClinicTurn.");
  return clinic;
}

/** The visit, or "not found" for a collector who was not sent on it. */
function assertOwnVisit(staff: StaffRecord, lab: LabVisit | null) {
  if (staff.role === "collector" && lab?.assignedTo?.staffId !== staff.id) throw new AppError(404, "Lab visit not found");
}

/** Labs only: reception and the owner run the lab desk. */
async function labFor(staff: StaffRecord) {
  if (!canRunDesk(staff)) throw new AppError(403, "The lab desk is for the lab's owner and reception.");
  const clinic = await findClinicById(clinicOf(staff));
  if (!clinic) throw new AppError(404, "Lab not found");
  if (clinic.kind !== "lab") throw new AppError(403, "This is for labs on ClinicTurn.");
  return clinic;
}

/** "Fast for 10 hours: water is fine." or a plain "nothing special" line. */
export { preparationLine } from "./lab-messages.ts";

export function createLabService(notifications: NotificationService, secret: string, apiBaseUrl: string) {
  const reportLink = (reportId: string) => `${apiBaseUrl.replace(/\/$/, "")}/public/lab-report?t=${signLabReportToken(reportId, secret)}`;

  /** Saves a report privately, marks the visit ready and sends the patient a link that only they can open. */
  const deliver = async (staff: StaffRecord, clinic: ClinicRecord, visit: NonNullable<Awaited<ReturnType<typeof findAppointment>>>, lab: LabVisit, file: { fileName: string; data: Buffer }) => {
    const appointmentId = visit.id;
    const reportId = randomUUID();
    const fileName = (file.fileName.trim() || "report.pdf").replace(/[^\w .()-]/g, "_").slice(0, 80);
    await insertLabReport({ id: reportId, clinicId: clinic.id, appointmentId, fileName, data: file.data, uploadedBy: staff.id });
    const now = new Date().toISOString();
    await updateLabVisit(appointmentId, { sampleStatus: "ready", reportReadyAt: now, reportId, collectedAt: lab.collectedAt ?? now });
    if (visit.status !== "done") {
      await updateStatus(appointmentId, "done", { arrivedAt: now, startedAt: now, completedAt: now }, visit.status);
    }
    await notifications.queueTemplate({
      clinicId: clinic.id,
      appointmentId,
      template: "lab_report_ready",
      to: visit.patientPhone,
      params: [visit.patientName.split(" ")[0] ?? visit.patientName, testNames(lab), clinic.name, reportLink(reportId)],
    });
    // With the report in hand, a review request (Pro and up, when the lab has a review link). Not again with a corrected one.
    if (!lab.reportId && planLimitsFor(clinic).allowGoogleReview && clinic.googleReviewUrl) {
      await notifications.queueTemplate({
        clinicId: clinic.id,
        appointmentId,
        template: "lab_review",
        to: visit.patientPhone,
        params: [visit.patientName.split(" ")[0] ?? visit.patientName, clinic.name, clinic.googleReviewUrl],
      });
    }
    await notifications.deliverQueued(clinic.id);
    return reportId;
  };

  return {
    ...createLabResults({ labFor, deliver }),

    /**
     * A lab's two collection counters, made from its opening hours the first time they are saved:
     * "Lab visit" (15-minute slots at the lab) and "Home collection" (1-hour windows at home).
     */
    async ensureCounters(clinicId: string) {
      const clinic = await findClinicById(clinicId);
      if (!clinic || clinic.kind !== "lab") return;
      const existing = await listDoctors(clinic.id);
      const weekly = clinic.clinicWeeklyHours ?? [];
      const rows = (maxTokens: number) =>
        weekly.flatMap((day) =>
          day.closed
            ? []
            : day.open24Hours
              ? [{ weekday: day.weekday, startTime: "00:00", endTime: "23:59", maxTokens }]
              : (day.shifts.length ? day.shifts : [{ openTime: clinic.clinicOpenTime, closeTime: clinic.clinicCloseTime }]).map((shift) => ({
                  weekday: day.weekday,
                  startTime: shift.openTime,
                  endTime: shift.closeTime,
                  maxTokens,
                })),
        );
      for (const [kind, name, minutes, max] of [["visit", "Lab visit", 15, 80], ["home", "Home collection", 60, 20]] as const) {
        if (existing.some((row) => row.labCounter === kind)) continue;
        const id = randomUUID();
        await insertDoctor({ id, clinicId: clinic.id, name, specialty: kind === "home" ? "Sample collected at the patient's home" : "Sample collected at the lab", avgConsultMinutes: minutes, labCounter: kind });
        await replaceSchedules(id, rows(max));
        // Counters are always open for booking; there is no doctor to go on duty.
        await setDoctorDuty(clinic.id, id, true);
      }
    },

    async tests(staff: StaffRecord) {
      const clinic = await labFor(staff);
      return listLabTests(clinic.id);
    },

    async addTest(staff: StaffRecord, input: LabTestInput) {
      const clinic = await labFor(staff);
      const all = await listLabTests(clinic.id);
      const clean = packageFrom(cleanTest(input), input.includes, all);
      if (all.some((row) => row.name.toLowerCase() === clean.name.toLowerCase())) throw new AppError(409, `${clean.name} is already in your tests.`);
      return insertLabTest({ id: randomUUID(), clinicId: clinic.id, ...clean, active: true, createdAt: new Date().toISOString() });
    },

    async updateTest(staff: StaffRecord, testId: string, input: LabTestInput) {
      const clinic = await labFor(staff);
      const all = await listLabTests(clinic.id);
      const current = all.find((row) => row.id === testId);
      if (!current) throw new AppError(404, "Test not found");
      // A single test stays a single test; a package stays a package.
      if (current.includes.length > 0 !== (input.includes?.length ?? 0) > 0) {
        throw new AppError(400, current.includes.length ? "Keep at least 2 tests in the package." : "Add a package as a new item.");
      }
      const clean = packageFrom(cleanTest(input), input.includes, all, testId);
      if (all.some((row) => row.id !== testId && row.name.toLowerCase() === clean.name.toLowerCase())) throw new AppError(409, `${clean.name} is already in your tests.`);
      const updated = await updateLabTest(clinic.id, testId, { ...clean, active: input.active !== false });
      if (!updated) throw new AppError(404, "Test not found");
      return updated;
    },

    /** The day's lab visits with their tests, collection place and sample status. */
    async visits(staff: StaffRecord, date: string) {
      const clinic = await labFor(staff);
      if (!isValidIsoDate(date)) throw new AppError(400, "Choose a valid date");
      const rows = await collection<{ _id: string; doctorId: string; patientId: string; tokenNo: number; status: string; timeSlot?: string | null; paymentStatus?: string; paymentMode?: string | null; consultationFee?: number | null; lab?: LabVisit | null; labResults?: unknown }>("appointments")
        .find({ clinicId: clinic.id, visitDate: date, deletedAt: null, lab: { $ne: null }, rescheduledToDate: { $in: [null, undefined] } } as never, mongoOptions())
        .sort({ tokenNo: 1 })
        .toArray();
      const patients = new Map(
        (await collection<{ _id: string; name: string; phoneE164: string; age?: number | null; gender?: string | null }>("patients")
          .find({ _id: { $in: rows.map((row) => row.patientId) } }, mongoOptions())
          .toArray()).map((row) => [row._id, row]),
      );
      return rows.map((row) => {
        const patient = patients.get(row.patientId);
        return {
          id: row._id,
          tokenNo: row.tokenNo,
          status: row.status,
          timeSlot: row.timeSlot ?? null,
          patientName: patient?.name ?? "Patient",
          phoneMasked: patient?.phoneE164 ? maskPhone(patient.phoneE164, clinic.country) : null,
          age: patient?.age ?? null,
          gender: patient?.gender ?? null,
          paymentStatus: row.paymentStatus ?? "pending",
          paymentMode: row.paymentMode ?? null,
          total: row.lab?.total ?? row.consultationFee ?? 0,
          resultsTyped: Boolean(row.labResults),
          lab: priced(row.lab!),
        };
      });
    },

    /**
     * A collector's day: the home visits it is sent on, in time order, with the full phone number
     * to call and the address to go to. The owner and reception see their own the same way.
     */
    async myVisits(staff: StaffRecord, date: string) {
      const clinic = await labForCollector(staff);
      if (!isValidIsoDate(date)) throw new AppError(400, "Choose a valid date");
      const rows = await collection<{ _id: string; patientId: string; tokenNo: number; status: string; timeSlot?: string | null; paymentStatus?: string; paymentMode?: string | null; consultationFee?: number | null; lab: LabVisit }>("appointments")
        .find({ clinicId: clinic.id, visitDate: date, deletedAt: null, status: { $ne: "cancelled" }, "lab.collection": "home", "lab.assignedTo.staffId": staff.id, rescheduledToDate: { $in: [null, undefined] } } as never, mongoOptions())
        .toArray();
      const patients = new Map(
        (await collection<{ _id: string; name: string; phoneE164: string; age?: number | null; gender?: string | null }>("patients")
          .find({ _id: { $in: rows.map((row) => row.patientId) } }, mongoOptions())
          .toArray()).map((row) => [row._id, row]),
      );
      const minutes = (slot: string | null | undefined) => {
        const match = slot?.match(/^(\d{1,2}):(\d{2})\s*(AM|PM)/i);
        if (!match) return 24 * 60;
        return ((Number(match[1]) % 12) + (match[3]!.toUpperCase() === "PM" ? 12 : 0)) * 60 + Number(match[2]);
      };
      return rows
        .sort((a, b) => minutes(a.timeSlot) - minutes(b.timeSlot) || a.tokenNo - b.tokenNo)
        .map((row) => {
          const patient = patients.get(row.patientId);
          return {
            id: row._id,
            tokenNo: row.tokenNo,
            status: row.status,
            timeSlot: row.timeSlot ?? null,
            patientName: patient?.name ?? "Patient",
            // The collector has to call the patient at the door; only its own visits come here.
            phone: patient?.phoneE164 ?? null,
            age: patient?.age ?? null,
            gender: patient?.gender ?? null,
            paymentStatus: row.paymentStatus ?? "pending",
            paymentMode: row.paymentMode ?? null,
            total: row.lab.total,
            lab: priced(row.lab),
          };
        });
    },

    /** Marks a lab visit paid. A collector takes cash or UPI at the door, on its own visits only. */
    async markPaid(staff: StaffRecord, appointmentId: string, mode: PaymentMode) {
      const clinic = await labForCollector(staff);
      const visit = await findAppointment(clinic.id, appointmentId);
      const lab = await findLabVisit(clinic.id, appointmentId);
      assertOwnVisit(staff, lab);
      if (!visit || !lab) throw new AppError(404, "Lab visit not found");
      if (visit.status === "cancelled") throw new AppError(409, "This booking was cancelled.");
      if (staff.role === "collector" && mode !== "cash" && mode !== "upi") throw new AppError(400, "Collect cash or UPI at the door.");
      if (!isDeskModeAllowed(clinic.plan || "starter", clinic.country || "IN", mode)) throw new AppError(403, "That payment mode is not included in this lab's plan.");
      await updatePayment(appointmentId, { consultationFee: lab.total, paymentStatus: "paid", paymentMode: mode });
      await updateLabVisit(appointmentId, { paidTo: { staffId: staff.id, name: staff.name } });
      // Same receipt WhatsApp as the clinic desk (once per visit when the switch is on).
      // Clear a prior online-advance receipt so the final bill amount can send.
      if (
        visit.patientPhone &&
        !visit.noWhatsApp &&
        effectiveAutomation(clinic.plan, clinic.automation).paymentReceipt
      ) {
        try {
          await clearAdvancePaymentReceipt(appointmentId);
          const invoiceUrl = `${apiBaseUrl.replace(/\/$/, "")}/public/invoice?t=${signInvoiceToken(appointmentId, secret)}`;
          await notifications.queueTemplate({
            clinicId: clinic.id,
            appointmentId,
            template: "payment_receipt",
            to: visit.patientPhone,
            params: [
              visit.patientName.split(" ")[0] ?? visit.patientName,
              lab.total > 0 ? `₹${Math.round(lab.total).toLocaleString("en-IN")}` : "Free",
              clinic.name,
              String(visit.tokenNo),
              invoiceUrl,
            ],
          });
          await notifications.deliverQueued(clinic.id);
        } catch {
          // Payment stays recorded if WhatsApp fails.
        }
      }
      return { ok: true as const, total: lab.total };
    },

    /** A discount on one visit, before it is paid. Kept with who gave it and why. */
    async discount(staff: StaffRecord, appointmentId: string, input: { amount: number; reason: string }) {
      const clinic = await labFor(staff);
      const visit = await findAppointment(clinic.id, appointmentId);
      const lab = await findLabVisit(clinic.id, appointmentId);
      if (!visit || !lab) throw new AppError(404, "Lab visit not found");
      if (visit.paymentStatus === "paid") throw new AppError(409, "This visit is already paid. Give the discount before taking the money.");
      const base = priced(lab);
      const before = base.subtotal + base.homeCharge;
      const amount = Math.round(input.amount);
      if (!Number.isFinite(amount) || amount < 0 || amount > before) throw new AppError(400, `The discount can be ₹0 to ₹${before.toLocaleString("en-IN")}.`);
      const reason = input.reason.trim().replace(/\s+/g, " ").slice(0, 80);
      if (amount > 0 && reason.length < 2) throw new AppError(400, "Write why, like Senior citizen or Doctor's request.");
      const discount = amount > 0 ? { amount, reason, by: staff.name } : null;
      await updateLabVisit(appointmentId, { subtotal: base.subtotal, homeCharge: base.homeCharge, discount, total: before - amount });
      await writeAudit({ clinicId: clinic.id, actor: staff.id, action: "lab_discount", entity: "appointment", entityId: appointmentId });
      return { ok: true as const, total: before - amount };
    },

    /** Who referred the patient. Shown on the desk and counted in the month's referrals. */
    /** The booking page for reception: signed, so the patient at the counter needs no code. */
    async deskBookingLink(staff: StaffRecord) {
      const clinic = await labFor(staff);
      const token = signDeskToken({ clinicId: clinic.id, staffId: staff.id });
      if (!token) throw new AppError(503, "Desk booking is not set up on this server.");
      // After "#", so the key never reaches a server log or another site.
      return { url: `${clinicBookingPageUrl(clinic)}#desk=${token}` };
    },

    async setReferral(staff: StaffRecord, appointmentId: string, input: { name: string; phone?: string | null }) {
      const clinic = await labFor(staff);
      const lab = await findLabVisit(clinic.id, appointmentId);
      if (!lab) throw new AppError(404, "Lab visit not found");
      await updateLabVisit(appointmentId, { referredBy: cleanReferral(input) });
      return { ok: true as const };
    },

    /** A month of referrals, one row per doctor: patients sent and the business they brought. */
    async referrals(staff: StaffRecord, month: string) {
      const clinic = await labFor(staff);
      if (!/^\d{4}-(0[1-9]|1[0-2])$/.test(month)) throw new AppError(400, "Choose a month");
      const rows = await collection<{ visitDate: string; paymentStatus?: string; lab: LabVisit }>("appointments")
        .find({ clinicId: clinic.id, deletedAt: null, status: { $ne: "cancelled" }, visitDate: { $gte: `${month}-01`, $lte: `${month}-31` }, "lab.referredBy.name": { $exists: true, $ne: null } } as never, mongoOptions())
        .project<{ visitDate: string; paymentStatus?: string; lab: LabVisit }>({ visitDate: 1, paymentStatus: 1, lab: 1 })
        .toArray();
      const byDoctor = new Map<string, { name: string; phone: string | null; patients: number; business: number; paid: number; lastVisit: string }>();
      for (const row of rows) {
        const ref = row.lab.referredBy;
        if (!ref?.name) continue;
        // "Dr. Mehta", "dr mehta" and "Mehta" are one doctor.
        const key = ref.name.toLowerCase().replace(/^dr\.?\s*/, "").replace(/\s+/g, " ").trim();
        const entry = byDoctor.get(key) ?? { name: ref.name, phone: ref.phone, patients: 0, business: 0, paid: 0, lastVisit: row.visitDate };
        entry.patients += 1;
        entry.business += row.lab.total;
        if (row.paymentStatus === "paid") entry.paid += row.lab.total;
        if (!entry.phone && ref.phone) entry.phone = ref.phone;
        if (row.visitDate > entry.lastVisit) entry.lastVisit = row.visitDate;
        byDoctor.set(key, entry);
      }
      const doctors = [...byDoctor.values()].sort((a, b) => b.patients - a.patients || b.business - a.business);
      return { month, doctors, patients: rows.length, business: doctors.reduce((sum, row) => sum + row.business, 0) };
    },

    /** The lab's home collection charge. */
    async settings(staff: StaffRecord) {
      const clinic = await labFor(staff);
      return getLabSettings(clinic.id);
    },

    async saveSettings(staff: StaffRecord, input: LabSettings) {
      if (staff.role !== "owner") throw new AppError(403, "Only the owner sets the home collection charge.");
      const clinic = await labFor(staff);
      const homeCharge = Math.round(input.homeCharge);
      if (!Number.isFinite(homeCharge) || homeCharge < 0 || homeCharge > 2000) throw new AppError(400, "The home collection charge is ₹0 to ₹2,000.");
      const freeAbove = input.freeAbove === null ? null : Math.round(input.freeAbove);
      if (freeAbove !== null && (!Number.isFinite(freeAbove) || freeAbove < 1 || freeAbove > 100000)) throw new AppError(400, "Enter the booking amount above which home collection is free.");
      const next: LabSettings = {
        homeCharge,
        freeAbove: homeCharge > 0 ? freeAbove : null,
        blockReportUntilPaid: input.blockReportUntilPaid === true,
      };
      await saveLabSettings(clinic.id, next);
      return next;
    },

    /**
     * Moves a sample along: collected (the patient is told and the visit counts as done), then
     * processing. "Ready" only happens by uploading the report.
     */
    async setSampleStatus(staff: StaffRecord, appointmentId: string, status: Exclude<SampleStatus, "ready" | "booked">) {
      const clinic = await labForCollector(staff);
      const visit = await findAppointment(clinic.id, appointmentId);
      const lab = await findLabVisit(clinic.id, appointmentId);
      assertOwnVisit(staff, lab);
      if (staff.role === "collector" && status !== "collected") throw new AppError(403, "The lab marks samples as processing.");
      if (!visit || !lab) throw new AppError(404, "Lab visit not found");
      if (visit.status === "cancelled") throw new AppError(409, "This booking was cancelled.");
      if (lab.sampleStatus === "ready") throw new AppError(409, "The report is already sent.");
      if (status === "collected") {
        const now = new Date().toISOString();
        await updateLabVisit(appointmentId, { sampleStatus: "collected", collectedAt: now });
        if (visit.status !== "done") await updateStatus(appointmentId, "done", { arrivedAt: now, startedAt: now, completedAt: now }, visit.status);
        const reportBy = lab.tests.length ? reportTimeFor(await listLabTests(clinic.id), lab) : "soon";
        await notifications.queueTemplate({
          clinicId: clinic.id,
          appointmentId,
          template: "lab_sample_collected",
          to: visit.patientPhone,
          params: [visit.patientName.split(" ")[0] ?? visit.patientName, clinic.name, testNames(lab), reportBy],
        });
        await notifications.deliverQueued(clinic.id);
      } else {
        await updateLabVisit(appointmentId, { sampleStatus: "processing" });
      }
      return { ok: true as const, sampleStatus: status };
    },

    /** Saves the report PDF privately and sends the patient a link that only they can open. */
    /** The test order slip for one visit, in the lab's letterhead: to print for the patient and keep with the sample. */
    async orderSlip(staff: StaffRecord, appointmentId: string) {
      const clinic = await labForCollector(staff);
      const visit = await findAppointment(clinic.id, appointmentId);
      const lab = await findLabVisit(clinic.id, appointmentId);
      assertOwnVisit(staff, lab);
      if (!visit || !lab) throw new AppError(404, "Lab visit not found");
      const [catalog, logo] = await Promise.all([listLabTests(clinic.id), fetchLogo(clinic.logoUrl)]);
      const pdf = await renderLabTestOrderPdf({
        lab: clinic,
        logo,
        visit: lab,
        catalog,
        appointment: {
          tokenNo: visit.tokenNo,
          visitDate: visit.visitDate,
          timeSlot: visit.timeSlot ?? null,
          patientName: visit.patientName,
          patientAge: visit.patientAge ?? null,
          patientGender: visit.patientGender ?? null,
          phoneMasked: visit.patientPhone ? maskPhone(visit.patientPhone, clinic.country) : null,
          paymentStatus: visit.paymentStatus ?? "pending",
          paymentMode: visit.paymentMode ?? null,
        },
      });
      return { pdf, fileName: `test-order-${visit.visitDate}-${visit.tokenNo}.pdf` };
    },

    async uploadReport(staff: StaffRecord, appointmentId: string, input: { fileName: string; data: string }) {
      const clinic = await labFor(staff);
      const visit = await findAppointment(clinic.id, appointmentId);
      const lab = await findLabVisit(clinic.id, appointmentId);
      if (!visit || !lab) throw new AppError(404, "Lab visit not found");
      if (visit.status === "cancelled") throw new AppError(409, "This booking was cancelled.");
      const base64 = input.data.replace(/^data:application\/pdf;base64,/, "");
      const buffer = Buffer.from(base64, "base64");
      if (buffer.length === 0 || buffer.subarray(0, 5).toString() !== "%PDF-") throw new AppError(400, "Upload the report as a PDF file.");
      if (buffer.length > MAX_REPORT_BYTES) throw new AppError(413, "The report is larger than 8 MB. Please save a smaller PDF.");
      const reportId = await deliver(staff, clinic, visit, lab, { fileName: input.fileName, data: buffer });
      return { ok: true as const, reportId };
    },

    /** Who can be sent for a home collection: the lab's owner and its staff logins. */
    async team(staff: StaffRecord) {
      const clinic = await labFor(staff);
      return (await listClinicStaff(clinic.id))
        .filter((row) => row.role === "owner" || row.role === "receptionist" || row.role === "collector")
        .map((row) => ({ id: row.id, name: row.name, role: row.role }));
    },

    /** Sends a staff member for a home collection (or clears it). Pro and Enterprise. */
    async assign(staff: StaffRecord, appointmentId: string, staffId: string | null) {
      const clinic = await labFor(staff);
      if (!planLimitsFor(clinic).allowHomeCollection) throw new AppError(403, "Home collection is part of the Pro plan.");
      const lab = await findLabVisit(clinic.id, appointmentId);
      if (!lab) throw new AppError(404, "Lab visit not found");
      if (lab.collection !== "home") throw new AppError(400, "Only home collections are assigned to a collector.");
      if (lab.sampleStatus !== "booked") throw new AppError(409, "The sample is already collected.");
      if (!staffId) {
        await updateLabVisit(appointmentId, { assignedTo: null, onTheWayAt: null, reachedAt: null });
        return { ok: true as const, assignedTo: null };
      }
      const person = (await listClinicStaff(clinic.id)).find((row) => row.id === staffId && (row.role === "owner" || row.role === "receptionist" || row.role === "collector"));
      if (!person) throw new AppError(404, "Choose someone from your team.");
      const assignedTo = { staffId: person.id, name: person.name };
      await updateLabVisit(appointmentId, { assignedTo, onTheWayAt: null, reachedAt: null });
      return { ok: true as const, assignedTo };
    },

    /** The collector sets out: the patient is told who is coming and roughly when. */
    async onTheWay(staff: StaffRecord, appointmentId: string) {
      const clinic = await labForCollector(staff);
      const visit = await findAppointment(clinic.id, appointmentId);
      const lab = await findLabVisit(clinic.id, appointmentId);
      assertOwnVisit(staff, lab);
      if (!visit || !lab) throw new AppError(404, "Lab visit not found");
      if (lab.collection !== "home") throw new AppError(400, "Only home collections go out.");
      if (lab.sampleStatus !== "booked") throw new AppError(409, "The sample is already collected.");
      if (!lab.assignedTo) throw new AppError(400, "Choose who is going first.");
      if (lab.onTheWayAt) return { ok: true as const, alreadySent: true };
      await updateLabVisit(appointmentId, { onTheWayAt: new Date().toISOString() });
      await notifications.queueTemplate({
        clinicId: clinic.id,
        appointmentId,
        template: "lab_collector_on_way",
        to: visit.patientPhone,
        params: [visit.patientName.split(" ")[0] ?? visit.patientName, lab.assignedTo.name.split(" ")[0] ?? lab.assignedTo.name, clinic.name, visit.timeSlot?.split(" - ")[0] ?? "soon"],
      });
      await notifications.deliverQueued(clinic.id);
      return { ok: true as const, alreadySent: false };
    },

    /** The collector is at the patient's door. */
    async reached(staff: StaffRecord, appointmentId: string) {
      const clinic = await labForCollector(staff);
      const lab = await findLabVisit(clinic.id, appointmentId);
      assertOwnVisit(staff, lab);
      if (!lab) throw new AppError(404, "Lab visit not found");
      if (lab.collection !== "home") throw new AppError(400, "Only home collections go out.");
      if (lab.sampleStatus !== "booked") throw new AppError(409, "The sample is already collected.");
      if (!lab.assignedTo) throw new AppError(400, "Choose who is going first.");
      const now = new Date().toISOString();
      await updateLabVisit(appointmentId, { reachedAt: lab.reachedAt ?? now, onTheWayAt: lab.onTheWayAt ?? now });
      return { ok: true as const };
    },

    /**
     * Where the lab's people are, for the owner and reception: each collector at the lab, on the
     * way to a patient, at a patient's home, or out with samples and cash not yet handed in.
     */
    async field(staff: StaffRecord, date: string) {
      const clinic = await labFor(staff);
      if (!isValidIsoDate(date)) throw new AppError(400, "Choose a valid date");
      const team = (await listClinicStaff(clinic.id)).filter((row) => row.role === "collector" || row.role === "owner" || row.role === "receptionist");
      const rows = await collection<{ _id: string; patientId: string; patientName?: string; status: string; timeSlot?: string | null; paymentStatus?: string; paymentMode?: string | null; lab: LabVisit }>("appointments")
        .find({ clinicId: clinic.id, visitDate: date, deletedAt: null, status: { $ne: "cancelled" }, "lab.collection": "home", rescheduledToDate: { $in: [null, undefined] } } as never, mongoOptions())
        .toArray();
      const names = new Map(
        (await collection<{ _id: string; name: string }>("patients").find({ _id: { $in: rows.map((row) => row.patientId) } }, mongoOptions()).toArray()).map((row) => [row._id, row.name]),
      );
      const area = (lab: LabVisit) => (lab.address ? `${lab.address.line.split(",").slice(-2).join(",").trim() || lab.address.line}, ${lab.address.pincode}` : "");
      const people = team
        .map((person) => {
          const mine = rows.filter((row) => row.lab.assignedTo?.staffId === person.id);
          const booked = mine.filter((row) => row.lab.sampleStatus === "booked");
          const atDoor = booked.find((row) => row.lab.reachedAt);
          const going = booked.find((row) => row.lab.onTheWayAt && !row.lab.reachedAt);
          const carrying = mine.filter((row) => row.lab.sampleStatus !== "booked" && !row.lab.handedOverAt);
          const cash = mine.filter((row) => row.paymentStatus === "paid" && row.paymentMode === "cash" && row.lab.paidTo?.staffId === person.id && !row.lab.cashHandedOverAt);
          const current = atDoor ?? going;
          const state: "at_patient" | "on_the_way" | "returning" | "at_lab" = atDoor ? "at_patient" : going ? "on_the_way" : carrying.length ? "returning" : "at_lab";
          return {
            staffId: person.id,
            name: person.name,
            role: person.role,
            state,
            since: atDoor?.lab.reachedAt ?? going?.lab.onTheWayAt ?? carrying.map((row) => row.lab.collectedAt ?? "").sort().at(-1) ?? null,
            current: current ? { appointmentId: current._id, patientName: names.get(current.patientId) ?? "Patient", area: area(current.lab), timeSlot: current.timeSlot ?? null } : null,
            next: booked.filter((row) => row !== current).map((row) => ({ appointmentId: row._id, patientName: names.get(row.patientId) ?? "Patient", area: area(row.lab), timeSlot: row.timeSlot ?? null })),
            assigned: mine.length,
            collected: mine.length - booked.length,
            samplesWithThem: carrying.length,
            cashWithThem: cash.reduce((sum, row) => sum + row.lab.total, 0),
          };
        })
        // Reception and the owner show only on a day they are sent out; collectors always show.
        .filter((row) => row.role === "collector" || row.assigned > 0);
      const unassigned = rows.filter((row) => !row.lab.assignedTo && row.lab.sampleStatus === "booked").length;
      return { people, unassigned, homeVisits: rows.length };
    },

    /**
     * Samples and cash handed in at the lab. A collector hands in its own; the owner or reception
     * can take them in for anyone.
     */
    async handover(staff: StaffRecord, date: string, staffId?: string | null) {
      const clinic = await labForCollector(staff);
      if (!isValidIsoDate(date)) throw new AppError(400, "Choose a valid date");
      const target = staff.role === "collector" ? staff.id : staffId || staff.id;
      const rows = await collection<{ _id: string; paymentStatus?: string; paymentMode?: string | null; lab: LabVisit }>("appointments")
        .find({ clinicId: clinic.id, visitDate: date, deletedAt: null, "lab.collection": "home", "lab.assignedTo.staffId": target } as never, mongoOptions())
        .toArray();
      const now = new Date().toISOString();
      let samples = 0;
      let cash = 0;
      for (const row of rows) {
        const patch: Partial<LabVisit> = {};
        if (row.lab.sampleStatus !== "booked" && !row.lab.handedOverAt) {
          patch.handedOverAt = now;
          samples += 1;
        }
        if (row.paymentStatus === "paid" && row.paymentMode === "cash" && row.lab.paidTo?.staffId === target && !row.lab.cashHandedOverAt) {
          patch.cashHandedOverAt = now;
          cash += row.lab.total;
        }
        if (Object.keys(patch).length) await updateLabVisit(row._id, patch);
      }
      if (samples || cash) await writeAudit({ clinicId: clinic.id, actor: staff.id, action: "lab_handover", entity: "staff", entityId: target });
      return { ok: true as const, samples, cash };
    },

    /**
     * The report PDF behind a patient's link.
     * Null = forged/expired. `unpaid` when the lab requires payment before download.
     */
    async reportByToken(token: string): Promise<
      | { status: "ok"; report: NonNullable<Awaited<ReturnType<typeof findLabReport>>> }
      | {
          status: "unpaid";
          clinicName: string;
          patientName: string;
          amountDue: number;
          payUrl: string | null;
        }
      | null
    > {
      const reportId = readLabReportToken(token, secret);
      if (!reportId) return null;
      const first = await findLabReport(reportId);
      if (!first) return null;
      // A corrected report replaces the first one, also behind the link sent earlier.
      const latest = (await findLabVisit(first.clinicId, first.appointmentId))?.reportId;
      const report = (latest && latest !== reportId ? await findLabReport(latest) : null) ?? first;
      const clinic = await findClinicById(report.clinicId);
      const settings = await getLabSettings(report.clinicId);
      if (!settings.blockReportUntilPaid) return { status: "ok", report };
      const visit = await findAppointment(report.clinicId, report.appointmentId);
      if (!visit) return null;
      if (visit.paymentStatus === "paid" || visit.paymentStatus === "free") return { status: "ok", report };
      const lab = await findLabVisit(report.clinicId, report.appointmentId);
      const bill = lab?.total ?? visit.consultationFee ?? 0;
      const advance = visit.advancePaidInr ?? 0;
      const amountDue = Math.max(0, Math.round((bill - advance) * 100) / 100);
      if (amountDue <= 0) return { status: "ok", report };
      let payUrl: string | null = null;
      if (clinic) {
        try {
          const { createVisitPaymentLink } = await import("../clinic/clinic-razorpay.service.ts");
          payUrl = await createVisitPaymentLink({
            clinic,
            appointmentId: visit.id,
            amountInr: amountDue,
            patientName: visit.patientName,
            patientPhone: visit.patientPhone,
            description: `Lab report · ${clinic.name} · Token ${visit.tokenNo}`,
            // After Razorpay, open the same report link so the PDF unlocks without hunting WhatsApp again.
            returnPath: `/public/lab-report?t=${encodeURIComponent(token)}`,
          });
        } catch {
          payUrl = null;
        }
      }
      return {
        status: "unpaid",
        clinicName: clinic?.name ?? "Lab",
        patientName: visit.patientName,
        amountDue,
        payUrl,
      };
    },

    /** Builds the lab part of a booking from the tests the patient picked. Throws a plain message when it cannot. */
    async buildVisit(clinic: ClinicRecord, input: { testIds: string[]; collection: "lab" | "home"; address?: { line: string; pincode: string; landmark?: string | null; location?: { lat: number; lng: number } | null } | null; referredBy?: string | null }): Promise<LabVisit> {
      const ids = [...new Set(input.testIds)];
      if (ids.length === 0) throw new AppError(400, "Choose at least one test.");
      if (ids.length > 30) throw new AppError(400, "Choose up to 30 tests in one booking.");
      const everything = await listLabTests(clinic.id);
      const catalogue = everything.filter((row) => row.active);
      const tests = ids.map((id) => catalogue.find((row) => row.id === id));
      if (tests.some((row) => !row)) throw new AppError(409, "One of the tests is no longer offered. Please choose again.");
      const chosen = tests as LabTest[];
      // A test that is already inside a chosen package would be paid for twice.
      for (const pack of chosen.filter((row) => row.includes.length)) {
        const twice = chosen.find((row) => pack.includes.includes(row.id));
        if (twice) throw new AppError(400, `${twice.name} is already in ${pack.name}. Remove one of them.`);
      }
      let address: LabVisit["address"] = null;
      if (input.collection === "home" && !planLimitsFor(clinic).allowHomeCollection) {
        throw new AppError(400, "This lab does not offer home collection yet. Please choose a lab visit.");
      }
      if (input.collection === "home") {
        const notHome = chosen.filter((row) => !row.homeCollection);
        if (notHome.length) throw new AppError(400, `${notHome.map((row) => row.name).join(", ")} must be done at the lab. Choose lab visit, or remove ${notHome.length === 1 ? "it" : "them"}.`);
        const line = input.address?.line?.trim() ?? "";
        const pincode = input.address?.pincode?.replace(/\s/g, "") ?? "";
        if (line.length < 8) throw new AppError(400, "Enter the full home address for sample collection: house, street and area.");
        if (!/^[1-9]\d{5}$/.test(pincode)) throw new AppError(400, "Enter the 6-digit PIN code of the home address.");
        address = { line: line.slice(0, 200), pincode, landmark: input.address?.landmark?.trim().slice(0, 80) || null, location: input.address?.location ?? null };
      }
      const subtotal = chosen.reduce((sum, row) => sum + row.price, 0);
      const homeCharge = input.collection === "home" ? homeChargeFor(await getLabSettings(clinic.id), subtotal) : 0;
      // A package may hold a test the lab no longer lists on its own.
      const names = new Map(everything.map((row) => [row.id, row.name]));
      return {
        tests: chosen.map((row) => ({
          id: row.id,
          name: row.name,
          price: row.price,
          ...(row.includes.length ? { includes: row.includes.map((id) => names.get(id) ?? "Test") } : {}),
        })),
        total: subtotal + homeCharge,
        subtotal,
        homeCharge,
        discount: null,
        referredBy: input.referredBy?.trim() ? cleanReferral({ name: input.referredBy }) : null,
        paidTo: null,
        collection: input.collection,
        address,
        fastingHours: Math.max(0, ...chosen.map((row) => row.fastingHours)),
        sampleStatus: "booked",
        collectedAt: null,
        reportReadyAt: null,
        reportId: null,
        assignedTo: null,
        onTheWayAt: null,
      };
    },

    /** The WhatsApp confirmation of a lab booking, with what to do before coming. */
    async sendBooked(clinic: ClinicRecord, appointment: { id: string; patientName: string; patientPhone: string; visitDate: string; timeSlot?: string | null; tokenNo: number }, lab: LabVisit) {
      const day = formatClinicDate(appointment.visitDate, clinic.dateFormat, { monthStyle: "short" });
      const when = appointment.timeSlot ? `${day} · ${appointment.timeSlot.split(" - ")[0]}` : `${day} · in queue order`;
      const where = lab.collection === "home" && lab.address ? `Home collection · ${lab.address.line}, ${lab.address.pincode}` : `At the lab · ${clinic.address ?? clinic.name}`;
      await notifications.queueTemplate({
        clinicId: clinic.id,
        appointmentId: appointment.id,
        template: "lab_booked",
        to: appointment.patientPhone,
        params: [appointment.patientName, clinic.name, testNames(lab), when, where, `₹${lab.total.toLocaleString("en-IN")}`, String(appointment.tokenNo), preparationLine(lab.fastingHours)],
      });
      await notifications.deliverQueued(clinic.id);
    },

    labVisitsFor,
    today: (clinic: ClinicRecord) => getClinicToday(clinic.timezone || "Asia/Kolkata"),
  };
}

function cleanReferral(input: { name: string; phone?: string | null }) {
  const name = input.name.trim().replace(/\s+/g, " ").slice(0, 80);
  if (!name) return null;
  if (name.length < 2) throw new AppError(400, "Write the doctor's name.");
  const digits = (input.phone ?? "").replace(/\D/g, "").slice(-10);
  if (digits && !/^[6-9]\d{9}$/.test(digits)) throw new AppError(400, "Enter the doctor's 10-digit mobile number, or leave it empty.");
  return { name, phone: digits ? `+91${digits}` : null };
}


/** The slowest report among the tests booked, as the lab wrote it. */
function reportTimeFor(catalogue: LabTest[], lab: LabVisit) {
  const times = lab.tests.map((row) => catalogue.find((test) => test.id === row.id)?.reportTime).filter((value): value is string => Boolean(value));
  return times.length ? times.sort((a, b) => b.length - a.length)[0]!.toLowerCase() : "soon";
}

export type LabService = ReturnType<typeof createLabService>;
