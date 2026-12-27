import { renderPrescriptionPdf } from "./rx-pdf.service.ts";
import { randomUUID } from "node:crypto";
import type { PrescriptionItem, StaffRecord } from "../../domain.ts";
import { clinicOf } from "../../lib/access.ts";
import { AppError } from "../../lib/errors.ts";
import { addDays } from "../../lib/dates.ts";
import { longestCourseDays } from "../../lib/rx-link.ts";
import { findAppointment } from "../../repositories/appointment.repository.ts";
import { findDoctor } from "../../repositories/doctor.repository.ts";
import { findClinicById } from "../../repositories/clinic.repository.ts";
import { aiStatus } from "../../lib/ai/access.ts";
import {
  countRxTemplateUse,
  deleteRxTemplate,
  doctorRxPatterns,
  earlierPrescriptions,
  findRxTemplate,
  findRxTemplateByName,
  frequentMedicines,
  isChildAge,
  insertRxTemplate,
  lastPrescriptionBefore,
  listHiddenReady,
  listRxTemplates,
  setReadyHidden,
  updateRxTemplate,
  usualFollowUpDays,
  type RxTemplateRecord,
} from "../../repositories/rx-template.repository.ts";

export type RxTemplateInput = {
  accentColor?: string;
  name: string;
  diagnosis?: string | null;
  advice?: string | null;
  followUpDays?: number | null;
  medicines: PrescriptionItem[];
  group?: string | null;
  fromReady?: string | null;
  /** Owner only: share with every doctor of the clinic. */
  shared?: boolean;
  /** Owner only: whose template it is. */
  doctorId?: string | null;
};

/** Prescriptions carry a doctor's name: only a doctor or the owner writes them, or their templates. */
export function assertPrescriber(staff: StaffRecord) {
  if (staff.role !== "doctor" && staff.role !== "owner") throw new AppError(403, "Only a doctor or the clinic owner can use prescription templates");
  if (staff.role === "doctor" && !staff.doctorId) throw new AppError(403, "This login is not linked to a doctor");
}

const text = (value: string | null | undefined, max: number) => {
  const clean = (value ?? "").trim().slice(0, max);
  return clean || null;
};

function cleanInput(input: RxTemplateInput) {
  const name = (input.name ?? "").trim();
  if (name.length < 2 || name.length > 60) throw new AppError(400, "Give the template a name (2 to 60 characters)");
  const medicines = (input.medicines ?? [])
    .map((item) => ({
      medicineName: (item.medicineName ?? "").trim().slice(0, 120),
      dosage: (item.dosage ?? "").trim().slice(0, 60),
      duration: (item.duration ?? "").trim().slice(0, 60),
      instruction: (item.instruction ?? "").trim().slice(0, 160),
      // The structure too (1-0-1, after food, 5 days), so a template line can be changed tap by tap
      // and drives dose reminders like a line written by hand.
      pattern: item.pattern?.trim().slice(0, 20) || null,
      timing: item.timing ?? null,
      days: item.days && item.days > 0 ? Math.min(365, Math.floor(item.days)) : null,
    }))
    .filter((item) => item.medicineName);
  if (medicines.length > 30) throw new AppError(400, "A template can have up to 30 medicines");
  const diagnosis = text(input.diagnosis, 200);
  const advice = text(input.advice, 1000);
  if (medicines.length === 0 && !diagnosis && !advice) throw new AppError(400, "Add at least one medicine, a diagnosis or advice");
  const followUpDays = input.followUpDays && input.followUpDays > 0 ? Math.min(365, Math.floor(input.followUpDays)) : null;
  return {
    name,
    diagnosis,
    advice,
    followUpDays,
    medicines,
    // Left out by an older desk: what is saved stays as it is.
    ...(input.group !== undefined ? { group: input.group } : {}),
    ...(input.fromReady !== undefined ? { fromReady: input.fromReady } : {}),
    ...(input.accentColor ? { accentColor: input.accentColor.toUpperCase() } : {}),
  };
}

/** Whose template this is: a doctor's own; the owner may pick a doctor or share it with all. */
export async function ownerOf(staff: StaffRecord, input: Pick<RxTemplateInput, "shared" | "doctorId">) {
  if (staff.role === "doctor") return staff.doctorId!;
  if (input.shared || !input.doctorId) return null;
  if (!(await findDoctor(clinicOf(staff), input.doctorId))) throw new AppError(404, "Doctor not found");
  return input.doctorId;
}

function assertCanChange(staff: StaffRecord, template: RxTemplateRecord) {
  // A doctor changes their own templates; shared ones and other doctors' are the owner's to change.
  if (staff.role === "doctor" && template.doctorId !== staff.doctorId) {
    throw new AppError(403, "Only the clinic owner can change a shared template");
  }
}

export function createRxTemplateService() {
  return {
    /** A doctor sees their own and the shared templates; the owner, one doctor's (or all). */
    async list(staff: StaffRecord, doctorId?: string | null) {
      assertPrescriber(staff);
      const forDoctor = staff.role === "doctor" ? staff.doctorId : doctorId || null;
      const [templates, hiddenReady] = await Promise.all([listRxTemplates(clinicOf(staff), forDoctor), listHiddenReady(clinicOf(staff), forDoctor)]);
      return { templates, hiddenReady };
    },

    /** Takes a ready prescription off the list, or puts it back: a doctor for themselves, the owner for all or one doctor. */
    async hideReady(staff: StaffRecord, readyId: string, input: { hidden: boolean; doctorId?: string | null }) {
      assertPrescriber(staff);
      await setReadyHidden(clinicOf(staff), await ownerOf(staff, input), readyId, input.hidden);
      return { ok: true as const };
    },

    // Render a sample without reading a patient, creating a visit or sending a message.
    async previewPdf(staff: StaffRecord, input: RxTemplateInput) {
      assertPrescriber(staff);
      const clinicId = clinicOf(staff);
      const rx = cleanInput(input);
      const clinic = await findClinicById(clinicId);
      if (!clinic) throw new AppError(404, "Clinic not found");
      const id = await ownerOf(staff, input);
      const doctor = id ? await findDoctor(clinicId, id) : null;
      return renderPrescriptionPdf({
        clinic, rx, preview: true,
        appointment: {
          patientName: "Sample patient", patientAge: null, patientGender: null,
          tokenNo: 0, visitDate: new Date().toISOString().slice(0, 10),
          doctorName: doctor?.name ?? "Consulting doctor", vitals: null,
        },
      });
    },

    async create(staff: StaffRecord, input: RxTemplateInput) {
      assertPrescriber(staff);
      const clean = cleanInput(input);
      const doctorId = await ownerOf(staff, input);
      if (await findRxTemplateByName(clinicOf(staff), doctorId, clean.name)) {
        throw new AppError(409, `A template called "${clean.name}" already exists. Pick another name, or update that one.`);
      }
      return insertRxTemplate({ id: randomUUID(), clinicId: clinicOf(staff), doctorId, createdBy: staff.id, ...clean });
    },

    async update(staff: StaffRecord, id: string, input: RxTemplateInput) {
      assertPrescriber(staff);
      const existing = await findRxTemplate(clinicOf(staff), id);
      if (!existing) throw new AppError(404, "Template not found");
      assertCanChange(staff, existing);
      const clean = cleanInput(input);
      const doctorId = staff.role === "doctor" ? existing.doctorId : await ownerOf(staff, input);
      const clash = await findRxTemplateByName(clinicOf(staff), doctorId, clean.name);
      if (clash && clash.id !== id) throw new AppError(409, `A template called "${clean.name}" already exists.`);
      return (await updateRxTemplate(clinicOf(staff), id, { ...clean, doctorId }))!;
    },

    async remove(staff: StaffRecord, id: string) {
      assertPrescriber(staff);
      const existing = await findRxTemplate(clinicOf(staff), id);
      if (!existing) throw new AppError(404, "Template not found");
      assertCanChange(staff, existing);
      await deleteRxTemplate(clinicOf(staff), id);
      return { ok: true as const };
    },

    /** Applied to a prescription: counted, so the doctor's favourites come first. */
    async used(staff: StaffRecord, id: string) {
      assertPrescriber(staff);
      const row = await findRxTemplate(clinicOf(staff), id);
      if (!row || (staff.role === "doctor" && row.doctorId !== null && row.doctorId !== staff.doctorId)) {
        throw new AppError(404, "Template not found");
      }
      await countRxTemplateUse(clinicOf(staff), id);
      return { ok: true as const };
    },

    /** "Repeat last Rx": the patient's previous prescription at this clinic, and what this doctor prescribes most. */
    async forVisit(staff: StaffRecord, appointmentId: string) {
      assertPrescriber(staff);
      const visit = await findAppointment(clinicOf(staff), appointmentId);
      if (!visit) throw new AppError(404, "Visit not found");
      if (staff.role === "doctor" && visit.doctorId !== staff.doctorId) throw new AppError(403, "You can only prescribe for your own patients");
      const clinicId = clinicOf(staff);
      const [last, frequent, patterns, followUpDays, earlier] = await Promise.all([
        lastPrescriptionBefore(clinicId, visit.patientId, visit.id, visit.visitDate),
        frequentMedicines(clinicId, visit.doctorId, isChildAge(visit.patientAge)),
        doctorRxPatterns(clinicId, visit.doctorId, visit.id),
        usualFollowUpDays(clinicId, visit.doctorId),
        earlierPrescriptions(clinicId, visit.patientId, visit.id, visit.visitDate),
      ]);
      // Courses from earlier visits with days left on this visit's day, newest first, one per medicine.
      const running: Array<{ item: PrescriptionItem; since: string; until: string; doctorName: string | null }> = [];
      const seen = new Set<string>();
      for (const row of earlier) {
        for (const item of row.digitalRx?.medicines ?? []) {
          const key = item.medicineName.trim().toLowerCase();
          const days = item.days ?? longestCourseDays([item.duration]);
          if (!key || !days || seen.has(key)) continue;
          seen.add(key);
          const until = addDays(row.visitDate, days - 1);
          if (until >= visit.visitDate) running.push({ item, since: row.visitDate, until, doctorName: row.digitalRx?.doctorName ?? row.doctorName ?? null });
        }
      }
      // Voice prescription is offered only when the clinic's AI assistant can take it.
      const clinic = await findClinicById(clinicId);
      const voiceRx = Boolean(clinic && aiStatus(clinic.ai).ready);
      return { last, frequent, patterns, usualFollowUpDays: followUpDays, running, voiceRx };
    },
  };
}
