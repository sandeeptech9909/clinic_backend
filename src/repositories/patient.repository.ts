import { collection, mongoOptions } from "../db/database.ts";

export type PatientRecord = {
  id: string;
  clinicId: string;
  name: string;
  firstName?: string | null;
  lastName?: string | null;
  gender?: "male" | "female" | "other" | null;
  phoneE164: string;
  age: number | null;
  language: string;
  consentAt: string;
  consentVersion: string;
  guardianName: string | null;
  recallEveryMonths: number | null;
  nextRecallDate: string | null;
};

type PatientDoc = {
  _id: string;
  clinicId: string;
  name: string;
  nameKey: string;
  firstName?: string | null;
  lastName?: string | null;
  gender?: "male" | "female" | "other" | null;
  phoneE164: string;
  age: number | null;
  language: string;
  consentAt: string;
  consentVersion: string;
  guardianName: string | null;
  deletedAt: string | null;
  createdAt: string;
  recallEveryMonths?: number | null;
  nextRecallDate?: string | null;
  messagingOptOutAt?: string | null;
};

function mapPatient(row: PatientDoc): PatientRecord {
  return {
    id: row._id,
    clinicId: row.clinicId,
    name: row.name,
    firstName: row.firstName ?? null,
    lastName: row.lastName ?? null,
    gender: row.gender ?? null,
    phoneE164: row.phoneE164,
    age: row.age,
    language: row.language,
    consentAt: row.consentAt,
    consentVersion: row.consentVersion,
    guardianName: row.guardianName,
    recallEveryMonths: row.recallEveryMonths ?? null,
    nextRecallDate: row.nextRecallDate ?? null,
  };
}

export async function findPatientsByPhone(clinicId: string, phone: string) {
  const rows = await collection<PatientDoc>("patients")
    .find({ clinicId, phoneE164: phone, deletedAt: null }, mongoOptions())
    .toArray();
  return rows.map(mapPatient);
}

export async function findPatientByPhoneAndName(clinicId: string, phone: string, name: string) {
  const row = await collection<PatientDoc>("patients").findOne(
    { clinicId, phoneE164: phone, nameKey: name.trim().toLowerCase(), deletedAt: null },
    mongoOptions(),
  );
  return row ? mapPatient(row) : undefined;
}

export async function findPatient(clinicId: string, patientId: string) {
  const row = await collection<PatientDoc>("patients").findOne(
    { _id: patientId, clinicId, deletedAt: null },
    mongoOptions(),
  );
  return row ? mapPatient(row) : undefined;
}

export async function insertPatient(input: {
  id: string;
  clinicId: string;
  name: string;
  firstName?: string | null;
  lastName?: string | null;
  gender?: "male" | "female" | "other" | null;
  phoneE164: string;
  age: number | null;
  guardianName: string | null;
  consentAt: string;
  consentVersion: string;
}) {
  const firstName = input.firstName?.trim() || input.name.trim().split(" ")[0] || "";
  const lastName = input.lastName?.trim() || input.name.trim().split(" ").slice(1).join(" ") || "";
  const fullName = input.name.trim() || `${firstName} ${lastName}`.trim();

  await collection<PatientDoc>("patients").insertOne(
    {
      _id: input.id,
      clinicId: input.clinicId,
      name: fullName,
      nameKey: fullName.toLowerCase(),
      firstName: firstName || null,
      lastName: lastName || null,
      gender: input.gender ?? null,
      phoneE164: input.phoneE164,
      age: input.age,
      language: "en",
      consentAt: input.consentAt,
      consentVersion: input.consentVersion,
      guardianName: input.guardianName,
      deletedAt: null,
      createdAt: input.consentAt,
    },
    mongoOptions(),
  );
}

export async function updatePatientDetails(
  clinicId: string,
  patientId: string,
  details: {
    firstName?: string | null;
    lastName?: string | null;
    gender?: "male" | "female" | "other" | null;
    age?: number | null;
  },
) {
  const update: Record<string, unknown> = {};
  if (details.firstName !== undefined) update.firstName = details.firstName;
  if (details.lastName !== undefined) update.lastName = details.lastName;
  if (details.gender !== undefined) update.gender = details.gender;
  if (details.age !== undefined) update.age = details.age;
  if (Object.keys(update).length === 0) return;

  await collection<PatientDoc>("patients").updateOne(
    { _id: patientId, clinicId, deletedAt: null },
    { $set: update },
    mongoOptions(),
  );
}

export async function searchPatients(clinicId: string, query: string) {
  const text = query.trim();
  const digits = text.replace(/\D/g, "");
  const filters: object[] = [];
  if (text) filters.push({ name: { $regex: escapeRegex(text), $options: "i" } });
  if (digits) filters.push({ phoneE164: { $regex: escapeRegex(digits) } });
  const rows = await collection<PatientDoc>("patients")
    .find(
      { clinicId, deletedAt: null, ...(filters.length > 0 ? { $or: filters } : {}) },
      mongoOptions(),
    )
    .sort({ name: 1 })
    .limit(30)
    .toArray();
  return rows.map(mapPatient);
}

export async function softDeletePatient(clinicId: string, patientId: string, deletedAt: string) {
  // Redact PII on delete so soft-delete is a privacy erase, not only a hide flag.
  await collection<PatientDoc>("patients").updateOne(
    { _id: patientId, clinicId, deletedAt: null },
    {
      $set: {
        deletedAt,
        name: "Deleted patient",
        nameKey: `deleted:${patientId}`,
        firstName: null,
        lastName: null,
        gender: null,
        phoneE164: "",
        age: null,
        guardianName: null,
        recallEveryMonths: null,
        nextRecallDate: null,
      },
    },
    mongoOptions(),
  );
  // Invalidate prescription PDFs tied to this patient.
  await collection("appointments").updateMany(
    { clinicId, patientId },
    { $set: { digitalRx: null } },
    mongoOptions(),
  );
}

/** Hide patients who have no remaining visits and who were last stored before the retention cutoff. */
export async function purgeOrphanPatients(clinicId: string, keepPatientIds: string[], cutoffIso: string) {
  const result = await collection<PatientDoc>("patients").updateMany(
    {
      clinicId,
      deletedAt: null,
      createdAt: { $lt: cutoffIso },
      ...(keepPatientIds.length > 0 ? { _id: { $nin: keepPatientIds } } : {}),
    },
    { $set: { deletedAt: new Date().toISOString() } },
    mongoOptions(),
  );
  return result.modifiedCount;
}

export async function listPatientsByPhone(phone: string) {
  const rows = await collection<PatientDoc>("patients").find({ phoneE164: phone, deletedAt: null }, mongoOptions()).toArray();
  return rows.map(mapPatient);
}

function escapeRegex(value: string) {
  return value.replace(/[.*+?^${}()|[\]\\]/g, "\\$&");
}

/** Periodic check-up recall, switched on by staff for one patient. Null months turns it off. */
export async function setPatientRecall(clinicId: string, patientId: string, months: number | null, nextDate: string | null) {
  await collection<PatientDoc>("patients").updateOne(
    { _id: patientId, clinicId, deletedAt: null },
    { $set: { recallEveryMonths: months, nextRecallDate: nextDate } },
    mongoOptions(),
  );
}

export async function listDueRecalls(clinicId: string, today: string) {
  const rows = await collection<PatientDoc>("patients")
    .find({ clinicId, deletedAt: null, nextRecallDate: { $lte: today, $type: "string" } }, mongoOptions())
    .toArray();
  return rows.map(mapPatient);
}

/** Moves the recall forward. False means another API instance already handled this one. */
export async function advancePatientRecall(patientId: string, fromDate: string, nextDate: string) {
  const result = await collection<PatientDoc>("patients").updateOne(
    { _id: patientId, nextRecallDate: fromDate },
    { $set: { nextRecallDate: nextDate } },
    mongoOptions(),
  );
  return result.modifiedCount > 0;
}

/** A STOP reply covers every patient on the number, since families share one phone. */
export async function setMessagingOptOut(clinicId: string, phone: string, optedOut: boolean) {
  await collection<PatientDoc>("patients").updateMany(
    { clinicId, phoneE164: phone },
    { $set: { messagingOptOutAt: optedOut ? new Date().toISOString() : null } },
    mongoOptions(),
  );
}

export async function hasMessagingOptOut(clinicId: string, phone: string) {
  const row = await collection<PatientDoc>("patients").findOne(
    { clinicId, phoneE164: phone, messagingOptOutAt: { $type: "string" } },
    mongoOptions(),
  );
  return Boolean(row);
}
