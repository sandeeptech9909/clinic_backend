import { randomUUID } from "node:crypto";
import type { PrescriptionItem, StaffRecord } from "../../domain.ts";
import { clinicOf } from "../../lib/access.ts";
import { AppError } from "../../lib/errors.ts";
import {
  deleteRxLibraryEntry,
  findRxLibraryByName,
  findRxLibraryEntry,
  insertRxLibraryEntry,
  listRxLibrary,
  updateRxLibraryEntry,
  type RxLibraryKind,
  type RxLibraryRecord,
} from "../../repositories/rx-library.repository.ts";
import { assertPrescriber, ownerOf } from "./rx-template.service.ts";

export type RxMedicineInput = PrescriptionItem & { shared?: boolean; doctorId?: string | null };
export type RxDiagnosisInput = { name: string; shared?: boolean; doctorId?: string | null };

function cleanMedicine(input: RxMedicineInput): PrescriptionItem {
  const medicineName = (input.medicineName ?? "").trim().replace(/\s+/g, " ").slice(0, 120);
  if (medicineName.length < 2) throw new AppError(400, "Type the medicine name");
  return {
    medicineName,
    dosage: (input.dosage ?? "").trim().slice(0, 60),
    duration: (input.duration ?? "").trim().slice(0, 60),
    instruction: (input.instruction ?? "").trim().slice(0, 160),
    pattern: input.pattern?.trim().slice(0, 20) || null,
    timing: input.timing ?? null,
    days: input.days && input.days > 0 ? Math.min(365, Math.floor(input.days)) : null,
  };
}

function cleanDiagnosis(input: RxDiagnosisInput) {
  const name = (input.name ?? "").trim().replace(/\s+/g, " ").slice(0, 200);
  if (name.length < 2) throw new AppError(400, "Type the diagnosis");
  return name;
}

function assertCanChange(staff: StaffRecord, entry: RxLibraryRecord) {
  if (staff.role === "doctor" && entry.doctorId !== staff.doctorId) {
    throw new AppError(403, "Only the clinic owner can change a shared entry");
  }
}

const label = (kind: RxLibraryKind) => (kind === "medicine" ? "medicine" : "diagnosis");

export function createRxLibraryService() {
  async function save(staff: StaffRecord, kind: RxLibraryKind, id: string | null, name: string, item: PrescriptionItem | null, input: { shared?: boolean; doctorId?: string | null }) {
    assertPrescriber(staff);
    const clinicId = clinicOf(staff);
    const existing = id ? await findRxLibraryEntry(clinicId, id) : undefined;
    if (id && (!existing || existing.kind !== kind)) throw new AppError(404, `That ${label(kind)} is not in the list`);
    if (existing) assertCanChange(staff, existing);
    const doctorId = existing && staff.role === "doctor" ? existing.doctorId : await ownerOf(staff, input);
    const clash = await findRxLibraryByName(clinicId, doctorId, kind, name);
    if (clash && clash.id !== id) throw new AppError(409, `"${clash.name}" is already in the list`);
    if (existing) return (await updateRxLibraryEntry(clinicId, existing.id, { name, item, doctorId }))!;
    return insertRxLibraryEntry({ id: randomUUID(), clinicId, doctorId, kind, name, item, createdBy: staff.id });
  }

  return {
    /** A doctor sees their own and the shared entries; the owner, one doctor's (or all). */
    async list(staff: StaffRecord, doctorId?: string | null) {
      assertPrescriber(staff);
      const forDoctor = staff.role === "doctor" ? staff.doctorId! : doctorId || null;
      const rows = await listRxLibrary(clinicOf(staff), forDoctor);
      return {
        medicines: rows.filter((row) => row.kind === "medicine"),
        diagnoses: rows.filter((row) => row.kind === "diagnosis"),
      };
    },

    async saveMedicine(staff: StaffRecord, id: string | null, input: RxMedicineInput) {
      const item = cleanMedicine(input);
      return save(staff, "medicine", id, item.medicineName, item, input);
    },

    async saveDiagnosis(staff: StaffRecord, id: string | null, input: RxDiagnosisInput) {
      return save(staff, "diagnosis", id, cleanDiagnosis(input), null, input);
    },

    async remove(staff: StaffRecord, id: string) {
      assertPrescriber(staff);
      const existing = await findRxLibraryEntry(clinicOf(staff), id);
      if (!existing) throw new AppError(404, "Not in the list");
      assertCanChange(staff, existing);
      await deleteRxLibraryEntry(clinicOf(staff), id);
      return { ok: true as const };
    },
  };
}
