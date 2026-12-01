import assert from "node:assert/strict";
import { after, before, describe, test } from "node:test";
import { buildApp } from "../app.ts";
import { loadEnv } from "../config/env.ts";
import { closeDatabase, collection, openDatabase, seedIfEmpty } from "../db/database.ts";
import { daysOfMonth, monthReport, salaryFor, workingDaysInMonth, type DayRecord, type Shift } from "../lib/attendance-rules.ts";
import { cleanStaffProfile } from "../lib/staff-profile.ts";

const nineToSix: Shift = { start: "09:00", end: "18:00" };
// November 2026: the 1st is a Sunday.
const monSat = (date: string) => (new Date(`${date}T00:00:00Z`).getUTCDay() === 0 ? null : nineToSix);

describe("attendance rules", () => {
  test("late after 10 minutes, early exits, missed days, leave and holidays", () => {
    const records: DayRecord[] = [
      { date: "2026-11-02", inTime: "09:05", outTime: "18:00", mark: "present", note: null }, // within grace
      { date: "2026-11-03", inTime: "09:25", outTime: "18:00", mark: "present", note: null }, // late 25
      { date: "2026-11-04", inTime: "09:00", outTime: "16:30", mark: "present", note: null }, // early 90
      { date: "2026-11-05", inTime: null, outTime: null, mark: "leave", note: "Wedding" },
      { date: "2026-11-06", inTime: null, outTime: null, mark: "half", note: null },
    ];
    const { days, summary } = monthReport({
      month: "2026-11",
      today: "2026-11-10",
      records,
      shiftFor: monSat,
      closed: (date) => date === "2026-11-09", // a clinic holiday
    });
    const day = (date: string) => days.find((row) => row.date === date)!;
    assert.equal(day("2026-11-02").status, "present");
    assert.equal(day("2026-11-03").status, "late");
    assert.equal(day("2026-11-03").lateMinutes, 25);
    assert.equal(day("2026-11-04").earlyMinutes, 90);
    assert.equal(day("2026-11-07").status, "absent", "a working Saturday with no punch is missed");
    assert.equal(day("2026-11-08").status, "off", "Sunday");
    assert.equal(day("2026-11-09").status, "holiday");
    assert.equal(day("2026-11-10").status, "not_in", "today, not in yet");
    assert.equal(day("2026-11-11").status, "upcoming");
    assert.equal(summary.present, 3);
    assert.equal(summary.late, 1);
    assert.equal(summary.leave, 1);
    assert.equal(summary.half, 1);
    assert.equal(summary.absent, 1);
    assert.equal(summary.earlyDays, 1);
    assert.equal(summary.dueDays, 7, "Mon 2 to Sat 7, and 10 (8 is Sunday, 9 a holiday)");
  });

  test("doctors: a day with no punch stays unmarked, not absent", () => {
    const { days, summary } = monthReport({ month: "2026-11", today: "2026-11-10", records: [], shiftFor: monSat, closed: () => false, missingIsAbsent: false });
    assert.equal(days.find((row) => row.date === "2026-11-03")!.status, "unmarked");
    assert.equal(summary.absent, 0);
    assert.equal(summary.dueDays, 0);
  });

  test("days before joining are not counted against them", () => {
    const { summary } = monthReport({ month: "2026-11", today: "2026-11-30", records: [], shiftFor: monSat, closed: () => false, joinedOn: "2026-11-25" });
    assert.equal(summary.absent, 4, "25 to 28; the 30th is today, not in yet");
  });

  test("salary: a day's rate, paid leave, half days and lates", () => {
    const working = workingDaysInMonth("2026-11", monSat, () => false);
    assert.equal(working, 25);
    assert.equal(daysOfMonth("2026-02").length, 28);
    const pay = salaryFor(15000, working, { dueDays: 25, present: 20, late: 4, lateMinutes: 80, half: 1, leave: 2, absent: 1, earlyDays: 0, workedMinutes: 0 });
    // 600 a day: 1 absent + 1 unpaid leave + ½ half day + ½ for 3 lates = 3 days.
    assert.equal(pay.perDay, 600);
    assert.equal(pay.deductions, 1800);
    assert.equal(pay.net, 13200);
    const full = salaryFor(15000, working, { dueDays: 25, present: 25, late: 2, lateMinutes: 20, half: 0, leave: 1, absent: 0, earlyDays: 0, workedMinutes: 0 });
    assert.equal(full.net, 15000, "one leave is paid; two lates cost nothing");
  });

  test("shift details are checked", () => {
    const base = { mobile: "9876543210", joinedOn: "2026-01-01" };
    assert.deepEqual(
      (({ shiftStart, shiftEnd, workDays }) => ({ shiftStart, shiftEnd, workDays }))(cleanStaffProfile({ ...base, shiftStart: "09:30", shiftEnd: "18:00", workDays: [6, 1, 1, 2] }, "2026-11-28")),
      { shiftStart: "09:30", shiftEnd: "18:00", workDays: [1, 2, 6] },
    );
    assert.throws(() => cleanStaffProfile({ ...base, shiftStart: "18:00", shiftEnd: "09:00" }, "2026-11-28"), /end after it starts/);
    assert.throws(() => cleanStaffProfile({ ...base, shiftStart: "09:00" }, "2026-11-28"), /both the shift start and end/);
    assert.throws(() => cleanStaffProfile({ ...base, workDays: [] }, "2026-11-28"), /at least one working day/);
  });
});

describe("activity log and salary slip on the API", () => {
  let app: Awaited<ReturnType<typeof buildApp>>;
  const login = async (email: string, password: string) => {
    const response = await app.inject({ method: "POST", url: "/auth/login", payload: { email, password } });
    assert.equal(response.statusCode, 200, response.body);
    return `Bearer ${response.json().token as string}`;
  };

  before(async () => {
    await openDatabase({ ephemeral: true });
    await seedIfEmpty();
    await collection("clinics").updateOne({ slug: "city-clinic" } as never, { $set: { plan: "pro", careTools: ["attendance"] } } as never);
    app = await buildApp({ ...loadEnv(), MONGODB_URI: undefined, CRON_INTERVAL_MINUTES: 0, NODE_ENV: "test" } as never);
    await app.ready();
  });
  after(async () => {
    await app.close();
    await closeDatabase();
  });

  test("desk changes land in the owner's log with who and what; only the owner reads it", async () => {
    const owner = await login("owner@cityclinic.test", "owner12345");
    const desk = await login("desk@cityclinic.test", "desk12345");
    const punched = await app.inject({ method: "POST", url: "/attendance/punch", headers: { authorization: desk }, payload: { action: "in" } });
    assert.equal(punched.statusCode, 200, punched.body);
    const visit = await collection<{ _id: string; consultationFee?: number }>("appointments").findOne({} as never);
    assert.ok(visit, "the demo clinic has visits");
    const paid = await app.inject({
      method: "PATCH",
      url: `/appointments/${visit!._id}/payment`,
      headers: { authorization: desk },
      payload: { consultationFee: 400, paymentStatus: "paid", paymentMode: "cash" },
    });
    // Old demo visits may be closed for edits; the log only records successes either way.
    const today = new Intl.DateTimeFormat("en-CA", { timeZone: "Asia/Kolkata" }).format(new Date());
    const log = await app.inject({ method: "GET", url: `/activity?from=${today}&to=${today}`, headers: { authorization: owner } });
    assert.equal(log.statusCode, 200, log.body);
    const items = log.json().items as Array<{ action: string; actor: { name: string } | null; detail: string | null; about: { label: string } | null }>;
    const punch = items.find((row) => row.action === "punch");
    assert.ok(punch, "the punch is logged");
    assert.equal(punch!.actor?.name, "Front Desk");
    assert.equal(punch!.detail, "In");
    if (paid.statusCode === 200) {
      const payment = items.find((row) => row.action === "payment");
      assert.ok(payment, "the payment is logged");
      assert.match(payment!.detail ?? "", /Paid ₹400 by CASH/);
      assert.ok(payment!.about?.label, "with the patient and visit");
    }
    const kind = await app.inject({ method: "GET", url: `/activity?from=${today}&to=${today}&group=attendance`, headers: { authorization: owner } });
    assert.ok((kind.json().items as Array<{ action: string }>).every((row) => row.action === "punch" || row.action === "attendance_mark"));
    assert.equal((await app.inject({ method: "GET", url: `/activity?from=${today}&to=${today}`, headers: { authorization: desk } })).statusCode, 403);
  });

  test("attendance report and salary slip", async () => {
    const owner = await login("owner@cityclinic.test", "owner12345");
    const deskId = (await collection<{ _id: string }>("staff").findOne({ email: "desk@cityclinic.test" } as never))!._id;
    await collection("staff").updateOne(
      { _id: deskId } as never,
      { $set: { profile: { mobile: "+919876543210", altContactName: null, altContactPhone: null, dob: null, gender: null, location: null, joinedOn: "2026-01-01", idProofType: null, idProofNumber: null, shift: null, shiftStart: "09:00", shiftEnd: "18:00", workDays: [1, 2, 3, 4, 5, 6], salary: 15000, photoUrl: null } } } as never,
    );
    const month = new Intl.DateTimeFormat("en-CA", { timeZone: "Asia/Kolkata" }).format(new Date()).slice(0, 7);
    const report = await app.inject({ method: "GET", url: `/attendance?month=${month}`, headers: { authorization: owner } });
    assert.equal(report.statusCode, 200, report.body);
    const person = (report.json().people as Array<{ staffId: string; shiftLabel: string; pay: { net: number } | null }>).find((row) => row.staffId === deskId)!;
    assert.equal(person.shiftLabel, "09:00–18:00");
    assert.ok(person.pay && person.pay.net <= 15000);
    const slip = await app.inject({ method: "GET", url: `/attendance/salary-slip.pdf?staffId=${deskId}&month=${month}`, headers: { authorization: owner } });
    assert.equal(slip.statusCode, 200, slip.body.slice(0, 200));
    assert.equal(slip.headers["content-type"], "application/pdf");
    assert.ok(slip.rawPayload.subarray(0, 4).toString() === "%PDF");
    const desk = await login("desk@cityclinic.test", "desk12345");
    assert.equal((await app.inject({ method: "GET", url: `/attendance/salary-slip.pdf?staffId=${deskId}&month=${month}`, headers: { authorization: desk } })).statusCode, 403);
    const mine = await app.inject({ method: "GET", url: `/attendance?month=${month}`, headers: { authorization: desk } });
    assert.equal(mine.json().report.pay, null, "reception does not see pay");
  });
});
