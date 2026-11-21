import { randomUUID } from "node:crypto";
import type { PrescriptionItem, StaffRecord } from "../../domain.ts";
import { clinicOf } from "../../lib/access.ts";
import { AppError } from "../../lib/errors.ts";
import { findAppointment } from "../../repositories/appointment.repository.ts";
import { findDoctor } from "../../repositories/doctor.repository.ts";
import {
  countRxTemplateUse,
  deleteRxTemplate,
  findRxTemplate,
  findRxTemplateByName,
  frequentMedicines,
  insertRxTemplate,
  lastPrescriptionBefore,
  listRxTemplates,
  updateRxTemplate,
  type RxTemplateRecord,
} from "../../repositories/rx-template.repository.ts";

export type RxTemplateInput = {
  name: string;
  diagnosis?: string | null;
  advice?: string | null;
  followUpDays?: number | null;
  medicines: PrescriptionItem[];
  /** Owner only: share with every doctor of the clinic. */
  shared?: boolean;
  /** Owner only: whose template it is. */
  doctorId?: string | null;
};

/** Prescriptions carry a doctor's name: only a doctor or the owner writes them, or their templates. */
function assertPrescriber(staff: StaffRecord) {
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
    }))
    .filter((item) => item.medicineName);
  if (medicines.length > 30) throw new AppError(400, "A template can have up to 30 medicines");
  const diagnosis = text(input.diagnosis, 200);
  const advice = text(input.advice, 1000);
  if (medicines.length === 0 && !diagnosis && !advice) throw new AppError(400, "Add at least one medicine, a diagnosis or advice");
  const followUpDays = input.followUpDays && input.followUpDays > 0 ? Math.min(365, Math.floor(input.followUpDays)) : null;
  return { name, diagnosis, advice, followUpDays, medicines };
}

/** Whose template this is: a doctor's own; the owner may pick a doctor or share it with all. */
async function ownerOf(staff: StaffRecord, input: Pick<RxTemplateInput, "shared" | "doctorId">) {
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
      return { templates: await listRxTemplates(clinicOf(staff), forDoctor) };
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
      if (!(await findRxTemplate(clinicOf(staff), id))) throw new AppError(404, "Template not found");
      await countRxTemplateUse(clinicOf(staff), id);
      return { ok: true as const };
    },

    /** "Repeat last Rx": the patient's previous prescription at this clinic, and what this doctor prescribes most. */
    async forVisit(staff: StaffRecord, appointmentId: string) {
      assertPrescriber(staff);
      const visit = await findAppointment(clinicOf(staff), appointmentId);
      if (!visit) throw new AppError(404, "Visit not found");
      if (staff.role === "doctor" && visit.doctorId !== staff.doctorId) throw new AppError(403, "You can only prescribe for your own patients");
      return {
        last: await lastPrescriptionBefore(clinicOf(staff), visit.patientId, visit.id, visit.visitDate),
        frequent: await frequentMedicines(clinicOf(staff), visit.doctorId),
      };
    },
  };
}
