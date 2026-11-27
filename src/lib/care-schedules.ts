import { addDays, addMonths } from "./dates.ts";

/**
 * Specialty schedules that are plain arithmetic on a date: a child's vaccines from the date of
 * birth (Indian Academy of Pediatrics schedule), a pregnancy from the last period, and a home
 * reading typed on WhatsApp ("BP 130/85", "sugar 140").
 */

export type VaccineDue = { weeks?: number; months?: number; years?: number };

export type Vaccine = {
  code: string;
  name: string;
  /** Age it is due at, from the date of birth. */
  due: VaccineDue;
  /** Short label of the age for the chart ("6 weeks"). */
  ageLabel: string;
};

const v = (code: string, name: string, due: VaccineDue, ageLabel: string): Vaccine => ({ code, name, due, ageLabel });

/** IAP immunisation schedule (2023), the doses a clinic in India gives or checks. */
export const VACCINES: Vaccine[] = [
  v("bcg", "BCG", { weeks: 0 }, "Birth"),
  v("opv0", "OPV 0", { weeks: 0 }, "Birth"),
  v("hepb1", "Hepatitis B 1", { weeks: 0 }, "Birth"),
  v("dtp1", "DTwP/DTaP 1", { weeks: 6 }, "6 weeks"),
  v("ipv1", "IPV 1", { weeks: 6 }, "6 weeks"),
  v("hib1", "Hib 1", { weeks: 6 }, "6 weeks"),
  v("hepb2", "Hepatitis B 2", { weeks: 6 }, "6 weeks"),
  v("rota1", "Rotavirus 1", { weeks: 6 }, "6 weeks"),
  v("pcv1", "PCV 1", { weeks: 6 }, "6 weeks"),
  v("dtp2", "DTwP/DTaP 2", { weeks: 10 }, "10 weeks"),
  v("ipv2", "IPV 2", { weeks: 10 }, "10 weeks"),
  v("hib2", "Hib 2", { weeks: 10 }, "10 weeks"),
  v("rota2", "Rotavirus 2", { weeks: 10 }, "10 weeks"),
  v("pcv2", "PCV 2", { weeks: 10 }, "10 weeks"),
  v("dtp3", "DTwP/DTaP 3", { weeks: 14 }, "14 weeks"),
  v("ipv3", "IPV 3", { weeks: 14 }, "14 weeks"),
  v("hib3", "Hib 3", { weeks: 14 }, "14 weeks"),
  v("rota3", "Rotavirus 3", { weeks: 14 }, "14 weeks"),
  v("pcv3", "PCV 3", { weeks: 14 }, "14 weeks"),
  v("hepb3", "Hepatitis B 3", { months: 6 }, "6 months"),
  v("flu1", "Influenza 1", { months: 6 }, "6 months"),
  v("flu2", "Influenza 2", { months: 7 }, "7 months"),
  v("tcv", "Typhoid conjugate", { months: 9 }, "9 months"),
  v("mmr1", "MMR 1", { months: 9 }, "9 months"),
  v("hepa1", "Hepatitis A 1", { months: 12 }, "12 months"),
  v("pcvb", "PCV booster", { months: 15 }, "15 months"),
  v("mmr2", "MMR 2", { months: 15 }, "15 months"),
  v("var1", "Varicella 1", { months: 15 }, "15 months"),
  v("dtpb1", "DTwP/DTaP booster 1", { months: 16 }, "16–18 months"),
  v("hibb", "Hib booster", { months: 16 }, "16–18 months"),
  v("ipvb", "IPV booster", { months: 16 }, "16–18 months"),
  v("hepa2", "Hepatitis A 2", { months: 18 }, "18 months"),
  v("var2", "Varicella 2", { months: 18 }, "18 months"),
  v("dtpb2", "DTwP/DTaP booster 2", { years: 4 }, "4–6 years"),
  v("mmr3", "MMR 3", { years: 4 }, "4–6 years"),
  v("tdap", "Tdap/Td", { years: 10 }, "10–12 years"),
  v("hpv1", "HPV 1", { years: 9 }, "9–14 years"),
  v("hpv2", "HPV 2", { years: 9, months: 6 }, "6 months after HPV 1"),
];

export const VACCINE_CODES = new Set(VACCINES.map((row) => row.code));

export function vaccineDueDate(dob: string, due: VaccineDue) {
  let date = dob;
  if (due.years) date = addMonths(date, due.years * 12);
  if (due.months) date = addMonths(date, due.months);
  if (due.weeks) date = addDays(date, due.weeks * 7);
  return date;
}

export type VaccineStatus = "given" | "overdue" | "due" | "upcoming";

/** Every dose with its date and state; "due" is the next 14 days. */
export function vaccinePlan(dob: string, given: Record<string, { givenOn: string; note?: string | null }>, today: string) {
  const soon = addDays(today, 14);
  return VACCINES.map((vaccine) => {
    const dueOn = vaccineDueDate(dob, vaccine.due);
    const record = given[vaccine.code];
    const status: VaccineStatus = record ? "given" : dueOn < today ? "overdue" : dueOn <= soon ? "due" : "upcoming";
    return { code: vaccine.code, name: vaccine.name, ageLabel: vaccine.ageLabel, dueOn, status, givenOn: record?.givenOn ?? null, note: record?.note ?? null };
  });
}

/** Whole days between two ISO dates. */
export function daysBetween(from: string, to: string) {
  return Math.round((Date.parse(`${to}T00:00:00Z`) - Date.parse(`${from}T00:00:00Z`)) / 86_400_000);
}

export const PREGNANCY_SCANS = [
  { code: "dating", name: "Dating / viability scan", fromWeek: 6, toWeek: 9 },
  { code: "nt", name: "NT scan + double marker", fromWeek: 11, toWeek: 13 },
  { code: "anomaly", name: "Anomaly (level II) scan", fromWeek: 18, toWeek: 22 },
  { code: "gtt", name: "Glucose tolerance test", fromWeek: 24, toWeek: 28 },
  { code: "growth", name: "Growth scan + Doppler", fromWeek: 28, toWeek: 32 },
  { code: "late", name: "Late growth scan", fromWeek: 34, toWeek: 37 },
] as const;

export const SCAN_CODES = new Set<string>(PREGNANCY_SCANS.map((row) => row.code));

/** Naegele's rule: due date is 280 days after the first day of the last period. */
export function pregnancyFrom(lmp: string, today: string, done: Record<string, string>) {
  const edd = addDays(lmp, 280);
  const days = Math.max(0, daysBetween(lmp, today));
  const weeks = Math.floor(days / 7);
  const trimester = weeks < 14 ? 1 : weeks < 28 ? 2 : 3;
  const scans = PREGNANCY_SCANS.map((scan) => {
    const from = addDays(lmp, scan.fromWeek * 7);
    const to = addDays(lmp, scan.toWeek * 7 + 6);
    const doneOn = done[scan.code] ?? null;
    const status = doneOn ? "done" : today > to ? "missed" : today >= from ? "now" : "upcoming";
    return { code: scan.code, name: scan.name, weeks: `${scan.fromWeek}–${scan.toWeek} weeks`, from, to, status, doneOn };
  });
  return { edd, weeks, days: days % 7, trimester, daysToGo: daysBetween(today, edd), scans };
}

export type ReadingKind = "bp" | "sugar" | "weight" | "spo2" | "temp";

export type ParsedReading = { kind: ReadingKind; value: number; value2?: number; label?: string };

/**
 * A home reading as people type it on WhatsApp: "BP 130/85", "bp-120 80", "sugar 140",
 * "fasting 110", "pp 160", "weight 72.5", "spo2 97", "temp 99.4". Anything else is not a reading.
 */
export function parseReading(text: string): ParsedReading | null {
  const clean = text.trim().toLowerCase().replace(/\s+/g, " ");
  if (clean.length > 40) return null;
  const bp = clean.match(/^(?:bp|b\.p\.?|blood pressure)\s*[:\-]?\s*(\d{2,3})\s*[\/\\ ,-]\s*(\d{2,3})(?:\s*mm ?hg)?$/);
  if (bp) {
    const sys = Number(bp[1]);
    const dia = Number(bp[2]);
    if (sys >= 60 && sys <= 260 && dia >= 30 && dia <= 160 && sys > dia) return { kind: "bp", value: sys, value2: dia };
    return null;
  }
  const one = clean.match(/^(sugar|glucose|rbs|fbs|fasting|pp|ppbs|random|weight|wt|spo2|oxygen|temp|temperature)\s*[:\-]?\s*(\d{1,3}(?:\.\d)?)\s*(?:mg\/dl|mg|kg|%|f)?$/);
  if (!one) return null;
  const word = one[1]!;
  const value = Number(one[2]);
  if (["sugar", "glucose", "rbs", "random", "fbs", "fasting", "pp", "ppbs"].includes(word)) {
    if (value < 20 || value > 600) return null;
    const label = word === "fbs" || word === "fasting" ? "fasting" : word === "pp" || word === "ppbs" ? "after food" : "random";
    return { kind: "sugar", value, label };
  }
  if (word === "weight" || word === "wt") return value >= 2 && value <= 300 ? { kind: "weight", value } : null;
  if (word === "spo2" || word === "oxygen") return value >= 50 && value <= 100 ? { kind: "spo2", value } : null;
  return value >= 90 && value <= 110 ? { kind: "temp", value } : null;
}

export function readingText(reading: { kind: ReadingKind; value: number; value2?: number | null; label?: string | null }) {
  if (reading.kind === "bp") return `BP ${reading.value}/${reading.value2}`;
  if (reading.kind === "sugar") return `Sugar ${reading.value} mg/dL${reading.label ? ` (${reading.label})` : ""}`;
  if (reading.kind === "weight") return `Weight ${reading.value} kg`;
  if (reading.kind === "spo2") return `SpO₂ ${reading.value}%`;
  return `Temperature ${reading.value} °F`;
}

/** A reading the doctor should look at today. */
export function readingIsHigh(reading: { kind: ReadingKind; value: number; value2?: number | null; label?: string | null }) {
  if (reading.kind === "bp") return reading.value >= 160 || (reading.value2 ?? 0) >= 100 || reading.value < 90;
  if (reading.kind === "sugar") return reading.value >= (reading.label === "fasting" ? 180 : 300) || reading.value < 70;
  if (reading.kind === "spo2") return reading.value < 92;
  if (reading.kind === "temp") return reading.value >= 102;
  return false;
}
