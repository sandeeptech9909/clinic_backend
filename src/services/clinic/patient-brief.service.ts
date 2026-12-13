import type { StaffRecord } from "../../domain.ts";
import { clinicOf } from "../../lib/access.ts";
import { pregnancyFrom, vaccinePlan } from "../../lib/care-schedules.ts";
import { effectiveCareTools } from "../../lib/care-tools.ts";
import { addDays, formatClinicDate, getClinicToday } from "../../lib/dates.ts";
import { AppError } from "../../lib/errors.ts";
import { longestCourseDays } from "../../lib/rx-link.ts";
import { listMedicalVisits } from "../../repositories/appointment.repository.ts";
import { findPatientCare } from "../../repositories/care.repository.ts";
import { findClinicById } from "../../repositories/clinic.repository.ts";
import { findPatient } from "../../repositories/patient.repository.ts";
import { recordPatientView } from "./patient-privacy.service.ts";
import { listDoseAnswers } from "../../repositories/recall.repository.ts";
import { listLabReports } from "../../repositories/lab-report.repository.ts";
import { LAB_TREND_TESTS, labNumber, labTrendKey, type LabTrendKey } from "../../lib/lab-trends.ts";

type Point = { at: string; value: number; value2: number | null; source: "visit" | "home" };
type TrendKind = "bp" | "sugar" | "weight" | "pulse";

const TREND_POINTS = 8;
const LAST_VISITS = 3;

/** Up, down or steady: the latest against the average of the few before it (5% either way). */
function direction(points: Point[]): "up" | "down" | "steady" | null {
  if (points.length < 2) return null;
  const latest = points.at(-1)!.value;
  const before = points.slice(-4, -1);
  const average = before.reduce((total, point) => total + point.value, 0) / before.length;
  if (!average) return null;
  const change = (latest - average) / average;
  return change > 0.05 ? "up" : change < -0.05 ? "down" : "steady";
}

function isHigh(kind: TrendKind, point: Point, label?: string | null) {
  if (kind === "bp") return point.value >= 140 || (point.value2 ?? 0) >= 90;
  if (kind === "sugar") return point.value >= (label === "fasting" ? 126 : 200) || point.value < 70;
  if (kind === "pulse") return point.value > 100 || point.value < 50;
  return false;
}

/**
 * Thirty seconds before the patient sits down: allergies and conditions, the last few visits,
 * medicines still running, how BP, sugar, weight and pulse have moved (clinic and home readings
 * together), and anything due (a vaccine, a pregnancy scan). Same access as the full history.
 */
export function createPatientBriefService() {
  return {
    async brief(staff: StaffRecord, patientId: string, currentVisitId?: string | null) {
      if (staff.role !== "owner" && staff.role !== "receptionist" && staff.role !== "doctor") {
        throw new AppError(403, "Sign in to the clinic desk to do that");
      }
      const clinicId = clinicOf(staff);
      const [clinic, patient] = await Promise.all([findClinicById(clinicId), findPatient(clinicId, patientId)]);
      if (!clinic || !patient) throw new AppError(404, "Patient not found");
      await recordPatientView(staff, patient.id);
      const today = getClinicToday(clinic.timezone || "Asia/Kolkata");
      const label = (value: string) => formatClinicDate(value, clinic.dateFormat, { monthStyle: "short" });
      const [visits, care] = await Promise.all([listMedicalVisits(clinicId, patient.id, 40), findPatientCare(clinicId, patient.id)]);
      const past = visits.filter((visit) => visit.id !== currentVisitId && visit.status === "done");

      const lastVisits = past.slice(0, LAST_VISITS).map((visit) => ({
        id: visit.id,
        date: visit.visitDate,
        doctorName: visit.doctorName || null,
        complaints: visit.rx?.complaints?.trim() || null,
        diagnosis: visit.rx?.diagnosis?.trim() || null,
        medicines: (visit.rx?.medicines ?? []).map((med) => med.medicineName.trim()).filter(Boolean).slice(0, 8),
      }));

      // A course that started on the visit day and has days left today.
      const currentMeds: Array<{ name: string; dose: string | null; until: string; since: string; doctorName: string | null }> = [];
      const seenMeds = new Set<string>();
      for (const visit of past) {
        for (const med of visit.rx?.medicines ?? []) {
          const name = med.medicineName.trim();
          const days = med.days ?? longestCourseDays([med.duration]);
          if (!name || !days) continue;
          const until = addDays(visit.visitDate, days - 1);
          if (until < today || seenMeds.has(name.toLowerCase())) continue;
          seenMeds.add(name.toLowerCase());
          currentMeds.push({ name, dose: med.pattern || med.dosage.trim() || null, until, since: visit.visitDate, doctorName: visit.doctorName || null });
        }
      }

      // Oldest first; clinic vitals and home readings on one line.
      const series: Record<TrendKind, Array<Point & { label?: string | null }>> = { bp: [], sugar: [], weight: [], pulse: [] };
      for (const visit of [...visits].reverse()) {
        const vitals = visit.vitals;
        if (!vitals) continue;
        const at = visit.visitDate;
        if (vitals.bpSystolic) series.bp.push({ at, value: vitals.bpSystolic, value2: vitals.bpDiastolic ?? null, source: "visit" });
        if (vitals.weightKg) series.weight.push({ at, value: vitals.weightKg, value2: null, source: "visit" });
        if (vitals.pulse) series.pulse.push({ at, value: vitals.pulse, value2: null, source: "visit" });
      }
      for (const reading of care.readings) {
        if (reading.kind !== "bp" && reading.kind !== "sugar" && reading.kind !== "weight") continue;
        series[reading.kind].push({ at: reading.at.slice(0, 10), value: reading.value, value2: reading.value2, source: "home", label: reading.label });
      }
      const trends = (Object.keys(series) as TrendKind[])
        .map((kind) => {
          const points = series[kind].sort((a, b) => a.at.localeCompare(b.at)).slice(-TREND_POINTS);
          const latest = points.at(-1);
          if (!latest) return null;
          return {
            kind,
            latest: kind === "bp" ? `${latest.value}/${latest.value2 ?? "—"}` : String(latest.value),
            unit: kind === "bp" ? "mmHg" : kind === "sugar" ? "mg/dL" : kind === "weight" ? "kg" : "bpm",
            at: latest.at,
            source: latest.source,
            high: isHigh(kind, latest, latest.label),
            direction: direction(points),
            points: points.map(({ at, value, value2 }) => ({ at, value, value2 })),
          };
        })
        .filter((row): row is NonNullable<typeof row> => row !== null);

      const due: string[] = [];
      const tools = effectiveCareTools(clinic);
      if (care.child && tools.includes("child")) {
        const next = vaccinePlan(care.child.dob, care.child.given, today).filter((row) => row.status !== "given" && row.dueOn <= addDays(today, 14));
        if (next.length) due.push(`Vaccines due: ${next.slice(0, 3).map((row) => `${row.name} (${label(row.dueOn)})`).join(", ")}`);
      }
      if (care.pregnancy && !care.pregnancy.closedOn && tools.includes("pregnancy")) {
        const plan = pregnancyFrom(care.pregnancy.lmp, today, care.pregnancy.scansDone);
        const scan = plan.scans.find((row) => row.status === "now");
        due.push(`Pregnancy: week ${plan.weeks}, due ${label(plan.edd)}${scan ? `. ${scan.name} due now` : ""}`);
      }
      const missedFollowUp = past.find((visit) => visit.rx?.followUpDays && addDays(visit.visitDate, visit.rx.followUpDays) < addDays(today, -3));
      if (missedFollowUp && past[0]?.id === missedFollowUp.id) {
        due.push(`Follow-up was due ${label(addDays(missedFollowUp.visitDate, missedFollowUp.rx!.followUpDays!))}, came late`);
      }

      const labReports = (await listLabReports(clinicId, patient.id)).filter((report) => report.status === "read");
      // Key lab values across every read report, oldest first: HbA1c, creatinine, lipids, fasting
      // sugar, TSH, haemoglobin. One value per test per report date; a changed unit starts no line.
      const labSeries = new Map<LabTrendKey, Array<{ at: string; value: number; raw: string; unit: string | null; flag: string }>>();
      for (const report of labReports) {
        const at = report.reportDate ?? report.uploadedAt.slice(0, 10);
        for (const row of report.results) {
          const key = labTrendKey(row.test);
          const value = key ? labNumber(row.value) : null;
          if (!key || value === null) continue;
          const list = labSeries.get(key) ?? [];
          if (list.some((point) => point.at === at)) continue;
          list.push({ at, value, raw: row.value, unit: row.unit, flag: row.flag });
          labSeries.set(key, list);
        }
      }
      const labTrends = LAB_TREND_TESTS.flatMap(({ key, label: name }) => {
        const all = (labSeries.get(key) ?? []).sort((a, b) => a.at.localeCompare(b.at));
        const latest = all.at(-1);
        if (!latest) return [];
        // Points in another unit than the latest (mmol/L against mg/dL) would draw a false line.
        const points = all.filter((point) => (point.unit ?? "").toLowerCase() === (latest.unit ?? "").toLowerCase()).slice(-TREND_POINTS);
        return [{
          key,
          name,
          latest: latest.raw,
          unit: latest.unit,
          at: latest.at,
          flag: (latest.flag === "high" || latest.flag === "low" ? latest.flag : "normal") as "high" | "low" | "normal",
          direction: direction(points.map((point) => ({ at: point.at, value: point.value, value2: null, source: "visit" as const }))),
          points: points.map(({ at, value }) => ({ at, value })),
        }];
      });

      // Out-of-range values from lab reports of the last six months, newest first (AI-read: check the file).
      const labFlags = labReports
        .filter((report) => (report.reportDate ?? report.uploadedAt.slice(0, 10)) >= addDays(today, -180))
        .flatMap((report) =>
          report.results
            // Tests that have their own trend line are shown there, not twice.
            .filter((row) => (row.flag === "high" || row.flag === "low") && !labTrendKey(row.test))
            .map((row) => ({ test: row.test, value: row.value, unit: row.unit, flag: row.flag as "high" | "low", date: report.reportDate ?? report.uploadedAt.slice(0, 10) })),
        )
        .filter((row, index, all) => all.findIndex((other) => other.test.toLowerCase() === row.test.toLowerCase()) === index)
        .slice(0, 8);

      // Answers to the medicine reminders in the last 14 days ("Taken" / "Missed dose").
      const answers = await listDoseAnswers(clinicId, { patientId: patient.id, since: `${addDays(today, -14)}T00:00:00.000Z` });
      const adherence = answers.length ? { taken: answers.filter((row) => row.taken).length, total: answers.length } : null;
      if (adherence && adherence.total >= 3 && adherence.taken / adherence.total < 0.5) due.push(`Took only ${adherence.taken} of ${adherence.total} reminded doses in 14 days`);

      return {
        patient: { id: patient.id, name: patient.name, age: patient.age, gender: patient.gender ?? null },
        medical: {
          allergies: patient.medical.allergies,
          conditions: patient.medical.conditions,
          bloodGroup: patient.medical.bloodGroup,
          note: patient.medical.note,
        },
        visitCount: past.length,
        firstVisit: past.at(-1)?.visitDate ?? null,
        lastVisit: past[0]?.visitDate ?? null,
        lastVisits,
        currentMeds,
        trends,
        due,
        adherence,
        labFlags,
        labTrends,
      };
    },
  };
}
