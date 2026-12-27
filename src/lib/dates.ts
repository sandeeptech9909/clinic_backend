import type { ClinicDateFormat } from "../domain.ts";

export function getClinicToday(timeZone = "Asia/Kolkata", now = new Date()): string {
  try {
    return new Intl.DateTimeFormat("en-CA", { timeZone }).format(now);
  } catch {
    return new Intl.DateTimeFormat("en-CA", { timeZone: "Asia/Kolkata" }).format(now);
  }
}

export function kolkataToday(now = new Date()): string {
  return getClinicToday("Asia/Kolkata", now);
}

/** True for a real calendar date written as YYYY-MM-DD (rejects 2026-13-45 and 2026-02-30). */
export function isValidIsoDate(value: string): boolean {
  if (!/^\d{4}-\d{2}-\d{2}$/.test(value)) return false;
  const [year, month, day] = value.split("-").map(Number);
  const date = new Date(Date.UTC(year ?? 0, (month ?? 1) - 1, day ?? 1));
  return date.toISOString().slice(0, 10) === value;
}

/** True for an `HH:MM` 24-hour clock time. */
export function isValidClockTime(value: string): boolean {
  return /^([01]\d|2[0-3]):[0-5]\d$/.test(value);
}

export function isValidTimeZone(value: string): boolean {
  try {
    new Intl.DateTimeFormat("en-CA", { timeZone: value });
    return true;
  } catch {
    return false;
  }
}

export function addDays(isoDate: string, days: number): string {
  const [year, month, day] = isoDate.split("-").map(Number);
  const date = new Date(Date.UTC(year ?? 0, (month ?? 1) - 1, day ?? 1));
  date.setUTCDate(date.getUTCDate() + days);
  return date.toISOString().slice(0, 10);
}

/** Same day of the month later on, or that month's last day when it is shorter. */
export function addMonths(isoDate: string, months: number): string {
  const [year, month, day] = isoDate.split("-").map(Number);
  const firstOfTarget = new Date(Date.UTC(year ?? 0, (month ?? 1) - 1 + months, 1));
  const lastDay = new Date(Date.UTC(firstOfTarget.getUTCFullYear(), firstOfTarget.getUTCMonth() + 1, 0)).getUTCDate();
  firstOfTarget.setUTCDate(Math.min(day ?? 1, lastDay));
  return firstOfTarget.toISOString().slice(0, 10);
}

export function weekdayOf(isoDate: string): number {
  const [year, month, day] = isoDate.split("-").map(Number);
  return new Date(Date.UTC(year ?? 0, (month ?? 1) - 1, day ?? 1)).getUTCDay();
}

export type ClinicTimeParts = { date: string; minutes: number };

function fallbackKolkataParts(now = new Date()): ClinicTimeParts {
  const parts = new Intl.DateTimeFormat("en-GB", {
    timeZone: "Asia/Kolkata",
    year: "numeric",
    month: "2-digit",
    day: "2-digit",
    hour: "2-digit",
    minute: "2-digit",
    hourCycle: "h23",
  }).formatToParts(now);
  const read = (type: string) => parts.find((part) => part.type === type)?.value ?? "";
  return {
    date: `${read("year")}-${read("month")}-${read("day")}`,
    minutes: Number(read("hour")) * 60 + Number(read("minute")),
  };
}

export function getClinicTimeParts(timeZone = "Asia/Kolkata", now = new Date()): ClinicTimeParts {
  try {
    const parts = new Intl.DateTimeFormat("en-GB", {
      timeZone,
      year: "numeric",
      month: "2-digit",
      day: "2-digit",
      hour: "2-digit",
      minute: "2-digit",
      hourCycle: "h23",
    }).formatToParts(now);
    const read = (type: string) => parts.find((part) => part.type === type)?.value ?? "";
    return {
      date: `${read("year")}-${read("month")}-${read("day")}`,
      minutes: Number(read("hour")) * 60 + Number(read("minute")),
    };
  } catch {
    return fallbackKolkataParts(now);
  }
}

export function timeToMinutes(value: string): number {
  const [hour, minute] = value.split(":").map(Number);
  return (hour ?? 0) * 60 + (minute ?? 0);
}

/** "10:30 AM" from minutes after midnight, the format time slots are saved in. */
export function clockLabel(total: number): string {
  const hours = Math.floor(total / 60) % 24;
  const minutes = total % 60;
  return `${hours % 12 || 12}:${String(minutes).padStart(2, "0")} ${hours < 12 ? "AM" : "PM"}`;
}

export function formatClinicDate(
  isoDate: string,
  dateFormat: ClinicDateFormat = "DD/MM/YYYY",
  options?: { monthStyle?: "short" | "numeric" }
): string {
  if (!isoDate) return "";
  const [year, month, day] = isoDate.split("-");
  if (!year || !month || !day) return isoDate;

  if (options?.monthStyle === "short") {
    const monthNames = ["Jan", "Feb", "Mar", "Apr", "May", "Jun", "Jul", "Aug", "Sep", "Oct", "Nov", "Dec"];
    const mIdx = parseInt(month, 10) - 1;
    return `${parseInt(day, 10)} ${monthNames[mIdx] || month} ${year}`;
  }
  return `${day}/${month}/${year}`;
}

/** The first weekday whose shifts overlap, or null. Overlaps would count the same hours' tokens twice. */
export function overlappingShiftDay(rows: Array<{ weekday: number; startTime: string; endTime: string }>): number | null {
  const sorted = [...rows].sort((a, b) => a.weekday - b.weekday || timeToMinutes(a.startTime) - timeToMinutes(b.startTime));
  for (let index = 1; index < sorted.length; index += 1) {
    const previous = sorted[index - 1];
    const current = sorted[index];
    if (previous && current && previous.weekday === current.weekday && timeToMinutes(current.startTime) < timeToMinutes(previous.endTime)) {
      return current.weekday;
    }
  }
  return null;
}

/**
 * Whole years from a date of birth to today (clinic day). Null for a missing, invalid or future date,
 * or one over 120 years ago. A patient saved with a birth date never has a stale age.
 */
export function ageFromBirthDate(birthDate: string | null | undefined, today = kolkataToday()): number | null {
  if (!birthDate || !isValidIsoDate(birthDate) || birthDate > today) return null;
  const [by, bm, bd] = birthDate.split("-").map(Number) as [number, number, number];
  const [ty, tm, td] = today.split("-").map(Number) as [number, number, number];
  const years = ty - by - (tm < bm || (tm === bm && td < bd) ? 1 : 0);
  return years >= 0 && years <= 120 ? years : null;
}
