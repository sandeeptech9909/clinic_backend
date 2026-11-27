import type { StaffRecord } from "../../domain.ts";
import { AppError } from "../../lib/errors.ts";
import { findAppointment, listMedicalVisits, updateClinicalNotes } from "../../repositories/appointment.repository.ts";
import { findPatient, setPatientMedical, type PatientMedical } from "../../repositories/patient.repository.ts";
import { recordPatientView } from "./patient-privacy.service.ts";

export const BLOOD_GROUPS = ["A+", "A-", "B+", "B-", "AB+", "AB-", "O+", "O-"] as const;

const MAX_ITEMS = 20;

function clinicOf(staff: StaffRecord) {
  if (!staff.clinicId) throw new AppError(403, "Sign in to the clinic desk to do that");
  return staff.clinicId;
}

/** Owner, reception and doctors see and keep the medical profile; reception often hears the allergy first. */
function assertClinicStaff(staff: StaffRecord) {
  if (staff.role !== "owner" && staff.role !== "receptionist" && staff.role !== "doctor") {
    throw new AppError(403, "Sign in to the clinic desk to do that");
  }
}

/** "penicillin, Sulfa ,penicillin" -> ["Penicillin", "Sulfa"]: trimmed, no repeats, first letter up. */
function cleanList(items: string[]) {
  const seen = new Set<string>();
  const out: string[] = [];
  for (const raw of items) {
    const value = raw.replace(/\s+/g, " ").trim().slice(0, 60);
    if (!value) continue;
    const key = value.toLowerCase();
    if (seen.has(key)) continue;
    seen.add(key);
    out.push(value.charAt(0).toUpperCase() + value.slice(1));
    if (out.length >= MAX_ITEMS) break;
  }
  return out;
}

/**
 * The patient's medical story for the doctor: allergies, conditions, every visit with its
 * complaints, diagnosis, medicines, vitals and notes, and how the vitals moved over time.
 */
export function createPatientHistoryService() {
  return {
    async history(staff: StaffRecord, patientId: string) {
      assertClinicStaff(staff);
      const clinicId = clinicOf(staff);
      const patient = await findPatient(clinicId, patientId);
      if (!patient) throw new AppError(404, "Patient not found");
      await recordPatientView(staff, patient.id);
      const visits = await listMedicalVisits(clinicId, patient.id);
      // Oldest first for the charts; only visits where something was measured.
      const vitalsTrend = visits
        .filter((visit) => visit.vitals && Object.values(visit.vitals).some((value) => value != null))
        .map((visit) => ({ visitDate: visit.visitDate, ...visit.vitals }))
        .reverse();
      const done = visits.filter((visit) => visit.status === "done");
      return {
        patient: { id: patient.id, name: patient.name, age: patient.age, gender: patient.gender ?? null, language: patient.language || "en" },
        medical: patient.medical,
        visits,
        vitalsTrend,
        summary: {
          visitCount: done.length,
          firstVisit: done.at(-1)?.visitDate ?? null,
          lastVisit: done[0]?.visitDate ?? null,
          lastDiagnosis: done.find((visit) => visit.rx?.diagnosis)?.rx?.diagnosis ?? null,
        },
      };
    },

    async setMedical(
      staff: StaffRecord,
      patientId: string,
      input: { allergies: string[]; conditions: string[]; bloodGroup: string | null; note: string | null },
    ) {
      assertClinicStaff(staff);
      const clinicId = clinicOf(staff);
      const patient = await findPatient(clinicId, patientId);
      if (!patient) throw new AppError(404, "Patient not found");
      const bloodGroup = input.bloodGroup && (BLOOD_GROUPS as readonly string[]).includes(input.bloodGroup) ? input.bloodGroup : null;
      const medical: PatientMedical = {
        allergies: cleanList(input.allergies),
        conditions: cleanList(input.conditions),
        bloodGroup,
        note: input.note?.trim().slice(0, 500) || null,
        updatedAt: new Date().toISOString(),
        updatedByName: staff.name,
      };
      await setPatientMedical(clinicId, patient.id, medical);
      return { ok: true as const, medical };
    },

    /** The doctor's notes for one visit; a doctor can only write on their own patients. */
    async setVisitNotes(staff: StaffRecord, appointmentId: string, notes: string) {
      assertClinicStaff(staff);
      const appointment = await findAppointment(clinicOf(staff), appointmentId);
      if (!appointment) throw new AppError(404, "Visit not found");
      if (staff.role === "doctor" && staff.doctorId !== appointment.doctorId) {
        throw new AppError(403, "You can only write notes for your own patients");
      }
      const value = notes.trim().slice(0, 4000) || null;
      await updateClinicalNotes(appointment.id, value);
      return { ok: true as const, notes: value };
    },
  };
}
