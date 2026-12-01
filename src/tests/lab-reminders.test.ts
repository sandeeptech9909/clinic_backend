import assert from "node:assert/strict";
import { describe, test } from "node:test";
import type { AppointmentRecord } from "../repositories/appointment.repository.ts";
import { todayReminderDue } from "../services/cron/cron.service.ts";
import { fallbackParams } from "../whatsapp/template-catalog.ts";

describe("reminders follow the booked time", () => {
  const clinic = { timezone: "Asia/Kolkata" };
  // 2026-11-20 in India: 04:30 UTC is 10:00 IST.
  const istIso = (date: string, hhmm: string) => new Date(`${date}T${hhmm}:00+05:30`).toISOString();
  const visit = (timeSlot: string | null, createdAt: string) =>
    ({ status: "booked", visitDate: "2026-11-20", timeSlot, createdAt }) as unknown as AppointmentRecord;
  const at = (hhmm: string) => ({ date: "2026-11-20", minutes: Number(hhmm.slice(0, 2)) * 60 + Number(hhmm.slice(3)) });

  test("a time booked on an earlier day: about an hour before it, never after it starts", () => {
    const booked = visit("6:00 PM - 6:15 PM", istIso("2026-11-19", "21:00"));
    assert.equal(todayReminderDue(clinic, booked, at("09:00")), false, "not in the morning");
    assert.equal(todayReminderDue(clinic, booked, at("17:00")), true, "an hour before");
    assert.equal(todayReminderDue(clinic, booked, at("17:59")), true);
    assert.equal(todayReminderDue(clinic, booked, at("18:00")), false, "never once the time has started");
    assert.equal(todayReminderDue(clinic, booked, at("19:00")), false, "never after");
  });

  test("booked the same day: a reminder only when there was time for one", () => {
    // Booked at 10:00 for 6 PM: the reminder comes at 5 PM, not two hours after booking.
    assert.equal(todayReminderDue(clinic, visit("6:00 PM - 6:15 PM", istIso("2026-11-20", "10:00")), at("12:00")), false);
    assert.equal(todayReminderDue(clinic, visit("6:00 PM - 6:15 PM", istIso("2026-11-20", "10:00")), at("17:05")), true);
    // Booked at 10:00 for 10:30: the confirmation is enough; nothing at noon about a past visit.
    assert.equal(todayReminderDue(clinic, visit("10:30 AM - 10:45 AM", istIso("2026-11-20", "10:00")), at("10:05")), false);
    assert.equal(todayReminderDue(clinic, visit("10:30 AM - 10:45 AM", istIso("2026-11-20", "10:00")), at("12:00")), false);
  });

  test("queue order: before opening only when booked on an earlier day", () => {
    assert.equal(todayReminderDue(clinic, visit(null, istIso("2026-11-19", "20:00")), at("08:00")), true);
    assert.equal(todayReminderDue(clinic, visit(null, istIso("2026-11-20", "08:30")), at("11:00")), false, "the turn alert covers it");
    assert.equal(todayReminderDue(clinic, { ...visit(null, istIso("2026-11-19", "20:00")), status: "arrived" } as AppointmentRecord, at("08:00")), false);
  });

  test("before Meta approves the lab versions, the clinic reminders carry the same visit", () => {
    const tomorrow = ["Asha Shah", "City Lab", "CBC", "Fri 20 Nov · 9:00 AM", "At the lab · CG Road", "4", "Fast for 10 hours."];
    assert.deepEqual(fallbackParams("lab_reminder_tomorrow", "reminder_tomorrow_pro", tomorrow), ["Fri 20 Nov", "City Lab", "4"]);
    const today = ["Asha Shah", "City Lab", "CBC", "9:00 AM", "At the lab · CG Road", "4", "Fast for 10 hours.", "https://q.link"];
    assert.deepEqual(fallbackParams("lab_reminder_today", "reminder_today", today), ["Asha Shah", "City Lab", "4", "https://q.link"]);
    assert.deepEqual(fallbackParams("lab_cancelled", "booking_cancelled", ["Asha", "City Lab", "20 Nov 2026"]), ["Asha", "City Lab", "20 Nov 2026"]);
  });
});
