import { randomUUID } from "node:crypto";
import type { StaffRecord } from "../../domain.ts";
import { clinicOf } from "../../lib/access.ts";
import {
  PREGNANCY_SCANS,
  SCAN_CODES,
  VACCINE_CODES,
  parseReading,
  pregnancyFrom,
  readingIsHigh,
  readingText,
  vaccinePlan,
  type ParsedReading,
  type ReadingKind,
} from "../../lib/care-schedules.ts";
import { addDays, getClinicToday, isValidIsoDate } from "../../lib/dates.ts";
import { AppError } from "../../lib/errors.ts";
import { effectiveCareTools, type CareTool } from "../../lib/care-tools.ts";
import {
  addHomeReading,
  claimTeleconsult,
  findPatientCare,
  findPlan,
  listActivePlans,
  listPatientPlans,
  listRecentHighReadings,
  removeHomeReading,
  savePatientCare,
  savePlan,
  type GrowthEntry,
  type HomeReading,
  type PatientCare,
  type TreatmentPlan,
} from "../../repositories/care.repository.ts";
import { findClinicById } from "../../repositories/clinic.repository.ts";
import { findPatient, findPatientsByPhone } from "../../repositories/patient.repository.ts";
import { findAppointment } from "../../repositories/appointment.repository.ts";
import { findDoctor } from "../../repositories/doctor.repository.ts";
import { renderPrescriptionPdf } from "./rx-pdf.service.ts";
import { pushClinicInbox } from "./inbox-notify.service.ts";

const MAX_GROWTH = 120;

/** Owner, reception and doctors keep the charts; reception often records the vaccine given. */
function assertDesk(staff: StaffRecord) {
  if (staff.role !== "owner" && staff.role !== "receptionist" && staff.role !== "doctor") {
    throw new AppError(403, "Sign in to the clinic desk to do that");
  }
  return clinicOf(staff);
}

function assertDate(value: string, what: string) {
  if (!isValidIsoDate(value)) throw new AppError(400, `${what} is not a valid date`);
}

const num = (value: number | null | undefined, min: number, max: number) =>
  value == null || !Number.isFinite(value) ? null : Math.min(max, Math.max(min, Math.round(value * 10) / 10));

/** A tool the clinic switched off (or that its specialty does not use) takes no new records. */
async function assertTool(clinicId: string, tool: CareTool, label: string) {
  const clinic = await findClinicById(clinicId);
  if (clinic && !effectiveCareTools(clinic).includes(tool)) {
    throw new AppError(403, `${label} is switched off for this clinic. The owner can turn it on in Settings → Care tools.`);
  }
}

async function clinicToday(clinicId: string) {
  const clinic = await findClinicById(clinicId);
  return getClinicToday(clinic?.timezone || "Asia/Kolkata");
}

async function loadPatient(clinicId: string, patientId: string) {
  const patient = await findPatient(clinicId, patientId);
  if (!patient) throw new AppError(404, "Patient not found");
  return patient;
}

function careView(care: PatientCare, today: string) {
  const readings = [...care.readings].sort((a, b) => a.at.localeCompare(b.at));
  return {
    remindersOn: care.remindersOn,
    abha: care.abha,
    insurance: care.insurance ? { ...care.insurance, expired: Boolean(care.insurance.validTill && care.insurance.validTill < today) } : null,
    claims: [...care.claims].sort((a, b) => b.date.localeCompare(a.date)),
    child: care.child
      ? {
          dob: care.child.dob,
          vaccines: vaccinePlan(care.child.dob, care.child.given, today),
          growth: [...care.child.growth].sort((a, b) => a.date.localeCompare(b.date)),
        }
      : null,
    pregnancy:
      care.pregnancy && !care.pregnancy.closedOn
        ? { lmp: care.pregnancy.lmp, note: care.pregnancy.note, ...pregnancyFrom(care.pregnancy.lmp, today, care.pregnancy.scansDone) }
        : null,
    readings,
  };
}

function planView(plan: TreatmentPlan) {
  const paid = plan.advance + plan.sittings.reduce((sum, row) => sum + row.paid, 0);
  return {
    id: plan.id,
    patientId: plan.patientId,
    patientName: plan.patientName,
    title: plan.title,
    totalSittings: plan.totalSittings,
    done: plan.sittings.length,
    fee: plan.fee,
    advance: plan.advance,
    paid,
    balance: Math.max(0, plan.fee - paid),
    nextDate: plan.nextDate,
    status: plan.status,
    note: plan.note,
    sittings: [...plan.sittings].sort((a, b) => a.date.localeCompare(b.date)),
    createdAt: plan.createdAt,
  };
}

/**
 * Specialty care on the patient's file: a child's vaccines and growth (paediatrics), a pregnancy
 * with its scan windows (gynaecology), home BP and sugar readings (diabetes/BP), and treatment
 * plans paid over sittings (dental, physio).
 */
export function createCareService() {
  async function care(staff: StaffRecord, patientId: string) {
    const clinicId = assertDesk(staff);
    await loadPatient(clinicId, patientId);
    const [record, plans, today] = await Promise.all([findPatientCare(clinicId, patientId), listPatientPlans(clinicId, patientId), clinicToday(clinicId)]);
    return { today, ...careView(record, today), plans: plans.map(planView) };
  }

  async function update(staff: StaffRecord, patientId: string, change: (record: PatientCare, today: string) => void) {
    const clinicId = assertDesk(staff);
    await loadPatient(clinicId, patientId);
    const [record, today] = await Promise.all([findPatientCare(clinicId, patientId), clinicToday(clinicId)]);
    change(record, today);
    if (staff.role === "doctor" && staff.doctorId) record.doctorId = staff.doctorId;
    const { readings: _readings, updatedAt: _updatedAt, ...rest } = record;
    await savePatientCare(rest);
    return care(staff, patientId);
  }

  return {
    care,

    async setChild(staff: StaffRecord, patientId: string, dob: string | null) {
      if (dob) {
        assertDate(dob, "Date of birth");
        await assertTool(assertDesk(staff), "child", "Vaccines and growth");
      }
      return update(staff, patientId, (record, today) => {
        if (!dob) {
          record.child = null;
          return;
        }
        if (dob > today) throw new AppError(400, "Date of birth cannot be in the future");
        record.child = { dob, given: record.child?.given ?? {}, growth: record.child?.growth ?? [] };
      });
    },

    async setVaccine(staff: StaffRecord, patientId: string, code: string, input: { givenOn: string | null; note?: string | null }) {
      if (!VACCINE_CODES.has(code)) throw new AppError(400, "Unknown vaccine");
      if (input.givenOn) assertDate(input.givenOn, "Date given");
      return update(staff, patientId, (record, today) => {
        if (!record.child) throw new AppError(400, "Add the child's date of birth first");
        if (input.givenOn && input.givenOn > today) throw new AppError(400, "Date given cannot be in the future");
        if (input.givenOn) record.child.given[code] = { givenOn: input.givenOn, note: input.note?.trim().slice(0, 120) || null };
        else delete record.child.given[code];
      });
    },

    async addGrowth(staff: StaffRecord, patientId: string, input: GrowthEntry) {
      assertDate(input.date, "Date");
      const entry: GrowthEntry = {
        date: input.date,
        weightKg: num(input.weightKg, 0.3, 200),
        heightCm: num(input.heightCm, 20, 220),
        headCm: num(input.headCm, 20, 70),
      };
      if (entry.weightKg == null && entry.heightCm == null && entry.headCm == null) throw new AppError(400, "Enter weight, height or head size");
      return update(staff, patientId, (record) => {
        if (!record.child) throw new AppError(400, "Add the child's date of birth first");
        record.child.growth = [...record.child.growth.filter((row) => row.date !== entry.date), entry].sort((a, b) => a.date.localeCompare(b.date)).slice(-MAX_GROWTH);
      });
    },

    async removeGrowth(staff: StaffRecord, patientId: string, date: string) {
      return update(staff, patientId, (record) => {
        if (record.child) record.child.growth = record.child.growth.filter((row) => row.date !== date);
      });
    },

    async setPregnancy(staff: StaffRecord, patientId: string, input: { lmp: string | null; note?: string | null; closed?: boolean }) {
      if (input.lmp) {
        assertDate(input.lmp, "Last period date");
        await assertTool(assertDesk(staff), "pregnancy", "Pregnancy tracker");
      }
      return update(staff, patientId, (record, today) => {
        if (input.closed) {
          if (record.pregnancy) record.pregnancy.closedOn = today;
          return;
        }
        if (!input.lmp) {
          record.pregnancy = null;
          return;
        }
        if (input.lmp > today || input.lmp < addDays(today, -300)) throw new AppError(400, "Last period date must be within the last 300 days");
        const same = record.pregnancy && !record.pregnancy.closedOn;
        record.pregnancy = {
          lmp: input.lmp,
          scansDone: same ? record.pregnancy!.scansDone : {},
          note: input.note?.trim().slice(0, 300) || null,
          closedOn: null,
        };
      });
    },

    async setScan(staff: StaffRecord, patientId: string, code: string, doneOn: string | null) {
      if (!SCAN_CODES.has(code)) throw new AppError(400, "Unknown scan");
      if (doneOn) assertDate(doneOn, "Scan date");
      return update(staff, patientId, (record) => {
        if (!record.pregnancy || record.pregnancy.closedOn) throw new AppError(400, "Start the pregnancy record first");
        if (doneOn) record.pregnancy.scansDone[code] = doneOn;
        else delete record.pregnancy.scansDone[code];
      });
    },

    /** ABHA number (14 digits, shown as 12-3456-7890-1234) and/or ABHA address (name@abdm). */
    async setAbha(staff: StaffRecord, patientId: string, input: { number: string | null; address: string | null }) {
      const digits = (input.number ?? "").replace(/\D/g, "");
      if (digits && digits.length !== 14) throw new AppError(400, "ABHA number has 14 digits");
      const address = (input.address ?? "").trim().toLowerCase();
      if (address && !/^[a-z0-9][a-z0-9._]{2,31}@(abdm|sbx)$/.test(address)) throw new AppError(400, "ABHA address looks like name@abdm");
      return update(staff, patientId, (record) => {
        record.abha =
          digits || address
            ? { number: digits ? `${digits.slice(0, 2)}-${digits.slice(2, 6)}-${digits.slice(6, 10)}-${digits.slice(10)}` : null, address: address || null }
            : null;
      });
    },

    async setInsurance(
      staff: StaffRecord,
      patientId: string,
      input: { insurer: string; policyNo: string; tpa?: string | null; validTill?: string | null; sumInsured?: number | null; cashless?: boolean; note?: string | null } | null,
    ) {
      if (input) {
        await assertTool(assertDesk(staff), "insurance", "Insurance");
        if (input.validTill) assertDate(input.validTill, "Valid till");
      }
      return update(staff, patientId, (record) => {
        if (!input) {
          record.insurance = null;
          return;
        }
        const insurer = input.insurer.trim().slice(0, 80);
        const policyNo = input.policyNo.trim().slice(0, 40);
        if (!insurer || !policyNo) throw new AppError(400, "Enter the insurer and the policy number");
        record.insurance = {
          insurer,
          policyNo,
          tpa: input.tpa?.trim().slice(0, 80) || null,
          validTill: input.validTill || null,
          sumInsured: input.sumInsured != null && input.sumInsured > 0 ? Math.round(input.sumInsured) : null,
          cashless: Boolean(input.cashless),
          note: input.note?.trim().slice(0, 300) || null,
        };
      });
    },

    async addClaim(staff: StaffRecord, patientId: string, input: { date: string; amount: number; claimNo?: string | null; note?: string | null }) {
      await assertTool(assertDesk(staff), "insurance", "Insurance");
      assertDate(input.date, "Claim date");
      return update(staff, patientId, (record) => {
        if (!record.insurance) throw new AppError(400, "Add the patient's insurance first");
        const amount = Math.round(input.amount);
        if (!(amount > 0)) throw new AppError(400, "Enter the claim amount");
        record.claims = [
          {
            id: randomUUID(),
            date: input.date,
            amount,
            approved: null,
            claimNo: input.claimNo?.trim().slice(0, 40) || null,
            status: "submitted" as const,
            note: input.note?.trim().slice(0, 300) || null,
            updatedAt: new Date().toISOString(),
          },
          ...record.claims,
        ].slice(0, 100);
      });
    },

    async updateClaim(
      staff: StaffRecord,
      patientId: string,
      claimId: string,
      input: { status: "draft" | "submitted" | "query" | "approved" | "rejected" | "paid"; approved?: number | null; claimNo?: string | null; note?: string | null },
    ) {
      return update(staff, patientId, (record) => {
        const claim = record.claims.find((row) => row.id === claimId);
        if (!claim) throw new AppError(404, "Claim not found");
        claim.status = input.status;
        if (input.approved !== undefined) claim.approved = input.approved == null ? null : Math.max(0, Math.round(input.approved));
        if (input.claimNo !== undefined) claim.claimNo = input.claimNo?.trim().slice(0, 40) || null;
        if (input.note !== undefined) claim.note = input.note?.trim().slice(0, 300) || null;
        claim.updatedAt = new Date().toISOString();
      });
    },

    /**
     * The video room for a visit (Jitsi Meet, free, no account): the same link for doctor and
     * patient, made on the first tap. A doctor can only open rooms for their own patients.
     */
    async videoLink(staff: StaffRecord, appointmentId: string) {
      const clinicId = assertDesk(staff);
      await assertTool(clinicId, "teleconsult", "Video consult");
      const appointment = await findAppointment(clinicId, appointmentId);
      if (!appointment) throw new AppError(404, "Visit not found");
      if (staff.role === "doctor" && staff.doctorId && staff.doctorId !== appointment.doctorId) {
        throw new AppError(403, "You can only start video calls with your own patients");
      }
      const room = randomUUID().replace(/-/g, "").slice(0, 16);
      const saved = await claimTeleconsult({
        _id: appointment.id,
        clinicId,
        url: `https://meet.jit.si/ClinicTurn-${room}`,
        createdAt: new Date().toISOString(),
        createdBy: staff.name,
      });
      return { url: saved.url, appointmentId: appointment.id, patientId: appointment.patientId };
    },

    /** The visit's prescription as a PDF, with the clinic logo, doctor details and ABHA. */
    async prescriptionPdf(staff: StaffRecord, appointmentId: string) {
      const clinicId = assertDesk(staff);
      const appointment = await findAppointment(clinicId, appointmentId);
      if (!appointment) throw new AppError(404, "Visit not found");
      if (!appointment.digitalRx) throw new AppError(404, "No prescription written for this visit yet");
      if (staff.role === "doctor" && staff.doctorId && staff.doctorId !== appointment.doctorId) throw new AppError(403, "This is another doctor's patient");
      const [clinic, doctor, care] = await Promise.all([findClinicById(clinicId), findDoctor(clinicId, appointment.doctorId), findPatientCare(clinicId, appointment.patientId)]);
      if (!clinic) throw new AppError(404, "Clinic not found");
      const bytes = await renderPrescriptionPdf({
        clinic,
        appointment,
        rx: appointment.digitalRx,
        abha: care.abha,
        doctor: doctor ? { name: doctor.name, qualification: doctor.qualification, registrationNumber: doctor.registrationNumber, specialty: doctor.specialty } : null,
      });
      return { bytes, token: appointment.tokenNo };
    },

    async setReminders(staff: StaffRecord, patientId: string, on: boolean) {
      return update(staff, patientId, (record) => {
        record.remindersOn = on;
      });
    },

    async addReading(staff: StaffRecord, patientId: string, input: { kind: ReadingKind; value: number; value2?: number | null; label?: string | null; at?: string | null }) {
      const clinicId = assertDesk(staff);
      await loadPatient(clinicId, patientId);
      await assertTool(clinicId, "readings", "Home readings");
      const parsed = validReading(input);
      await addHomeReading(clinicId, patientId, toReading(parsed, "desk", input.at));
      return care(staff, patientId);
    },

    async removeReading(staff: StaffRecord, patientId: string, readingId: string) {
      const clinicId = assertDesk(staff);
      await removeHomeReading(clinicId, patientId, readingId);
      return care(staff, patientId);
    },

    // --- Treatment plans ---------------------------------------------------------------------

    async createPlan(
      staff: StaffRecord,
      patientId: string,
      input: { title: string; totalSittings: number; fee: number; advance?: number; nextDate?: string | null; note?: string | null },
    ) {
      const clinicId = assertDesk(staff);
      await assertTool(clinicId, "plans", "Treatment plans");
      const patient = await loadPatient(clinicId, patientId);
      const title = input.title.trim().slice(0, 80);
      if (!title) throw new AppError(400, "Name the treatment, for example Root canal");
      if (input.nextDate) assertDate(input.nextDate, "Next sitting");
      const now = new Date().toISOString();
      const plan: TreatmentPlan = {
        id: randomUUID(),
        clinicId,
        patientId,
        patientName: patient.name,
        doctorId: staff.role === "doctor" ? staff.doctorId : null,
        title,
        totalSittings: Math.max(1, Math.min(100, Math.round(input.totalSittings))),
        fee: Math.max(0, Math.round(input.fee)),
        advance: Math.max(0, Math.round(input.advance ?? 0)),
        sittings: [],
        nextDate: input.nextDate || null,
        status: "active",
        note: input.note?.trim().slice(0, 300) || null,
        reminded: [],
        createdAt: now,
        updatedAt: now,
      };
      if (plan.advance > plan.fee) throw new AppError(400, "Advance cannot be more than the total fee");
      await savePlan(plan);
      return planView(plan);
    },

    async addSitting(staff: StaffRecord, planId: string, input: { date: string; paid: number; note?: string | null; nextDate?: string | null }) {
      const clinicId = assertDesk(staff);
      const plan = await findPlan(clinicId, planId);
      if (!plan) throw new AppError(404, "Treatment plan not found");
      if (plan.status !== "active") throw new AppError(400, "This plan is closed");
      assertDate(input.date, "Sitting date");
      if (input.nextDate) assertDate(input.nextDate, "Next sitting");
      const view = planView(plan);
      const paid = Math.max(0, Math.round(input.paid));
      if (paid > view.balance) throw new AppError(400, `Only ₹${view.balance} is left to pay on this plan`);
      plan.sittings.push({ id: randomUUID(), date: input.date, note: input.note?.trim().slice(0, 200) || null, paid });
      plan.nextDate = input.nextDate || null;
      if (plan.sittings.length >= plan.totalSittings) {
        plan.status = "done";
        plan.nextDate = null;
      }
      plan.updatedAt = new Date().toISOString();
      await savePlan(plan);
      return planView(plan);
    },

    async updatePlan(staff: StaffRecord, planId: string, input: { nextDate?: string | null; status?: "active" | "done" | "stopped"; payment?: number }) {
      const clinicId = assertDesk(staff);
      const plan = await findPlan(clinicId, planId);
      if (!plan) throw new AppError(404, "Treatment plan not found");
      if (input.nextDate !== undefined) {
        if (input.nextDate) assertDate(input.nextDate, "Next sitting");
        plan.nextDate = input.nextDate;
      }
      if (input.payment) {
        const amount = Math.round(input.payment);
        if (amount <= 0 || amount > planView(plan).balance) throw new AppError(400, "That is more than the balance");
        plan.advance += amount;
      }
      if (input.status) {
        plan.status = input.status;
        if (input.status !== "active") plan.nextDate = null;
      }
      plan.updatedAt = new Date().toISOString();
      await savePlan(plan);
      return planView(plan);
    },

    /** Open plans for the desk: who comes next and how much is still to collect. */
    async activePlans(staff: StaffRecord) {
      const clinicId = assertDesk(staff);
      const plans = (await listActivePlans(clinicId)).map(planView);
      return { plans, balance: plans.reduce((sum, row) => sum + row.balance, 0) };
    },

    /** Home readings flagged in the last 7 days, for the doctor's attention. */
    async alerts(staff: StaffRecord) {
      const clinicId = assertDesk(staff);
      const since = new Date(Date.now() - 7 * 86_400_000).toISOString();
      const rows = await listRecentHighReadings(clinicId, since);
      const names = new Map<string, string>();
      for (const patientId of new Set(rows.map((row) => row.patientId))) {
        const patient = await findPatient(clinicId, patientId);
        if (patient) names.set(patientId, patient.name);
      }
      return {
        readings: rows
          .filter((row) => names.has(row.patientId))
          .sort((a, b) => b.at.localeCompare(a.at))
          .slice(0, 50)
          .map((row) => ({ ...row, patientName: names.get(row.patientId)!, text: readingText(row) })),
      };
    },
  };
}

function validReading(input: { kind: ReadingKind; value: number; value2?: number | null; label?: string | null }): ParsedReading {
  const typed =
    input.kind === "bp"
      ? `bp ${input.value}/${input.value2 ?? ""}`
      : input.kind === "sugar"
        ? `${input.label === "fasting" ? "fasting" : input.label === "after food" ? "pp" : "sugar"} ${input.value}`
        : `${input.kind} ${input.value}`;
  const parsed = parseReading(typed);
  if (!parsed) throw new AppError(400, "That reading is out of range");
  return parsed;
}

function toReading(parsed: ParsedReading, source: HomeReading["source"], at?: string | null): HomeReading {
  const when = at && !Number.isNaN(Date.parse(at)) && Date.parse(at) <= Date.now() ? new Date(at).toISOString() : new Date().toISOString();
  return {
    id: randomUUID(),
    at: when,
    kind: parsed.kind,
    value: parsed.value,
    value2: parsed.value2 ?? null,
    label: parsed.label ?? null,
    source,
    high: readingIsHigh(parsed),
  };
}

/**
 * A patient typed a reading on WhatsApp ("BP 130/85"). It joins their chart; a worrying one also
 * reaches the desk inbox. Returns the confirmation to send back, or null when the message is not
 * a reading or the number is not a patient of this clinic.
 */
export async function recordWhatsAppReading(clinicId: string, phone: string, text: string) {
  const parsed = parseReading(text);
  if (!parsed) return null;
  const clinic = await findClinicById(clinicId);
  if (!clinic || !effectiveCareTools(clinic).includes("readings")) return null;
  const patients = await findPatientsByPhone(clinicId, phone);
  if (patients.length === 0) return null;
  // A family on one number: the person already tracking readings, else the first adult, else anyone.
  let patient = patients[0]!;
  for (const candidate of patients) {
    const record = await findPatientCare(clinicId, candidate.id);
    if (record.readings.length > 0) {
      patient = candidate;
      break;
    }
    if ((candidate.age ?? 0) >= 18 && (patient.age ?? 0) < 18) patient = candidate;
  }
  const reading = toReading(parsed, "whatsapp");
  await addHomeReading(clinicId, patient.id, reading);
  if (reading.high) {
    await pushClinicInbox({
      clinicId,
      type: "system",
      title: `High reading: ${patient.name}`,
      body: `${readingText(reading)} sent on WhatsApp. Open the patient's chart to see the trend.`,
      href: `/app/patients?patient=${patient.id}`,
    });
  }
  return { patientName: patient.name, text: readingText(reading), high: reading.high };
}

export { PREGNANCY_SCANS };
