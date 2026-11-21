import { randomUUID } from "node:crypto";
import { collection, mongoOptions } from "../db/database.ts";

/** What a patient said about a visit: the rating buttons (or a typed 1 to 5), and an optional note. */
export type FeedbackRecord = {
  id: string;
  clinicId: string;
  appointmentId: string | null;
  patientId: string | null;
  patientName: string;
  doctorId: string | null;
  doctorName: string | null;
  visitDate: string | null;
  /** Last four digits only: the list is for the team, the full number stays in the patient record. */
  phoneLast4: string;
  /** 1 to 5. Excellent 5, Good 4, Not happy 2. */
  rating: number;
  comment: string | null;
  followedUpAt: string | null;
  followedUpBy: string | null;
  createdAt: string;
  updatedAt: string;
};

type FeedbackDoc = Omit<FeedbackRecord, "id"> & { _id: string };
const toRecord = ({ _id, ...rest }: FeedbackDoc): FeedbackRecord => ({ id: _id, ...rest });

type VisitDoc = { _id: string; clinicId: string; patientId: string; doctorId: string; visitDate: string; status: string; deletedAt?: string | null };
type PatientDoc = { _id: string; clinicId: string; name: string; phoneE164: string; deletedAt?: string | null };
type DoctorDoc = { _id: string; name: string };

/**
 * Saves a rating against the patient's latest finished visit (one rating per visit: a second tap
 * changes it). Without a recent visit it is kept on its own, by phone.
 */
export async function recordFeedback(input: { clinicId: string; phoneE164: string; rating: number; today: string }) {
  const patients = await collection<PatientDoc>("patients")
    .find({ clinicId: input.clinicId, phoneE164: input.phoneE164, deletedAt: null }, mongoOptions())
    .toArray();
  const visit = patients.length
    ? await collection<VisitDoc>("appointments").findOne(
        { clinicId: input.clinicId, patientId: { $in: patients.map((row) => row._id) }, status: "done", visitDate: { $lte: input.today }, deletedAt: null } as never,
        { sort: { visitDate: -1, updatedAt: -1 }, ...mongoOptions() },
      )
    : null;
  const patient = (visit && patients.find((row) => row._id === visit.patientId)) ?? patients[0] ?? null;
  const doctor = visit ? await collection<DoctorDoc>("doctors").findOne({ _id: visit.doctorId }, mongoOptions()) : null;
  const now = new Date().toISOString();
  const rating = Math.min(5, Math.max(1, Math.round(input.rating)));
  const existing = visit ? await collection<FeedbackDoc>("feedback").findOne({ clinicId: input.clinicId, appointmentId: visit._id }, mongoOptions()) : null;
  if (existing) {
    await collection<FeedbackDoc>("feedback").updateOne({ _id: existing._id }, { $set: { rating, updatedAt: now } }, mongoOptions());
    return toRecord({ ...existing, rating, updatedAt: now });
  }
  const doc: FeedbackDoc = {
    _id: randomUUID(),
    clinicId: input.clinicId,
    appointmentId: visit?._id ?? null,
    patientId: patient?._id ?? null,
    patientName: patient?.name ?? "A patient",
    doctorId: visit?.doctorId ?? null,
    doctorName: doctor?.name ?? null,
    visitDate: visit?.visitDate ?? null,
    phoneLast4: input.phoneE164.replace(/\D/g, "").slice(-4),
    rating,
    comment: null,
    followedUpAt: null,
    followedUpBy: null,
    createdAt: now,
    updatedAt: now,
  };
  await collection<FeedbackDoc>("feedback").insertOne(doc, mongoOptions());
  return toRecord(doc);
}

export async function setFeedbackComment(clinicId: string, id: string, comment: string) {
  await collection<FeedbackDoc>("feedback").updateOne(
    { _id: id, clinicId },
    { $set: { comment: comment.trim().slice(0, 1000), updatedAt: new Date().toISOString() } },
    mongoOptions(),
  );
  const row = await collection<FeedbackDoc>("feedback").findOne({ _id: id, clinicId }, mongoOptions());
  return row ? toRecord(row) : null;
}

export async function markFeedbackFollowedUp(clinicId: string, id: string, by: string, done: boolean) {
  const result = await collection<FeedbackDoc>("feedback").updateOne(
    { _id: id, clinicId },
    { $set: done ? { followedUpAt: new Date().toISOString(), followedUpBy: by } : { followedUpAt: null, followedUpBy: null } },
    mongoOptions(),
  );
  return result.matchedCount > 0;
}

/** Feedback created between two dates (inclusive, clinic days as ISO dates), newest first. */
export async function listFeedback(clinicId: string, fromIso: string, toIso: string) {
  const rows = await collection<FeedbackDoc>("feedback")
    .find({ clinicId, createdAt: { $gte: fromIso, $lte: toIso } }, mongoOptions())
    .sort({ createdAt: -1 })
    .limit(1000)
    .toArray();
  return rows.map(toRecord);
}
