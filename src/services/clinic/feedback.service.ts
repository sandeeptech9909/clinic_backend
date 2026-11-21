import { canRunDesk, planLimitsFor, type StaffRecord } from "../../domain.ts";
import { clinicOf } from "../../lib/access.ts";
import { AppError } from "../../lib/errors.ts";
import { findClinicById } from "../../repositories/clinic.repository.ts";
import { listFeedback, markFeedbackFollowedUp, type FeedbackRecord } from "../../repositories/feedback.repository.ts";

const round1 = (value: number) => Math.round(value * 10) / 10;

function summarize(rows: FeedbackRecord[]) {
  const average = rows.length ? round1(rows.reduce((sum, row) => sum + row.rating, 0) / rows.length) : null;
  const happy = rows.filter((row) => row.rating >= 4).length;
  const byDoctor = new Map<string, { doctorId: string | null; doctorName: string; count: number; total: number; unhappy: number }>();
  for (const row of rows) {
    const key = row.doctorId ?? "none";
    const entry = byDoctor.get(key) ?? { doctorId: row.doctorId, doctorName: row.doctorName ?? "No visit found", count: 0, total: 0, unhappy: 0 };
    entry.count += 1;
    entry.total += row.rating;
    if (row.rating <= 3) entry.unhappy += 1;
    byDoctor.set(key, entry);
  }
  return {
    count: rows.length,
    average,
    happyPercent: rows.length ? Math.round((happy / rows.length) * 100) : null,
    /** Unhappy ratings nobody has followed up yet. */
    toFollowUp: rows.filter((row) => row.rating <= 3 && !row.followedUpAt).length,
    byDoctor: [...byDoctor.values()]
      .map((entry) => ({ doctorId: entry.doctorId, doctorName: entry.doctorName, count: entry.count, average: round1(entry.total / entry.count), unhappy: entry.unhappy }))
      .sort((a, b) => b.count - a.count),
  };
}

async function allowed(staff: StaffRecord) {
  if (!canRunDesk(staff) && staff.role !== "doctor") throw new AppError(403, "You cannot see patient feedback");
  const clinic = await findClinicById(clinicOf(staff));
  if (!clinic) throw new AppError(404, "Clinic not found");
  if (!planLimitsFor(clinic).allowGoogleReview) throw new AppError(403, "Patient feedback is part of the Pro and Enterprise plans.");
  return clinic;
}

export function createFeedbackService() {
  return {
    /**
     * Ratings from the last `days` days, with the average, the share of happy patients and each
     * doctor's numbers. A doctor sees only their own patients' feedback.
     */
    async list(staff: StaffRecord, days: number) {
      const clinic = await allowed(staff);
      const span = Math.min(365, Math.max(1, Math.floor(days)));
      const from = new Date(Date.now() - span * 86_400_000).toISOString();
      let rows = await listFeedback(clinic.id, from, new Date().toISOString());
      if (staff.role === "doctor" && !canRunDesk(staff)) rows = rows.filter((row) => row.doctorId === staff.doctorId);
      return { days: span, summary: summarize(rows), items: rows.slice(0, 300) };
    },

    /** The desk called the patient back (or undoes it). */
    async followUp(staff: StaffRecord, id: string, done: boolean) {
      await allowed(staff);
      if (!canRunDesk(staff)) throw new AppError(403, "The owner or reception marks feedback as followed up");
      if (!(await markFeedbackFollowedUp(clinicOf(staff), id, staff.name, done))) throw new AppError(404, "Feedback not found");
      return { ok: true as const };
    },
  };
}
