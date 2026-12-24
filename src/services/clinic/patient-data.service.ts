import type { StaffRecord } from "../../domain.ts";
import { clinicOf } from "../../lib/access.ts";
import { CSV_BOM, csvLine } from "../../lib/csv.ts";
import { getClinicToday } from "../../lib/dates.ts";
import { AppError } from "../../lib/errors.ts";
import { compactPatientNameKey, namesLikelySame } from "../../lib/patient-name.ts";
import { readImportRow, type ImportPatient, type ImportRowInput } from "../../lib/patient-import.ts";
import { listMedicalVisits, visitSummaryFor } from "../../repositories/appointment.repository.ts";
import { writeAudit } from "../../repositories/audit.repository.ts";
import { findClinicById } from "../../repositories/clinic.repository.ts";
import { eachPatientBatch, eachVisitBatch, insertImportedPatients, patientsOnPhones } from "../../repositories/patient-data.repository.ts";
import { findPatient } from "../../repositories/patient.repository.ts";
import { appendConsents } from "../../repositories/privacy.repository.ts";
import { renderPatientHistoryPdf, vitalsLine } from "./patient-history-pdf.service.ts";

export const MAX_FILE_IMPORT_ROWS = 200;
const CONSENT_VERSION = "2026-10-19";

/** An Indian number the way people type it (10 digits); any other keeps its country code. */
const plainPhone = (phone: string) => (/^\+91\d{10}$/.test(phone) ? phone.slice(3) : phone);

export type ImportRowResult = {
  index: number;
  status: "new" | "added" | "existing" | "similar" | "problem";
  name: string;
  /** The patient already on file, for "existing" and "similar". */
  match: string | null;
  reason: string | null;
  /** Under 18 with no guardian: the desk is asked for one at their next visit. */
  guardianMissing: boolean;
};

async function ownerClinic(staff: StaffRecord) {
  if (staff.role !== "owner") throw new AppError(403, "Only the clinic owner can download patient data");
  const clinic = await findClinicById(clinicOf(staff));
  if (!clinic) throw new AppError(404, "Clinic not found");
  return clinic;
}

/**
 * A clinic's patients in and out of ClinicTurn. Out: one patient's history as a PDF, or everyone as
 * CSV files, for the owner only and always audited. In: the list from their old software or Excel.
 */
export function createPatientDataService() {
  return {
    async historyPdf(staff: StaffRecord, patientId: string) {
      const clinic = await ownerClinic(staff);
      const patient = await findPatient(clinic.id, patientId);
      if (!patient) throw new AppError(404, "Patient not found");
      const visits = await listMedicalVisits(clinic.id, patient.id, 1000);
      const today = getClinicToday(clinic.timezone || "Asia/Kolkata");
      const pdf = await renderPatientHistoryPdf({ clinic, patient, visits, today });
      await writeAudit({ clinicId: clinic.id, actor: staff.id, action: "export_patient", entity: "patient", entityId: patient.id });
      const safeName = patient.name.replace(/[^A-Za-z0-9]+/g, "-").replace(/^-|-$/g, "").slice(0, 40) || "patient";
      return { pdf, filename: `${safeName}-history-${today}.pdf` };
    },

    /** Every patient with full mobile numbers. The same file can be imported again. */
    async patientsCsv(staff: StaffRecord) {
      const clinic = await ownerClinic(staff);
      const today = getClinicToday(clinic.timezone || "Asia/Kolkata");
      await writeAudit({ clinicId: clinic.id, actor: staff.id, action: "export_all_patients", entity: "clinic", entityId: clinic.id });
      async function* lines() {
        yield CSV_BOM + csvLine(["Name", "Mobile", "Gender", "Age", "Date of birth", "Guardian", "Address", "Blood group", "Allergies", "Conditions", "Notes", "Visits", "Last visit", "Added on"]);
        for await (const batch of eachPatientBatch(clinic.id)) {
          const summary = await visitSummaryFor(clinic.id, batch.map((patient) => patient.id), today);
          yield batch
            .map((patient) =>
              csvLine([
                patient.name,
                plainPhone(patient.phoneE164),
                patient.gender ?? "",
                patient.age,
                patient.birthDate,
                patient.guardianName,
                patient.address,
                patient.medical.bloodGroup,
                patient.medical.allergies.join("; "),
                patient.medical.conditions.join("; "),
                patient.medical.note,
                summary.get(patient.id)?.visits ?? 0,
                summary.get(patient.id)?.lastVisit ?? "",
                patient.consentAt.slice(0, 10),
              ]),
            )
            .join("");
        }
      }
      return { lines: lines(), filename: `${clinic.slug}-patients-${today}.csv` };
    },

    /** Every patient's medical history, one line per visit, oldest first. */
    async historyCsv(staff: StaffRecord) {
      const clinic = await ownerClinic(staff);
      const today = getClinicToday(clinic.timezone || "Asia/Kolkata");
      await writeAudit({ clinicId: clinic.id, actor: staff.id, action: "export_all_history", entity: "clinic", entityId: clinic.id });
      async function* lines() {
        yield CSV_BOM + csvLine(["Visit date", "Patient", "Mobile", "Gender", "Age", "Doctor", "Vitals", "Complaints", "Diagnosis", "Medicines", "Advice", "Follow-up in days", "Doctor's notes"]);
        for await (const batch of eachVisitBatch(clinic.id)) {
          yield batch
            .map(({ visit, patient, doctorName }) =>
              csvLine([
                visit.visitDate,
                patient.name,
                plainPhone(patient.phoneE164),
                patient.gender ?? "",
                patient.age,
                doctorName,
                vitalsLine(visit.vitals),
                visit.rx?.complaints,
                visit.rx?.diagnosis,
                (visit.rx?.medicines ?? []).map((m) => [m.medicineName, m.dosage, m.pattern || m.instruction, m.duration].filter(Boolean).join(" ")).join("; "),
                visit.rx?.advice,
                visit.rx?.followUpDays,
                visit.notes,
              ]),
            )
            .join("");
        }
      }
      return { lines: lines(), filename: `${clinic.slug}-visit-history-${today}.csv` };
    },

    /**
     * Rows from the clinic's own file. `dryRun` only says what would happen. Saving adds new patients
     * and never changes one already on file, so running the same file twice adds nothing.
     * No WhatsApp message is sent to anyone.
     */
    async importRows(staff: StaffRecord, input: { rows: ImportRowInput[]; dryRun: boolean; consent: boolean; includeSimilar: boolean }) {
      if (staff.role !== "owner" && staff.role !== "receptionist") throw new AppError(403, "The owner or reception imports patients");
      const clinicId = clinicOf(staff);
      if (!input.dryRun && !input.consent) throw new AppError(400, "Confirm that these patients agreed to the clinic keeping their details");

      const read = input.rows.map((row) => readImportRow(row));
      const phones = [...new Set(read.flatMap((row) => ("patient" in row ? [row.patient.phone] : [])))];
      const onFile = await patientsOnPhones(clinicId, phones);
      const inFile = new Map<string, string>();
      const results: ImportRowResult[] = [];
      const toAdd: Array<{ index: number; patient: ImportPatient }> = [];
      read.forEach((row, index) => {
        if ("problem" in row) {
          results.push({ index, status: "problem", name: (input.rows[index]!.name ?? "").trim().slice(0, 120), match: null, reason: row.problem, guardianMissing: false });
          return;
        }
        const { patient } = row;
        const base = { index, name: patient.name, reason: null, guardianMissing: patient.age != null && patient.age < 18 && !patient.guardianName };
        const key = compactPatientNameKey(patient.name) || patient.name.toLowerCase();
        const family = onFile.get(patient.phone) ?? [];
        const same = family.find((name) => (compactPatientNameKey(name) || name.toLowerCase()) === key) ?? inFile.get(`${patient.phone}|${key}`);
        if (same) {
          results.push({ ...base, status: "existing", match: same });
          return;
        }
        // "Ravi" and "Ravi Kumar" on one mobile may be one person or two: the desk decides.
        const similar = input.includeSimilar ? undefined : family.find((name) => namesLikelySame(name, patient.name));
        if (similar) {
          results.push({ ...base, status: "similar", match: similar });
          return;
        }
        inFile.set(`${patient.phone}|${key}`, patient.name);
        results.push({ ...base, status: input.dryRun ? "new" : "added", match: null });
        toAdd.push({ index, patient });
      });

      if (!input.dryRun && toAdd.length) {
        const now = new Date().toISOString();
        const rows = toAdd.map(({ index, patient }) => ({ index, id: crypto.randomUUID(), patient }));
        const taken = await insertImportedPatients({ clinicId, rows, consentAt: now, consentVersion: CONSENT_VERSION, byName: staff.name });
        // Someone added the same person at the desk in the meantime.
        for (const row of rows) if (taken.has(row.id)) results[row.index] = { ...results[row.index]!, status: "existing", match: row.patient.name };
        const added = rows.filter((row) => !taken.has(row.id));
        try {
          await appendConsents(added.map((row) => ({ clinicId, patientId: row.id, phone: row.patient.phone, event: "given", channel: "desk", version: CONSENT_VERSION, actor: staff.id })));
        } catch (error) {
          console.error(`consent log write failed: ${error instanceof Error ? error.message : "unknown"}`);
        }
        await writeAudit({ clinicId, actor: staff.id, action: "import_patients", entity: "clinic", entityId: clinicId });
      }
      return { results };
    },
  };
}
