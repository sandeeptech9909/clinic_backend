import { MongoBulkWriteError } from "mongodb";
import type { DigitalRx } from "../domain.ts";
import { collection, mongoOptions } from "../db/database.ts";
import { ageFromBirthDate } from "../lib/dates.ts";
import type { ImportPatient } from "../lib/patient-import.ts";
import { patientNameKey } from "../lib/patient-name.ts";
import type { listMedicalVisits } from "./appointment.repository.ts";
import { EMPTY_MEDICAL, mapPatient, type PatientDoc, type PatientRecord } from "./patient.repository.ts";

/** Whole-clinic reads and writes for patient export and import, in batches so memory stays flat. */
const BATCH = 500;

export async function* eachPatientBatch(clinicId: string): AsyncGenerator<PatientRecord[]> {
  // By _id, a page at a time: a patient added meanwhile can never repeat or shift a page.
  let after = "";
  for (;;) {
    const rows = await collection<PatientDoc>("patients")
      .find({ clinicId, deletedAt: null, _id: { $gt: after } }, mongoOptions())
      .sort({ _id: 1 })
      .limit(BATCH)
      .toArray();
    if (rows.length) yield rows.map(mapPatient);
    if (rows.length < BATCH) return;
    after = rows.at(-1)!._id;
  }
}

type VisitRow = {
  _id: string;
  clinicId: string;
  patientId: string;
  doctorId: string;
  visitDate: string;
  status: string;
  vitals?: Awaited<ReturnType<typeof listMedicalVisits>>[number]["vitals"];
  digitalRx?: DigitalRx | null;
  clinicalNotes?: string | null;
};

export async function* eachVisitBatch(clinicId: string) {
  const doctors = await collection<{ _id: string; clinicId: string; name: string }>("doctors").find({ clinicId }, mongoOptions()).toArray();
  const doctorNames = new Map(doctors.map((row) => [row._id, row.name]));
  const cursor = collection<VisitRow>("appointments")
    .find(
      { clinicId, status: { $in: ["done", "in_consultation", "arrived"] } },
      { ...mongoOptions(), projection: { clinicId: 1, patientId: 1, doctorId: 1, visitDate: 1, status: 1, vitals: 1, digitalRx: 1, clinicalNotes: 1 } },
    )
    .sort({ visitDate: 1 })
    .batchSize(BATCH);
  const describe = async (visits: VisitRow[]) => {
    const patients = await collection<PatientDoc>("patients")
      .find({ clinicId, deletedAt: null, _id: { $in: [...new Set(visits.map((row) => row.patientId))] } }, mongoOptions())
      .toArray();
    const byId = new Map(patients.map((row) => [row._id, row]));
    // A deleted patient asked to be forgotten: their visits are not in the file.
    return visits.flatMap((row) => {
      const patient = byId.get(row.patientId);
      if (!patient) return [];
      return [{
        visit: { visitDate: row.visitDate, vitals: row.vitals ?? null, rx: row.digitalRx ?? null, notes: row.clinicalNotes ?? null },
        patient: { name: patient.name, phoneE164: patient.phoneE164, gender: patient.gender ?? null, age: ageFromBirthDate(patient.birthDate) ?? patient.age },
        doctorName: doctorNames.get(row.doctorId) ?? row.digitalRx?.doctorName ?? "",
      }];
    });
  };
  try {
    let batch: VisitRow[] = [];
    for await (const row of cursor) {
      batch.push(row as VisitRow);
      if (batch.length === BATCH) {
        yield await describe(batch);
        batch = [];
      }
    }
    if (batch.length) yield await describe(batch);
  } finally {
    // Also when the person cancels the download half way.
    await cursor.close();
  }
}

/** Names already on file for each of these mobiles. */
export async function patientsOnPhones(clinicId: string, phones: string[]) {
  const names = new Map<string, string[]>();
  if (!phones.length) return names;
  const rows = await collection<PatientDoc>("patients")
    .find({ clinicId, phoneE164: { $in: phones }, deletedAt: null }, { ...mongoOptions(), projection: { name: 1, phoneE164: 1 } })
    .toArray();
  for (const row of rows) names.set(row.phoneE164, [...(names.get(row.phoneE164) ?? []), row.name]);
  return names;
}

/** Adds the patients together. Returns the ids that were not added because that person now exists. */
export async function insertImportedPatients(input: {
  clinicId: string;
  rows: Array<{ id: string; patient: ImportPatient }>;
  consentAt: string;
  consentVersion: string;
  byName: string;
}) {
  const docs = input.rows.map(({ id, patient }): PatientDoc => {
    const [firstName = "", ...rest] = patient.name.split(" ");
    const medical = patient.bloodGroup || patient.note || patient.allergies.length || patient.conditions.length;
    return {
      _id: id,
      clinicId: input.clinicId,
      name: patient.name,
      nameKey: patientNameKey(patient.name),
      firstName: firstName || null,
      lastName: rest.join(" ") || null,
      gender: patient.gender,
      phoneE164: patient.phone,
      age: patient.age,
      language: "en",
      consentAt: input.consentAt,
      consentVersion: input.consentVersion,
      address: patient.address,
      guardianName: patient.guardianName,
      birthDate: patient.birthDate,
      deletedAt: null,
      createdAt: input.consentAt,
      ...(medical
        ? {
            medical: {
              ...EMPTY_MEDICAL,
              allergies: patient.allergies,
              conditions: patient.conditions,
              bloodGroup: patient.bloodGroup,
              note: patient.note,
              // "Checked" is shown as "None known" for allergies, so only a file that lists them counts as checked.
              updatedAt: patient.allergies.length ? input.consentAt : null,
              updatedByName: patient.allergies.length ? input.byName : null,
            },
          }
        : {}),
    };
  });
  try {
    await collection<PatientDoc>("patients").insertMany(docs, { ...mongoOptions(), ordered: false });
    return new Set<string>();
  } catch (error) {
    if (!(error instanceof MongoBulkWriteError)) throw error;
    const failed = Array.isArray(error.writeErrors) ? error.writeErrors : [error.writeErrors];
    if (!failed.length || failed.some((row) => row.code !== 11000)) throw error;
    return new Set(failed.map((row) => docs[row.index]!._id));
  }
}
