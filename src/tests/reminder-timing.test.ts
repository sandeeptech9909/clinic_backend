import assert from "node:assert/strict";
import { test } from "node:test";
import { todayReminderDue } from "../services/cron/cron.service.ts";

const clinic = { timezone: "Asia/Kolkata" };
const visit = (timeSlot: string | null) =>
  ({ status: "booked", visitDate: "2026-12-01", timeSlot, createdAt: "2026-11-30T10:00:00.000Z" }) as never;
const at = (hhmm: string) => ({ date: "2026-12-01", minutes: Number(hhmm.slice(0, 2)) * 60 + Number(hhmm.slice(3)) });

test("the day's one reminder goes 2 hours before a booked time, not earlier, not after it starts", () => {
  const eleven = visit("11:00 AM - 11:15 AM");
  assert.equal(todayReminderDue(clinic, eleven, at("08:59")), false);
  assert.equal(todayReminderDue(clinic, eleven, at("09:00")), true);
  assert.equal(todayReminderDue(clinic, eleven, at("10:45")), true);
  assert.equal(todayReminderDue(clinic, eleven, at("11:00")), false);
  // In queue order (no time): booked on an earlier day, due whenever the doctor's window allows.
  assert.equal(todayReminderDue(clinic, visit(null), at("07:00")), true);
});
