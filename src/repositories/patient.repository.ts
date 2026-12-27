import { stopWaitingMessages, waitingMessageIds } from "./stop-work.repository.ts";
import { ageFromBirthDate } from "../lib/dates.ts";
import type { Filter } from "mongodb";
import { collection, mongoOptions } from "../db/database.ts";
import {
  compactPatientNameKey,
  isMongoDuplicateKey,
  namesLikelySame,
  normalizePatientNameKey,
  patientNameKey,
} from "../lib/patient-name.ts";

export {
  compactPatientNameKey,
  isMongoDuplicateKey,
  namesLikelySame,
  normalizePatientNameKey,
  patientNameKey,
};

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
  address?: string | null;
  guardianName: string | null;
  /** YYYY-MM-DD when the desk entered it; age is then worked out from it every time. */
  birthDate: string | null;
  recallEveryMonths: number | null;
  nextRecallDate: string | null;
  medical: PatientMedical;
};

/** What the doctor must know before treating: allergies first, long-term conditions, blood group. */
export type PatientMedical = {
  allergies: string[];
  conditions: string[];
  bloodGroup: string | null;
  note: string | null;
  updatedAt: string | null;
  updatedByName: string | null;
};

export const EMPTY_MEDICAL: PatientMedical = { allergies: [], conditions: [], bloodGroup: null, note: null, updatedAt: null, updatedByName: null };

export type PatientDoc = {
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
  address?: string | null;
  guardianName: string | null;
  birthDate?: string | null;
  deletedAt: string | null;
  createdAt: string;
  recallEveryMonths?: number | null;
  nextRecallDate?: string | null;
  messagingOptOutAt?: string | null;
  medical?: Partial<PatientMedical> | null;
};

export function mapPatient(row: PatientDoc): PatientRecord {
  return {
    id: row._id,
    clinicId: row.clinicId,
    name: row.name,
    firstName: row.firstName ?? null,
    lastName: row.lastName ?? null,
    gender: row.gender ?? null,
    phoneE164: row.phoneE164,
    // A birth date keeps the age current; otherwise the age as typed.
    age: ageFromBirthDate(row.birthDate) ?? row.age,
    language: row.language,
    consentAt: row.consentAt,
    consentVersion: row.consentVersion,
    address: row.address ?? null,
    guardianName: row.guardianName,
    birthDate: row.birthDate ?? null,
    recallEveryMonths: row.recallEveryMonths ?? null,
    nextRecallDate: row.nextRecallDate ?? null,
    medical: { ...EMPTY_MEDICAL, ...(row.medical ?? {}) },
  };
}

export async function setPatientMedical(clinicId: string, patientId: string, medical: PatientMedical) {
  const result = await collection<PatientDoc>("patients").updateOne(
    { _id: patientId, clinicId, deletedAt: null },
    { $set: { medical } },
    mongoOptions(),
  );
  return result.matchedCount > 0;
}

/** A phone-wide consent change can be attributed only when a single record has used the full number. */
export async function singleConsentSubject(clinicId: string, phone: string) {
  const rows = await collection<PatientDoc>("patients")
    .find({ clinicId, phoneE164: phone }, { projection: { _id: 1, deletedAt: 1 }, ...mongoOptions() })
    .limit(2).toArray();
  return rows.length === 1 && !rows[0].deletedAt ? rows[0]._id : null;
}

export async function findPatientsByPhone(clinicId: string, phone: string) {
  const rows = await collection<PatientDoc>("patients")
    .find({ clinicId, phoneE164: phone, deletedAt: null }, mongoOptions())
    .toArray();
  return rows.map(mapPatient);
}

export async function findPatientByPhoneAndName(clinicId: string, phone: string, name: string) {
  const row = await collection<PatientDoc>("patients").findOne(
    { clinicId, phoneE164: phone, nameKey: patientNameKey(name), deletedAt: null },
    mongoOptions(),
  );
  return row ? mapPatient(row) : undefined;
}

/**
 * Same person typed slightly differently ("Dr. Ravi" vs "ravi kumar") on a shared number.
 * Prefers an exact compact match. If several people look "likely" the same, returns undefined
 * so the desk must pick — never merge siblings by guessing.
 */
export async function findLikelyPatientOnPhone(clinicId: string, phone: string, name: string) {
  const onPhone = await findPatientsByPhone(clinicId, phone);
  const key = compactPatientNameKey(name);
  if (!key) return undefined;
  const exact = onPhone.filter((patient) => compactPatientNameKey(patient.name) === key);
  if (exact.length === 1) return exact[0];
  if (exact.length > 1) return undefined;
  const likely = onPhone.filter((patient) => namesLikelySame(patient.name, name));
  if (likely.length === 1) return likely[0];
  return undefined;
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
  address?: string | null;
  guardianName: string | null;
  birthDate?: string | null;
  consentAt: string;
  consentVersion: string;
}) {
  const firstName = input.firstName?.trim() || input.name.trim().split(" ")[0] || "";
  const lastName = input.lastName?.trim() || input.name.trim().split(" ").slice(1).join(" ") || "";
  const fullName = (input.name.trim() || `${firstName} ${lastName}`.trim()).replace(/\s+/g, " ");

  await collection<PatientDoc>("patients").insertOne(
    {
      _id: input.id,
      clinicId: input.clinicId,
      name: fullName,
      nameKey: patientNameKey(fullName),
      firstName: firstName || null,
      lastName: lastName || null,
      gender: input.gender ?? null,
      phoneE164: input.phoneE164,
      age: input.age,
      language: "en",
      consentAt: input.consentAt,
      consentVersion: input.consentVersion,
      address: input.address?.trim() || null,
      guardianName: input.guardianName,
      birthDate: input.birthDate ?? null,
      deletedAt: null,
      createdAt: input.consentAt,
    },
    mongoOptions(),
  );
}

/**
 * Insert a patient, or if another request already created the same clinic+phone+nameKey, return that row.
 * Prevents duplicate-key crashes under concurrent desk submits.
 */
export async function insertPatientOrFindExisting(input: Parameters<typeof insertPatient>[0]) {
  try {
    await insertPatient(input);
    const created = await findPatient(input.clinicId, input.id);
    if (!created) throw new Error("Patient insert succeeded but row missing");
    return { patient: created, created: true as const };
  } catch (err) {
    if (!isMongoDuplicateKey(err)) throw err;
    const existing =
      (await findPatientByPhoneAndName(input.clinicId, input.phoneE164, input.name)) ??
      (await findLikelyPatientOnPhone(input.clinicId, input.phoneE164, input.name));
    if (!existing) throw err;
    return { patient: existing, created: false as const };
  }
}

export async function updatePatientDetails(
  clinicId: string,
  patientId: string,
  details: {
    firstName?: string | null;
    lastName?: string | null;
    gender?: "male" | "female" | "other" | null;
    age?: number | null;
    address?: string | null;
    guardianName?: string | null;
    birthDate?: string | null;
  },
) {
  const update: Record<string, unknown> = {};
  if (details.address !== undefined) update.address = details.address?.trim() || null;
  if (details.birthDate !== undefined) update.birthDate = details.birthDate;
  if (details.guardianName !== undefined) update.guardianName = details.guardianName;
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

/** The search box: a name, part of a name, or a phone number (with or without the country code). */
export function patientSearchFilter(clinicId: string, query: string) {
  const text = query.trim();
  let digits = text.replace(/\D/g, "");
  // Drop a leading country code so "919876…" and "9876…" both match the national tail.
  if (digits.length > 10) digits = digits.slice(-10);
  if (digits.length === 12 && digits.startsWith("91")) digits = digits.slice(2);
  const filters: object[] = [];
  const phoneLike = /^\+?\d[\d\s-]*$/.test(text);
  const namePart = text.replace(/[\d+\-\s]/g, " ").trim();
  // A short number ("12") is too little to match a phone; search names with it instead of listing everyone.
  if (text && (!phoneLike || digits.length < 4)) {
    const nameQuery = namePart || text;
    filters.push({ nameKey: { $regex: escapeRegex(nameQuery.toLowerCase()), $options: "i" } });
    filters.push({ name: { $regex: escapeRegex(nameQuery), $options: "i" } });
  }
  // 4–9 digits: contain match so typing a prefix still finds the number; 10 digits: exact tail.
  if (digits.length >= 10) {
    filters.push({ phoneE164: { $regex: `${escapeRegex(digits)}$` } });
  } else if (digits.length >= 4) {
    filters.push({ phoneE164: { $regex: escapeRegex(digits) } });
  }
  return { clinicId, deletedAt: null, ...(filters.length > 0 ? { $or: filters } : {}) };
}

export async function searchPatients(clinicId: string, query: string) {
  const rows = await collection<PatientDoc>("patients")
    .find(patientSearchFilter(clinicId, query), mongoOptions())
    .sort({ name: 1 })
    .limit(40)
    .toArray();
  return rows.map(mapPatient);
}

export type PatientSort = "name-asc" | "name-desc" | "age-asc" | "age-desc" | "recent";
export type PatientGenderFilter = "all" | "male" | "female" | "other";

const PATIENT_SORTS: Record<PatientSort, Record<string, 1 | -1>> = {
  "name-asc": { name: 1, _id: 1 },
  "name-desc": { name: -1, _id: 1 },
  "age-asc": { age: 1, name: 1, _id: 1 },
  "age-desc": { age: -1, name: 1, _id: 1 },
  recent: { createdAt: -1, _id: 1 },
};

/**
 * One page of the clinic's patients, filtered and sorted in the database, with the total and the
 * gender counts for the whole search (not just the page), so the list scales to any clinic size.
 */
export async function pagePatients(
  clinicId: string,
  input: { query: string; gender: PatientGenderFilter; sort: PatientSort; page: number; pageSize: number },
) {
  const searched = patientSearchFilter(clinicId, input.query);
  const genderFilter =
    input.gender === "all"
      ? {}
      : input.gender === "other"
        ? { gender: { $nin: ["male", "female"] as Array<"male" | "female"> } }
        : { gender: input.gender };
  const filter = { ...searched, ...genderFilter } as Filter<PatientDoc>;
  const [rows, total, genders] = await Promise.all([
    collection<PatientDoc>("patients")
      .find(filter, mongoOptions())
      .sort(PATIENT_SORTS[input.sort])
      .skip((input.page - 1) * input.pageSize)
      .limit(input.pageSize)
      .toArray(),
    collection<PatientDoc>("patients").countDocuments(filter, mongoOptions()),
    collection<PatientDoc>("patients")
      .aggregate<{ _id: string | null; count: number }>([{ $match: searched }, { $group: { _id: "$gender", count: { $sum: 1 } } }], mongoOptions())
      .toArray(),
  ]);
  const count = (gender: string) => genders.find((row) => row._id === gender)?.count ?? 0;
  const all = genders.reduce((sum, row) => sum + row.count, 0);
  return {
    rows: rows.map(mapPatient),
    total,
    counts: { total: all, male: count("male"), female: count("female"), other: all - count("male") - count("female") },
  };
}

export async function softDeletePatient(clinicId: string, patientId: string, deletedAt: string) {
  const patient = await collection<PatientDoc>("patients").findOne({ _id: patientId, clinicId, deletedAt: null }, mongoOptions());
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
        address: null,
        guardianName: null,
        recallEveryMonths: null,
        nextRecallDate: null,
      },
    },
    mongoOptions(),
  );
  // Whatever still waits to be sent to them stops here, and leaves Redis (the phone number is on the
  // queued row). Only theirs: a family member on the same number still gets their own.
  const visits = await collection("appointments").find({ clinicId, patientId }, { projection: { _id: 1 }, ...mongoOptions() }).toArray();
  const theirs: Array<Record<string, unknown>> = [{ appointmentId: { $in: visits.map((row) => String(row._id)) } }];
  // A recall carries no visit, only the number and the name.
  if (patient?.phoneE164 && patient.name) theirs.push({ appointmentId: null, to: patient.phoneE164, $or: [{ templateFullParams: patient.name }, { templateParams: patient.name }] });
  const waiting = await waitingMessageIds({ clinicId, $or: theirs });
  await stopWaitingMessages({ _id: { $in: waiting } }, "the patient was deleted");
  await collection("messages").updateMany({ _id: { $in: waiting } } as never, { $set: { to: null } }, mongoOptions());
  // Invalidate prescription PDFs and typed lab results tied to this patient.
  await collection("appointments").updateMany(
    { clinicId, patientId },
    { $set: { digitalRx: null, rxAddress: null }, $unset: { labResults: "" } },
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
    { $set: { deletedAt: new Date().toISOString(), address: null } },
    mongoOptions(),
  );
  return result.modifiedCount;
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
