import { exportLabReports } from "../../repositories/lab-report.repository.ts";
import type { StaffRecord } from "../../domain.ts";
import { clinicOf } from "../../lib/access.ts";
import { AppError } from "../../lib/errors.ts";
import { writeAudit } from "../../repositories/audit.repository.ts";
import { findClinicById } from "../../repositories/clinic.repository.ts";
import { findPatient, singleConsentSubject } from "../../repositories/patient.repository.ts";
import {
  appendConsent,
  lastAccess,
  listConsent,
  listPatientAudits,
  listPatientVisitRecords,
  listPhoneMessages,
  type ConsentChannel,
  type ConsentEvent,
} from "../../repositories/privacy.repository.ts";
import { listClinicStaff } from "../../repositories/staff.repository.ts";

/** One "viewed" line per person and patient per window, so browsing does not flood the log. */
const VIEW_LOG_WINDOW_MS = 30 * 60 * 1000;

/**
 * DPDP Act duties for a clinic's patient records: proof of consent, a log of who looked at a
 * record, and a full copy of a patient's data on request (right to access).
 */

export async function recordConsent(input: {
  clinicId: string;
  patientId: string | null;
  phone: string;
  event: ConsentEvent;
  channel: ConsentChannel;
  version?: string | null;
  actor: string;
}) {
  try {
    const patientId = input.patientId ?? await singleConsentSubject(input.clinicId, input.phone);
    await appendConsent({ ...input, patientId, version: input.version ?? null });
  } catch (error) {
    // The booking or opt-out itself must not fail because the log write did.
    console.error(`consent log write failed: ${error instanceof Error ? error.message : "unknown"}`);
  }
}

/** Notes that this staff member opened a patient's record. */
export async function recordPatientView(staff: StaffRecord, patientId: string, now = new Date()) {
  const clinicId = clinicOf(staff);
  const last = await lastAccess(clinicId, staff.id, "view_patient", patientId);
  if (last && now.getTime() - new Date(last.createdAt).getTime() < VIEW_LOG_WINDOW_MS) return;
  await writeAudit({ clinicId, actor: staff.id, action: "view_patient", entity: "patient", entityId: patientId });
}

function requireOwner(staff: StaffRecord) {
  if (staff.role !== "owner") throw new AppError(403, "Only the clinic owner can do that");
}

async function staffNames(clinicId: string) {
  const staff = await listClinicStaff(clinicId);
  return new Map(staff.map((row) => [row.id, `${row.name} (${row.role})`]));
}

export function createPatientPrivacyService() {
  return {
    /** Everything the clinic holds about one patient, for the patient who asks for it. */
    async exportPatient(staff: StaffRecord, patientId: string) {
      requireOwner(staff);
      const clinicId = clinicOf(staff);
      const patient = await findPatient(clinicId, patientId);
      if (!patient) throw new AppError(404, "Patient not found");
      const clinic = await findClinicById(clinicId);
      await writeAudit({ clinicId, actor: staff.id, action: "export_patient", entity: "patient", entityId: patient.id });
      return {
        exportVersion: 2 as const,
        generatedAt: new Date().toISOString(),
        clinic: { name: clinic?.name ?? "", address: clinic?.address ?? null, phone: clinic?.phone ?? null },
        patient: {
          name: patient.name,
          gender: patient.gender ?? null,
          age: patient.age,
          phone: patient.phoneE164,
          address: patient.address ?? null,
          guardianName: patient.guardianName,
          registeredAt: patient.consentAt,
          recallEveryMonths: patient.recallEveryMonths ?? null,
          allergies: patient.medical.allergies,
          conditions: patient.medical.conditions,
          bloodGroup: patient.medical.bloodGroup,
        },
        consent: await listConsent(clinicId, patient.id),
        labReports: await exportLabReports(clinicId, patient.id),
        visits: await listPatientVisitRecords(clinicId, patient.id),
        whatsapp: await listPhoneMessages(clinicId, patient.id),
      };
    },

    /** Who opened, unmasked, exported, or changed this record, newest first. */
    async accessLog(staff: StaffRecord, patientId: string) {
      requireOwner(staff);
      const clinicId = clinicOf(staff);
      const patient = await findPatient(clinicId, patientId);
      if (!patient) throw new AppError(404, "Patient not found");
      const names = await staffNames(clinicId);
      const [audits, consent] = await Promise.all([
        listPatientAudits(clinicId, patient.id),
        listConsent(clinicId, patient.id),
      ]);
      return {
        access: audits.map((row) => ({
          action: row.action,
          by: row.actor ? (names.get(row.actor) ?? "Former staff") : "System",
          at: row.at,
        })),
        consent: consent.map((row) => ({
          event: row.event,
          channel: row.channel,
          version: row.version,
          by: row.actor === "patient" ? "Patient" : (names.get(row.actor) ?? "Clinic staff"),
          at: row.at,
        })),
      };
    },
  };
}
