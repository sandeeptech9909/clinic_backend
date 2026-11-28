import type { DigitalRx, PrescriptionItem, RxTiming } from "../domain.ts";
import { addDays } from "./dates.ts";
import { longestCourseDays } from "./rx-link.ts";

/**
 * When a patient's medicines are taken, from the doctor's pattern ("1-0-1"), for WhatsApp dose
 * reminders. Each slot has a clinic-local time; a reminder goes in the hour after it.
 */
export const DOSE_SLOTS = [
  { key: "morning", label: "morning", minutes: 8 * 60 },
  { key: "afternoon", label: "afternoon", minutes: 13 * 60 + 30 },
  { key: "evening", label: "evening", minutes: 18 * 60 },
  { key: "night", label: "night", minutes: 21 * 60 },
] as const;

export type DoseSlot = (typeof DOSE_SLOTS)[number]["key"];

/** Reminders stop after this many days, even for a longer course: the refill reminder takes over. */
export const MAX_DOSE_REMINDER_DAYS = 30;
/** The hour after a slot's time in which its reminder may go out. */
export const DOSE_SEND_WINDOW_MINUTES = 60;

const TIMING_TEXT: Record<RxTiming, string> = {
  after_food: "after food",
  before_food: "before food",
  empty_stomach: "empty stomach",
  bedtime: "at bedtime",
  with_food: "with food",
};

/** "1-0-1" (or "½-0-1", "1-1-1-1") → the dose for each slot; three parts are morning, afternoon, night. */
export function slotsForPattern(pattern: string | null | undefined): Array<{ slot: DoseSlot; amount: string }> {
  const text = (pattern ?? "").replace(/\s+/g, "").replace(/[–—]/g, "-");
  if (!/^[\d½¼¾./]+(-[\d½¼¾./]+){2,3}$/.test(text)) return [];
  const parts = text.split("-");
  const keys: DoseSlot[] = parts.length === 4 ? ["morning", "afternoon", "evening", "night"] : ["morning", "afternoon", "night"];
  return parts.flatMap((amount, index) => {
    const value = Number(amount.replace("½", "0.5").replace("¼", "0.25").replace("¾", "0.75"));
    const taken = Number.isNaN(value) ? amount !== "0" : value > 0;
    return taken ? [{ slot: keys[index]!, amount }] : [];
  });
}

/** The doctor's pattern, or one written into the dosage ("1-0-1 after food"). */
function patternOf(med: PrescriptionItem) {
  if (med.pattern && slotsForPattern(med.pattern).length) return med.pattern;
  return med.dosage.match(/[\d½¼¾.]+\s*-\s*[\d½¼¾.]+\s*-\s*[\d½¼¾.]+(\s*-\s*[\d½¼¾.]+)?/)?.[0] ?? null;
}

export function courseDaysOf(med: PrescriptionItem): number | null {
  const days = med.days ?? longestCourseDays([med.duration]);
  return days && days > 0 ? Math.min(days, MAX_DOSE_REMINDER_DAYS) : null;
}

export type DosePlanRow = { name: string; slots: Array<{ slot: DoseSlot; amount: string }>; days: number; timing: string | null };

/**
 * The medicines that can be reminded: a clear pattern and a known number of days. "SOS" and
 * medicines without a duration are left out (nobody can say when they are due).
 */
export function dosePlan(rx: Pick<DigitalRx, "medicines">): { rows: DosePlanRow[]; skipped: string[] } {
  const rows: DosePlanRow[] = [];
  const skipped: string[] = [];
  for (const med of rx.medicines ?? []) {
    const name = med.medicineName.trim();
    if (!name) continue;
    const slots = slotsForPattern(patternOf(med));
    const days = courseDaysOf(med);
    if (!slots.length || !days) {
      skipped.push(name);
      continue;
    }
    rows.push({ name, slots, days, timing: med.timing ? TIMING_TEXT[med.timing] : null });
  }
  return { rows, skipped };
}

/** How many WhatsApp messages the reminders send in all: one per slot per day that has a dose. */
export function doseMessageCount(rx: Pick<DigitalRx, "medicines">): number {
  const { rows } = dosePlan(rx);
  const longest = Math.max(0, ...rows.map((row) => row.days));
  let total = 0;
  for (let day = 0; day < longest; day += 1) {
    const slots = new Set(rows.filter((row) => day < row.days).flatMap((row) => row.slots.map((entry) => entry.slot)));
    total += slots.size;
  }
  return total;
}

/**
 * What is due in one slot on one day of a course started on `startDate` (day one is the visit
 * day): "Paracetamol 650 (1, after food); Pan 40 (1, before food)". Empty when nothing is due.
 */
export function dosesDue(rx: Pick<DigitalRx, "medicines">, startDate: string, date: string, slot: DoseSlot): string {
  const { rows } = dosePlan(rx);
  const due: string[] = [];
  for (const row of rows) {
    if (date < startDate || date > addDays(startDate, row.days - 1)) continue;
    const entry = row.slots.find((item) => item.slot === slot);
    if (!entry) continue;
    due.push(`${row.name} (${[entry.amount, row.timing].filter(Boolean).join(", ")})`);
  }
  return due.join("; ");
}

/** The slot whose send window holds this clinic-local minute, if any. */
export function slotAt(minutes: number): DoseSlot | null {
  return DOSE_SLOTS.find((slot) => minutes >= slot.minutes && minutes < slot.minutes + DOSE_SEND_WINDOW_MINUTES)?.key ?? null;
}

export function slotLabel(slot: DoseSlot) {
  return DOSE_SLOTS.find((row) => row.key === slot)!.label;
}
