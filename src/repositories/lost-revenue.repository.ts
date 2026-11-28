import { collection, mongoOptions } from "../db/database.ts";
import { ACTIVE_STATUSES, type ApptStatus } from "../domain.ts";

type VisitDoc = {
  _id: string;
  clinicId: string;
  doctorId: string;
  patientId: string;
  visitDate: string;
  status: ApptStatus;
  consultationFee?: number | null;
  followUpDate?: string | null;
  followUpStatus?: "pending" | "recalled" | "booked" | "dismissed" | null;
  rescheduledToDate?: string | null;
  noWhatsApp?: boolean;
  deletedAt?: string | null;
};
type PatientDoc = { _id: string; name: string; phoneE164: string; deletedAt: string | null };

export type MissedVisit = {
  id: string;
  doctorId: string;
  patientId: string;
  patientName: string;
  phone: string;
  visitDate: string;
  followUpDate: string | null;
  fee: number | null;
  noWhatsApp: boolean;
};

const CAP = 500;

/** Visits whose patient never came back: follow-ups that passed, and missed visits not moved. */
export async function listMissedVisits(clinicId: string, from: string, to: string) {
  const visits = collection<VisitDoc>("appointments");
  const [followUps, noShows] = await Promise.all([
    visits
      .find({ clinicId, followUpDate: { $gte: from, $lte: to }, followUpStatus: { $in: ["pending", "recalled"] }, deletedAt: null }, mongoOptions())
      .sort({ followUpDate: -1 })
      .limit(CAP)
      .toArray(),
    visits
      .find(
        { clinicId, status: "no_show", visitDate: { $gte: from, $lte: to }, deletedAt: null, $or: [{ rescheduledToDate: { $exists: false } }, { rescheduledToDate: null }] },
        mongoOptions(),
      )
      .sort({ visitDate: -1 })
      .limit(CAP)
      .toArray(),
  ]);
  const patientIds = [...new Set([...followUps, ...noShows].map((row) => row.patientId))];
  if (patientIds.length === 0) return { followUps: [], noShows: [] };

  const [patients, later] = await Promise.all([
    collection<PatientDoc>("patients").find({ _id: { $in: patientIds }, clinicId, deletedAt: null }, mongoOptions()).toArray(),
    // Any visit that happened or is booked: the patient came back (or will).
    visits
      .find({ clinicId, patientId: { $in: patientIds }, status: { $in: ["done", ...ACTIVE_STATUSES] }, deletedAt: null }, mongoOptions())
      .project<{ patientId: string; visitDate: string }>({ patientId: 1, visitDate: 1 })
      .toArray(),
  ]);
  const byId = new Map(patients.map((row) => [row._id, row]));
  const lastVisit = new Map<string, string>();
  for (const row of later) if ((lastVisit.get(row.patientId) ?? "") < row.visitDate) lastVisit.set(row.patientId, row.visitDate);

  const map = (row: VisitDoc): MissedVisit[] => {
    const patient = byId.get(row.patientId);
    if (!patient) return [];
    // Came back after this visit: nothing was lost.
    if ((lastVisit.get(row.patientId) ?? "") > row.visitDate) return [];
    return [
      {
        id: row._id,
        doctorId: row.doctorId,
        patientId: row.patientId,
        patientName: patient.name,
        phone: patient.phoneE164,
        visitDate: row.visitDate,
        followUpDate: row.followUpDate ?? null,
        fee: typeof row.consultationFee === "number" && row.consultationFee > 0 ? row.consultationFee : null,
        noWhatsApp: row.noWhatsApp === true,
      },
    ];
  };
  return { followUps: followUps.flatMap(map), noShows: noShows.flatMap(map) };
}

type RecallDoc = { _id: string; clinicId: string; at: string; by: string };

/** When the owner last asked this patient back from the report, per item ("noshow:<visitId>"). */
export async function listRevenueRecalls(clinicId: string, keys: string[]) {
  if (keys.length === 0) return new Map<string, string>();
  const rows = await collection<RecallDoc>("revenue_recalls")
    .find({ _id: { $in: keys.map((key) => `${clinicId}:${key}`) }, clinicId }, mongoOptions())
    .toArray();
  return new Map(rows.map((row) => [row._id.slice(clinicId.length + 1), row.at]));
}

/** Records a recall; false when one went in the last `withinDays` days (two owners, two taps). */
export async function claimRevenueRecall(clinicId: string, key: string, by: string, now: Date, withinDays: number) {
  const since = new Date(now.getTime() - withinDays * 86_400_000).toISOString();
  const result = await collection<RecallDoc>("revenue_recalls").updateOne(
    { _id: `${clinicId}:${key}`, clinicId, at: { $lt: since } },
    { $set: { at: now.toISOString(), by } },
    mongoOptions(),
  );
  if (result.modifiedCount > 0) return true;
  try {
    await collection<RecallDoc>("revenue_recalls").insertOne({ _id: `${clinicId}:${key}`, clinicId, at: now.toISOString(), by }, mongoOptions());
    return true;
  } catch {
    // Already there and recent.
    return false;
  }
}

/** Gives a claim back when nothing was sent, so the owner can try again. */
export async function releaseRevenueRecall(clinicId: string, key: string) {
  await collection<RecallDoc>("revenue_recalls").deleteOne({ _id: `${clinicId}:${key}`, clinicId }, mongoOptions());
}
