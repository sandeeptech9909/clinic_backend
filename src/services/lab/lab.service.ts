import { randomUUID } from "node:crypto";
import { PLAN_LIMITS, type StaffRecord } from "../../domain.ts";
import { listClinicStaff } from "../../repositories/staff.repository.ts";
import { clinicOf } from "../../lib/access.ts";
import { formatClinicDate, getClinicToday, isValidIsoDate } from "../../lib/dates.ts";
import { AppError } from "../../lib/errors.ts";
import { signLabReportToken, readLabReportToken } from "../../lib/lab-report-link.ts";
import { maskPhone } from "../../lib/phone.ts";
import { findAppointment, updateStatus } from "../../repositories/appointment.repository.ts";
import { findClinicById, type ClinicRecord } from "../../repositories/clinic.repository.ts";
import { insertDoctor, listDoctors, replaceSchedules, setDoctorDuty } from "../../repositories/doctor.repository.ts";
import {
  findLabReport,
  findLabVisit,
  insertLabReport,
  insertLabTest,
  labVisitsFor,
  listLabTests,
  updateLabTest,
  updateLabVisit,
  type LabTest,
  type LabVisit,
  type SampleStatus,
  type SampleType,
} from "../../repositories/lab.repository.ts";
import { collection, mongoOptions } from "../../db/database.ts";
import type { NotificationService } from "../whatsapp/notification.service.ts";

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

/** Labs only: reception and the owner run the lab desk. */
async function labFor(staff: StaffRecord) {
  if (staff.role !== "owner" && staff.role !== "receptionist") throw new AppError(403, "The lab desk is for the lab's owner and reception.");
  const clinic = await findClinicById(clinicOf(staff));
  if (!clinic) throw new AppError(404, "Lab not found");
  if (clinic.kind !== "lab") throw new AppError(403, "This is for labs on ClinicTurn.");
  return clinic;
}

/** "Fast for 10 hours: water is fine." or a plain "nothing special" line. */
export function preparationLine(fastingHours: number) {
  return fastingHours > 0 ? `Fast for ${fastingHours} hours before the sample. Water is fine.` : "No special preparation is needed.";
}

export function createLabService(notifications: NotificationService, secret: string, apiBaseUrl: string) {
  const reportLink = (reportId: string) => `${apiBaseUrl.replace(/\/$/, "")}/public/lab-report?t=${signLabReportToken(reportId, secret)}`;

  return {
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
      const clean = cleanTest(input);
      const all = await listLabTests(clinic.id);
      if (all.some((row) => row.name.toLowerCase() === clean.name.toLowerCase())) throw new AppError(409, `${clean.name} is already in your tests.`);
      return insertLabTest({ id: randomUUID(), clinicId: clinic.id, ...clean, active: true, createdAt: new Date().toISOString() });
    },

    async updateTest(staff: StaffRecord, testId: string, input: LabTestInput) {
      const clinic = await labFor(staff);
      const updated = await updateLabTest(clinic.id, testId, { ...cleanTest(input), active: input.active !== false });
      if (!updated) throw new AppError(404, "Test not found");
      return updated;
    },

    /** The day's lab visits with their tests, collection place and sample status. */
    async visits(staff: StaffRecord, date: string) {
      const clinic = await labFor(staff);
      if (!isValidIsoDate(date)) throw new AppError(400, "Choose a valid date");
      const rows = await collection<{ _id: string; doctorId: string; patientId: string; tokenNo: number; status: string; timeSlot?: string | null; paymentStatus?: string; paymentMode?: string | null; consultationFee?: number | null; lab?: LabVisit | null }>("appointments")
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
          lab: row.lab!,
        };
      });
    },

    /**
     * Moves a sample along: collected (the patient is told and the visit counts as done), then
     * processing. "Ready" only happens by uploading the report.
     */
    async setSampleStatus(staff: StaffRecord, appointmentId: string, status: Exclude<SampleStatus, "ready" | "booked">) {
      const clinic = await labFor(staff);
      const visit = await findAppointment(clinic.id, appointmentId);
      const lab = await findLabVisit(clinic.id, appointmentId);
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
      const reportId = randomUUID();
      const fileName = (input.fileName.trim() || "report.pdf").replace(/[^\w .()-]/g, "_").slice(0, 80);
      await insertLabReport({ id: reportId, clinicId: clinic.id, appointmentId, fileName, data: buffer, uploadedBy: staff.id });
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
      await notifications.deliverQueued(clinic.id);
      return { ok: true as const, reportId };
    },

    /** Who can be sent for a home collection: the lab's owner and its staff logins. */
    async team(staff: StaffRecord) {
      const clinic = await labFor(staff);
      return (await listClinicStaff(clinic.id))
        .filter((row) => row.role === "owner" || row.role === "receptionist")
        .map((row) => ({ id: row.id, name: row.name, role: row.role }));
    },

    /** Sends a staff member for a home collection (or clears it). Pro and Enterprise. */
    async assign(staff: StaffRecord, appointmentId: string, staffId: string | null) {
      const clinic = await labFor(staff);
      if (!PLAN_LIMITS[clinic.plan || "starter"].allowHomeCollection) throw new AppError(403, "Home collection is part of the Pro plan.");
      const lab = await findLabVisit(clinic.id, appointmentId);
      if (!lab) throw new AppError(404, "Lab visit not found");
      if (lab.collection !== "home") throw new AppError(400, "Only home collections are assigned to a collector.");
      if (lab.sampleStatus !== "booked") throw new AppError(409, "The sample is already collected.");
      if (!staffId) {
        await updateLabVisit(appointmentId, { assignedTo: null, onTheWayAt: null });
        return { ok: true as const, assignedTo: null };
      }
      const person = (await listClinicStaff(clinic.id)).find((row) => row.id === staffId && (row.role === "owner" || row.role === "receptionist"));
      if (!person) throw new AppError(404, "Choose someone from your team.");
      const assignedTo = { staffId: person.id, name: person.name };
      await updateLabVisit(appointmentId, { assignedTo, onTheWayAt: null });
      return { ok: true as const, assignedTo };
    },

    /** The collector sets out: the patient is told who is coming and roughly when. */
    async onTheWay(staff: StaffRecord, appointmentId: string) {
      const clinic = await labFor(staff);
      const visit = await findAppointment(clinic.id, appointmentId);
      const lab = await findLabVisit(clinic.id, appointmentId);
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

    /** The report PDF behind a patient's link, or null for a forged or expired one. */
    async reportByToken(token: string) {
      const reportId = readLabReportToken(token, secret);
      if (!reportId) return null;
      return findLabReport(reportId);
    },

    /** Builds the lab part of a booking from the tests the patient picked. Throws a plain message when it cannot. */
    async buildVisit(clinic: ClinicRecord, input: { testIds: string[]; collection: "lab" | "home"; address?: { line: string; pincode: string; landmark?: string | null } | null }): Promise<LabVisit> {
      const ids = [...new Set(input.testIds)];
      if (ids.length === 0) throw new AppError(400, "Choose at least one test.");
      if (ids.length > 30) throw new AppError(400, "Choose up to 30 tests in one booking.");
      const catalogue = await listLabTests(clinic.id, { activeOnly: true });
      const tests = ids.map((id) => catalogue.find((row) => row.id === id));
      if (tests.some((row) => !row)) throw new AppError(409, "One of the tests is no longer offered. Please choose again.");
      const chosen = tests as LabTest[];
      let address: LabVisit["address"] = null;
      if (input.collection === "home" && !PLAN_LIMITS[clinic.plan || "starter"].allowHomeCollection) {
        throw new AppError(400, "This lab does not offer home collection yet. Please choose a lab visit.");
      }
      if (input.collection === "home") {
        const notHome = chosen.filter((row) => !row.homeCollection);
        if (notHome.length) throw new AppError(400, `${notHome.map((row) => row.name).join(", ")} must be done at the lab. Choose lab visit, or remove ${notHome.length === 1 ? "it" : "them"}.`);
        const line = input.address?.line?.trim() ?? "";
        const pincode = input.address?.pincode?.replace(/\s/g, "") ?? "";
        if (line.length < 8) throw new AppError(400, "Enter the full home address for sample collection: house, street and area.");
        if (!/^[1-9]\d{5}$/.test(pincode)) throw new AppError(400, "Enter the 6-digit PIN code of the home address.");
        address = { line: line.slice(0, 200), pincode, landmark: input.address?.landmark?.trim().slice(0, 80) || null };
      }
      return {
        tests: chosen.map((row) => ({ id: row.id, name: row.name, price: row.price })),
        total: chosen.reduce((sum, row) => sum + row.price, 0),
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

function testNames(lab: LabVisit) {
  const names = lab.tests.map((row) => row.name);
  const text = names.join(", ");
  return text.length > 120 ? `${names.slice(0, 3).join(", ")} and ${names.length - 3} more` : text;
}

/** The slowest report among the tests booked, as the lab wrote it. */
function reportTimeFor(catalogue: LabTest[], lab: LabVisit) {
  const times = lab.tests.map((row) => catalogue.find((test) => test.id === row.id)?.reportTime).filter((value): value is string => Boolean(value));
  return times.length ? times.sort((a, b) => b.length - a.length)[0]!.toLowerCase() : "soon";
}

export type LabService = ReturnType<typeof createLabService>;
