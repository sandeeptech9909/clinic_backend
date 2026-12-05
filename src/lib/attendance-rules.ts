/**
 * How a month of attendance reads against each person's shift: which days they were due, when they
 * came late or left early, the days they were away, and what the month's pay comes to. Pure, so the
 * report, the salary slip and the tests share one set of rules.
 */

/** Minutes after the shift starts before a punch counts as late (and before its end, as early). */
export const GRACE_MINUTES = 10;
/** Paid leave days each month; leave beyond this is unpaid. */
export const PAID_LEAVE_PER_MONTH = 1;
/** Every this many late days cost half a day's pay. */
export const LATES_PER_HALF_DAY = 3;

export type Shift = { start: string; end: string } | null;

export type DayRecord = {
  date: string;
  /** Clinic-local "HH:MM" of the punches, already converted. */
  inTime: string | null;
  outTime: string | null;
  mark: "present" | "leave" | "absent" | "half";
  note: string | null;
};

export type DayStatus = "present" | "late" | "half" | "leave" | "absent" | "off" | "holiday" | "upcoming" | "not_in" | "unmarked";

export type DayRow = {
  date: string;
  weekday: number;
  status: DayStatus;
  shift: Shift;
  inTime: string | null;
  outTime: string | null;
  lateMinutes: number;
  earlyMinutes: number;
  workedMinutes: number;
  note: string | null;
};

export type MonthSummary = {
  dueDays: number;
  present: number;
  late: number;
  lateMinutes: number;
  half: number;
  leave: number;
  absent: number;
  earlyDays: number;
  workedMinutes: number;
};

const minutesOf = (time: string) => {
  const [h, m] = time.split(":").map(Number) as [number, number];
  return h * 60 + m;
};

export function daysOfMonth(month: string) {
  const [y, m] = month.split("-").map(Number) as [number, number];
  const count = new Date(Date.UTC(y, m, 0)).getUTCDate();
  return Array.from({ length: count }, (_, index) => `${month}-${String(index + 1).padStart(2, "0")}`);
}

export const weekdayOfIso = (date: string) => new Date(`${date}T00:00:00Z`).getUTCDay();

/**
 * One person's month. `shiftFor(date)` gives the shift on a day they are due (null when it is a
 * day off), `closed(date)` says the clinic was shut (a holiday, so not a missed day).
 */
export function monthReport(input: {
  month: string;
  today: string;
  records: DayRecord[];
  shiftFor: (date: string) => Shift;
  closed: (date: string) => boolean;
  /** Days before they joined are not counted against them. */
  joinedOn?: string | null;
  /**
   * A working day with no punch counts as absent (reception). Off for doctors, who rarely punch:
   * their day stays unmarked unless the owner marks it.
   */
  missingIsAbsent?: boolean;
}): { days: DayRow[]; summary: MonthSummary } {
  const missingIsAbsent = input.missingIsAbsent !== false;
  const byDate = new Map(input.records.map((row) => [row.date, row]));
  const days: DayRow[] = [];
  const summary: MonthSummary = { dueDays: 0, present: 0, late: 0, lateMinutes: 0, half: 0, leave: 0, absent: 0, earlyDays: 0, workedMinutes: 0 };
  for (const date of daysOfMonth(input.month)) {
    const record = byDate.get(date);
    const shift = input.joinedOn && date < input.joinedOn ? null : input.shiftFor(date);
    const closed = input.closed(date);
    const row: DayRow = { date, weekday: weekdayOfIso(date), status: "off", shift, inTime: record?.inTime ?? null, outTime: record?.outTime ?? null, lateMinutes: 0, earlyMinutes: 0, workedMinutes: 0, note: record?.note ?? null };
    if (row.inTime && row.outTime) row.workedMinutes = Math.max(0, minutesOf(row.outTime) - minutesOf(row.inTime));

    if (record?.mark === "leave") row.status = "leave";
    else if (record?.mark === "absent") row.status = "absent";
    else if (record?.mark === "half") row.status = "half";
    else if (record?.inTime) {
      row.status = "present";
      // A clinic open round the clock has no start to be late for, nor an end to leave early from.
      if (shift && !(shift.start === "00:00" && shift.end === "23:59")) {
        row.lateMinutes = Math.max(0, minutesOf(record.inTime) - minutesOf(shift.start));
        if (row.lateMinutes <= GRACE_MINUTES) row.lateMinutes = 0;
        else row.status = "late";
        if (record.outTime) {
          row.earlyMinutes = Math.max(0, minutesOf(shift.end) - minutesOf(record.outTime));
          if (row.earlyMinutes <= GRACE_MINUTES) row.earlyMinutes = 0;
        }
      }
    } else if (closed) row.status = "holiday";
    else if (!shift) row.status = "off";
    else if (date > input.today) row.status = "upcoming";
    else if (date === input.today) row.status = missingIsAbsent ? "not_in" : "unmarked";
    else row.status = missingIsAbsent ? "absent" : "unmarked";

    // A working day counts once it has passed (or they came, or a mark was made for it).
    const counted = shift && !closed && (date <= input.today || record) && (missingIsAbsent || record);
    if (counted) summary.dueDays += 1;
    if (row.status === "present" || row.status === "late") summary.present += 1;
    if (row.status === "late") {
      summary.late += 1;
      summary.lateMinutes += row.lateMinutes;
    }
    if (row.status === "half") summary.half += 1;
    if (row.status === "leave") summary.leave += 1;
    if (row.status === "absent") summary.absent += 1;
    if (row.earlyMinutes > 0) summary.earlyDays += 1;
    summary.workedMinutes += row.workedMinutes;
    days.push(row);
  }
  return { days, summary };
}

/** Working days in the whole month for this person (for the per-day rate), passed or not. */
export function workingDaysInMonth(month: string, shiftFor: (date: string) => Shift, closed: (date: string) => boolean) {
  return daysOfMonth(month).filter((date) => shiftFor(date) && !closed(date)).length;
}

/**
 * The month's pay from a monthly salary: a day's rate is the salary over the month's working days.
 * Unpaid: absent days, leave beyond the paid allowance, half of each half day, and half a day for
 * every few late days.
 */
export function salaryFor(salary: number, workingDays: number, summary: MonthSummary) {
  const perDay = workingDays > 0 ? salary / workingDays : 0;
  const unpaidLeave = Math.max(0, summary.leave - PAID_LEAVE_PER_MONTH);
  const lateDays = Math.floor(summary.late / LATES_PER_HALF_DAY) * 0.5;
  const lines = [
    { label: "Absent days", days: summary.absent },
    { label: `Leave beyond ${PAID_LEAVE_PER_MONTH} paid day`, days: unpaidLeave },
    { label: "Half days", days: summary.half * 0.5 },
    { label: `Late arrivals (½ day per ${LATES_PER_HALF_DAY})`, days: lateDays },
  ]
    .filter((line) => line.days > 0)
    .map((line) => ({ ...line, amount: Math.round(line.days * perDay) }));
  const deductions = Math.min(salary, lines.reduce((sum, line) => sum + line.amount, 0));
  return { salary, workingDays, perDay: Math.round(perDay), lines, deductions, net: Math.round(salary - deductions) };
}
