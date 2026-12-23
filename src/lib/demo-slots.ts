import { isValidIsoDate, kolkataToday } from "./dates.ts";

/** Demos run on Saturday and Sunday, 12 noon to 5 pm India time: five one-hour slots a day. */
export const DEMO_TIMES = ["12:00", "13:00", "14:00", "15:00", "16:00"] as const;
export type DemoTime = (typeof DEMO_TIMES)[number];

/** How far ahead a demo can be booked. */
const DAYS_AHEAD = 28;
/** The team needs a little time to see the booking before it starts. */
const NOTICE_MS = 2 * 60 * 60_000;

const weekday = (date: string) => new Date(`${date}T00:00:00Z`).getUTCDay();

/** The Saturdays and Sundays a demo can still be booked on, soonest first. */
export function demoDates(now = new Date()): string[] {
  const start = Date.parse(`${kolkataToday(now)}T00:00:00Z`);
  return Array.from({ length: DAYS_AHEAD }, (_, day) => new Date(start + day * 86_400_000).toISOString().slice(0, 10)).filter((date) => {
    const day = weekday(date);
    return (day === 0 || day === 6) && DEMO_TIMES.some((time) => demoSlotAhead(date, time, now));
  });
}

/** Still far enough in the future to be booked. */
export function demoSlotAhead(date: string, time: string, now = new Date()) {
  return Date.parse(`${date}T${time}:00+05:30`) - now.getTime() >= NOTICE_MS;
}

/** A slot this clinic may ask for: a weekend date we offer, at one of the five times, not too soon. */
export function isDemoSlot(date: string, time: string, now = new Date()): time is DemoTime {
  return isValidIsoDate(date) && (DEMO_TIMES as readonly string[]).includes(time) && demoDates(now).includes(date) && demoSlotAhead(date, time, now);
}

/** "Saturday, 26 December, 1:00 pm to 2:00 pm" (India time). */
export function demoSlotLabel(date: string, time: string) {
  const day = new Intl.DateTimeFormat("en-IN", { weekday: "long", day: "numeric", month: "long", timeZone: "UTC" }).format(new Date(`${date}T00:00:00Z`));
  const hour = Number(time.slice(0, 2));
  const clock = (value: number) => `${value > 12 ? value - 12 : value}:00 pm`;
  return `${day}, ${clock(hour)} to ${clock(hour + 1)}`;
}
