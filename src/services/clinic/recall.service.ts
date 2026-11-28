import { ACTIVE_STATUSES, type ApptStatus, type StaffRecord } from "../../domain.ts";
import { collection, mongoOptions } from "../../db/database.ts";
import { clinicOf } from "../../lib/access.ts";
import { addDays, getClinicToday } from "../../lib/dates.ts";
import { AppError } from "../../lib/errors.ts";
import { hasPermission } from "../../lib/permissions.ts";
import { findClinicById } from "../../repositories/clinic.repository.ts";
import { RECALL_KINDS, listDoseAnswers, listRecalls, type RecallKind } from "../../repositories/recall.repository.ts";

/** A visit booked within this many days of a recall counts as the recall working. */
export const CAME_BACK_WITHIN_DAYS = 21;
const PERIODS = [30, 60, 90] as const;

/** Conditions that need regular check-ups; a patient with one who has not come in a while is at risk. */
const CHRONIC = /diabet|sugar|madhumeh|\bbp\b|hypertens|blood pressure|thyroid|asthma|copd|kidney|ckd|heart|cardiac|epilep|arthrit/i;
const CHRONIC_OVERDUE_DAYS = 60;

type VisitRow = { _id: string; patientId: string; visitDate: string; createdAt: string; status: ApptStatus; consultationFee?: number | null };
type PatientRow = { _id: string; name: string; phoneE164: string; medical?: { conditions?: string[] } };

const daysBetween = (from: string, to: string) => Math.round((Date.parse(`${to.slice(0, 10)}T00:00:00Z`) - Date.parse(`${from.slice(0, 10)}T00:00:00Z`)) / 86_400_000);

/**
 * The recall engine's report: every message that asked a patient back, who came back within three
 * weeks and what those visits were worth, how patients answer their medicine reminders, and the
 * patients most likely to drop off (a chronic condition and no visit for two months, missed visits,
 * missed doses), so the desk can call them first. No AI: plain rules on the clinic's own records.
 */
export function createRecallService() {
  return {
    async report(staff: StaffRecord, days: number) {
      const clinicId = clinicOf(staff);
      if (staff.role !== "owner" && !hasPermission(staff, "reports")) throw new AppError(403, "The clinic owner has not given you access to this");
      if (!(PERIODS as readonly number[]).includes(days)) throw new AppError(400, "Choose 30, 60 or 90 days");
      const clinic = await findClinicById(clinicId);
      if (!clinic) throw new AppError(404, "Clinic not found");
      const today = getClinicToday(clinic.timezone || "Asia/Kolkata");
      const fromIso = `${addDays(today, -days + 1)}T00:00:00.000Z`;
      const recalls = await listRecalls(clinicId, fromIso, new Date().toISOString());

      const patientIds = [...new Set(recalls.map((row) => row.patientId).filter((id): id is string => Boolean(id)))];
      const visits = patientIds.length
        ? await collection<VisitRow>("appointments")
            .find({ clinicId, patientId: { $in: patientIds }, createdAt: { $gte: fromIso }, status: { $in: ["done", ...ACTIVE_STATUSES] }, deletedAt: null } as never, mongoOptions())
            .project<VisitRow>({ patientId: 1, visitDate: 1, createdAt: 1, status: 1, consultationFee: 1 })
            .toArray()
        : [];
      const byPatient = new Map<string, VisitRow[]>();
      for (const visit of visits) byPatient.set(visit.patientId, [...(byPatient.get(visit.patientId) ?? []), visit]);
      for (const list of byPatient.values()) list.sort((a, b) => a.createdAt.localeCompare(b.createdAt));

      // Oldest recall first, so a visit counts once, for the message that came just before it.
      const used = new Set<string>();
      const recovered: Array<{ kind: RecallKind; patientId: string; sentAt: string; visitId: string; visitDate: string; fee: number; status: ApptStatus }> = [];
      for (const recall of [...recalls].sort((a, b) => a.sentAt.localeCompare(b.sentAt))) {
        if (!recall.patientId) continue;
        const visit = (byPatient.get(recall.patientId) ?? []).find(
          (row) => !used.has(row._id) && row.createdAt > recall.sentAt && daysBetween(recall.sentAt, row.visitDate) <= CAME_BACK_WITHIN_DAYS,
        );
        if (!visit) continue;
        used.add(visit._id);
        recovered.push({ kind: recall.kind, patientId: recall.patientId, sentAt: recall.sentAt, visitId: visit._id, visitDate: visit.visitDate, fee: Math.max(0, visit.consultationFee ?? 0), status: visit.status });
      }

      const kinds = RECALL_KINDS.map((kind) => {
        const sent = recalls.filter((row) => row.kind === kind).length;
        const back = recovered.filter((row) => row.kind === kind);
        return { kind, sent, cameBack: back.length, value: back.reduce((total, row) => total + row.fee, 0) };
      }).filter((row) => row.sent > 0);

      // Names for the lists.
      const people = new Map<string, PatientRow>();
      const loadPeople = async (ids: string[]) => {
        const missing = ids.filter((id) => !people.has(id));
        if (!missing.length) return;
        const rows = await collection<PatientRow>("patients").find({ _id: { $in: missing }, clinicId, deletedAt: null } as never, mongoOptions()).toArray();
        for (const row of rows) people.set(row._id, row);
      };

      // Medicine reminders answered.
      const answers = await listDoseAnswers(clinicId, { since: fromIso });
      const adherence = { answered: answers.length, taken: answers.filter((row) => row.taken).length };

      // Who is likely to drop off.
      const risk = new Map<string, { score: number; reasons: string[] }>();
      const add = (patientId: string, score: number, reason: string) => {
        const row = risk.get(patientId) ?? { score: 0, reasons: [] };
        row.score += score;
        row.reasons.push(reason);
        risk.set(patientId, row);
      };
      const chronic = await collection<PatientRow>("patients")
        .find({ clinicId, deletedAt: null, "medical.conditions.0": { $exists: true } } as never, mongoOptions())
        .limit(3000)
        .toArray();
      const chronicIds = chronic.filter((row) => (row.medical?.conditions ?? []).some((name) => CHRONIC.test(name))).map((row) => row._id);
      if (chronicIds.length) {
        const history = await collection<VisitRow>("appointments")
          .find({ clinicId, patientId: { $in: chronicIds }, status: { $in: ["done", ...ACTIVE_STATUSES] }, deletedAt: null } as never, mongoOptions())
          .project<VisitRow>({ patientId: 1, visitDate: 1, status: 1 })
          .toArray();
        const last = new Map<string, VisitRow>();
        for (const row of history) if ((last.get(row.patientId)?.visitDate ?? "") < row.visitDate) last.set(row.patientId, row);
        for (const patient of chronic.filter((row) => chronicIds.includes(row._id))) {
          const latest = last.get(patient._id);
          if (!latest || ACTIVE_STATUSES.includes(latest.status)) continue;
          const gap = daysBetween(latest.visitDate, today);
          if (gap >= CHRONIC_OVERDUE_DAYS) {
            people.set(patient._id, patient);
            add(patient._id, Math.min(6, Math.floor(gap / 30)), `${(patient.medical?.conditions ?? []).find((name) => CHRONIC.test(name))}, no visit for ${gap} days`);
          }
        }
      }
      const noShows = await collection<VisitRow>("appointments")
        .find({ clinicId, status: "no_show", visitDate: { $gte: addDays(today, -90) }, deletedAt: null } as never, mongoOptions())
        .project<VisitRow>({ patientId: 1, visitDate: 1 })
        .toArray();
      const missedCount = new Map<string, number>();
      for (const row of noShows) missedCount.set(row.patientId, (missedCount.get(row.patientId) ?? 0) + 1);
      for (const [patientId, count] of missedCount) if (count >= 2) add(patientId, count * 2, `${count} missed visits in 90 days`);
      const perPatient = new Map<string, { taken: number; total: number }>();
      for (const row of await listDoseAnswers(clinicId, { since: `${addDays(today, -14)}T00:00:00.000Z` })) {
        const slot = perPatient.get(row.patientId) ?? { taken: 0, total: 0 };
        slot.total += 1;
        if (row.taken) slot.taken += 1;
        perPatient.set(row.patientId, slot);
      }
      for (const [patientId, slot] of perPatient) {
        if (slot.total >= 3 && slot.taken / slot.total < 0.5) add(patientId, 3, `took ${slot.taken} of ${slot.total} doses in 14 days`);
      }
      // Someone already booked again is not at risk.
      const atRiskIds = [...risk.keys()];
      const upcoming = atRiskIds.length
        ? new Set(
            (
              await collection<VisitRow>("appointments")
                .find({ clinicId, patientId: { $in: atRiskIds }, visitDate: { $gte: today }, status: { $in: ACTIVE_STATUSES }, deletedAt: null } as never, mongoOptions())
                .project<VisitRow>({ patientId: 1 })
                .toArray()
            ).map((row) => row.patientId),
          )
        : new Set<string>();
      await loadPeople([...atRiskIds, ...recovered.map((row) => row.patientId)]);

      const atRisk = [...risk.entries()]
        .filter(([patientId]) => !upcoming.has(patientId) && people.has(patientId))
        .sort((a, b) => b[1].score - a[1].score)
        .slice(0, 50)
        .map(([patientId, row]) => ({ patientId, name: people.get(patientId)!.name, phone: people.get(patientId)!.phoneE164, score: row.score, reasons: row.reasons }));

      return {
        days,
        from: fromIso.slice(0, 10),
        to: today,
        sent: recalls.length,
        cameBack: recovered.length,
        value: recovered.reduce((total, row) => total + row.fee, 0),
        kinds,
        adherence,
        recovered: recovered
          .sort((a, b) => b.visitDate.localeCompare(a.visitDate))
          .slice(0, 50)
          .map((row) => ({ ...row, name: people.get(row.patientId)?.name ?? "Patient" })),
        atRisk,
      };
    },
  };
}
