import { test } from "node:test";
import assert from "node:assert/strict";
import { callableNow, estimateTurns, orderedActive, secondsToNextChange, slotState, walkInWait, type QueueClock } from "../services/clinic/booking.service.ts";
import type { AppointmentRecord } from "../repositories/appointment.repository.ts";

const DATE = "2026-12-07";
// 13:00 India time is 07:30 UTC.
const at = (hh: number, mm: number): QueueClock => ({ date: DATE, minutes: hh * 60 + mm, timeZone: "Asia/Kolkata" });
const iso = (hh: number, mm: number) => new Date(Date.UTC(2026, 11, 7, hh, mm) - 330 * 60_000).toISOString();

function visit(id: string, tokenNo: number, extra: Partial<AppointmentRecord>): AppointmentRecord {
  return {
    id,
    tokenNo,
    visitDate: DATE,
    status: "booked",
    source: "web",
    timeSlot: null,
    arrivedAt: null,
    priority: "normal",
    isHold: false,
    patientName: id,
    ...extra,
  } as AppointmentRecord;
}

test("a 1 PM appointment who checks in on time goes ahead of the walk-in line", () => {
  const rows = [
    visit("walkin-a", 5, { source: "walkin", status: "arrived", arrivedAt: iso(12, 10) }),
    visit("walkin-b", 6, { source: "walkin", status: "arrived", arrivedAt: iso(12, 20) }),
    visit("appt-1pm", 9, { timeSlot: "1:00 PM - 1:15 PM", status: "arrived", arrivedAt: iso(12, 55) }),
  ];
  assert.deepEqual(orderedActive(rows, at(13, 0)).map((row) => row.id), ["appt-1pm", "walkin-a", "walkin-b"]);
  // At 12:30 the appointment is early: walk-ins first.
  const early = rows.map((row) => (row.id === "appt-1pm" ? { ...row, arrivedAt: iso(12, 25) } : row));
  assert.deepEqual(orderedActive(early, at(12, 30)).map((row) => row.id), ["walkin-a", "walkin-b", "appt-1pm"]);
});

test("a low token booked yesterday for 5 PM does not jump the morning line", () => {
  const rows = [
    visit("appt-5pm", 1, { timeSlot: "5:00 PM - 5:15 PM", status: "arrived", arrivedAt: iso(10, 0) }),
    visit("walkin", 4, { source: "walkin", status: "arrived", arrivedAt: iso(10, 5) }),
  ];
  assert.deepEqual(orderedActive(rows, at(10, 30)).map((row) => row.id), ["walkin", "appt-5pm"]);
});

test("a patient more than 15 minutes late loses the booked time", () => {
  const late = visit("late", 2, { timeSlot: "1:00 PM - 1:15 PM", status: "arrived", arrivedAt: iso(13, 40) });
  assert.equal(slotState(late, at(13, 45)), "late");
  const walkin = visit("walkin", 8, { source: "walkin", status: "arrived", arrivedAt: iso(13, 20) });
  assert.deepEqual(orderedActive([late, walkin], at(13, 45)).map((row) => row.id), ["walkin", "late"]);
  // Not here yet and past the grace: late, still callable (the desk may wait for them).
  const missing = visit("missing", 3, { timeSlot: "1:00 PM - 1:15 PM" });
  assert.equal(slotState(missing, at(13, 20)), "late");
  assert.equal(callableNow(missing, at(13, 20)), true);
});

test("Next never calls a timed patient hours before their time", () => {
  const later = visit("appt-5pm", 1, { timeSlot: "5:00 PM - 5:15 PM" });
  assert.equal(callableNow(later, at(13, 0)), false);
  assert.equal(callableNow(later, at(16, 50)), true);
  const untimed = visit("whatsapp-token", 2, { source: "whatsapp" });
  assert.equal(callableNow(untimed, at(13, 0)), true);
  const held = visit("held", 3, { status: "arrived", isHold: true });
  assert.equal(callableNow(held, at(13, 0)), false);
});

test("emergency and the patient in the room still come first", () => {
  const rows = [
    visit("appt-1pm", 1, { timeSlot: "1:00 PM - 1:15 PM", status: "arrived", arrivedAt: iso(12, 55) }),
    visit("emergency", 9, { source: "walkin", status: "arrived", priority: "emergency", arrivedAt: iso(13, 2) }),
    visit("in-room", 3, { source: "walkin", status: "in_consultation" }),
  ];
  assert.deepEqual(orderedActive(rows, at(13, 5)).map((row) => row.id), ["in-room", "emergency", "appt-1pm"]);
});

test("a walk-in with a noted slot is still a walk-in", () => {
  const row = visit("walkin", 1, { source: "walkin", timeSlot: "1:00 PM - 1:15 PM" });
  assert.equal(slotState(row, at(9, 0)), "none");
});

test("WhatsApp stops for a suspended, archived, frozen or lapsed clinic", async () => {
  const { clinicMaySend } = await import("../services/whatsapp/notification.service.ts");
  const base = { status: "active", deletedAt: null, orgFrozen: false, subscriptionStatus: "active", plan: "pro", planExpiresAt: null } as never;
  const make = (extra: object) => ({ ...(base as object), ...extra }) as never;
  assert.equal(clinicMaySend(make({})), true);
  assert.equal(clinicMaySend(make({ status: "suspended" })), false);
  assert.equal(clinicMaySend(make({ status: "inactive", deletedAt: "2026-12-01T00:00:00.000Z" })), false);
  assert.equal(clinicMaySend(make({ orgFrozen: true })), false);
  assert.equal(clinicMaySend(make({ subscriptionStatus: "past_due" })), false);
  assert.equal(clinicMaySend(make({ subscriptionStatus: "cancelled" })), false);
  assert.equal(clinicMaySend(make({ planExpiresAt: "2026-01-01T00:00:00.000Z" })), false);
  assert.equal(clinicMaySend(undefined), false);
});

test("a long booked window (a lab's 8–10) is kept until it ends", () => {
  const lab = visit("lab", 1, { timeSlot: "8:00 AM - 10:00 AM", status: "arrived", arrivedAt: iso(9, 0) });
  assert.equal(slotState(lab, at(9, 5)), "due");
  const missed = visit("missed", 2, { timeSlot: "8:00 AM - 10:00 AM" });
  assert.equal(slotState(missed, at(9, 30)), "due");
  assert.equal(slotState(missed, at(10, 5)), "late");
});

const walkin = (id: string, tokenNo: number, hh: number, mm: number) => visit(id, tokenNo, { source: "walkin", status: "arrived", arrivedAt: iso(hh, mm) });

test("a late patient waits behind those already there, not behind walk-ins who came after", () => {
  const rows = [
    walkin("before", 5, 12, 50),
    visit("late", 2, { timeSlot: "1:00 PM - 1:15 PM", status: "arrived", arrivedAt: iso(13, 30) }),
    walkin("after", 8, 13, 35),
    walkin("last", 9, 13, 50),
  ];
  assert.deepEqual(orderedActive(rows, at(14, 0)).map((row) => row.id), ["before", "late", "after", "last"]);
  // Two late patients: whoever came first goes first, whatever their booked times.
  const two = [...rows, visit("later", 1, { timeSlot: "12:30 PM - 12:45 PM", status: "arrived", arrivedAt: iso(13, 32) })];
  assert.deepEqual(orderedActive(two, at(14, 0)).map((row) => row.id), ["before", "late", "later", "after", "last"]);
});

test("a doctor running late, or away, holds the booked time that much longer", () => {
  const row = visit("appt", 2, { timeSlot: "1:00 PM - 1:15 PM", status: "arrived", arrivedAt: iso(13, 35) });
  assert.equal(slotState(row, at(13, 40)), "late");
  assert.equal(slotState(row, { ...at(13, 40), behind: 30 }), "due");
  assert.equal(slotState({ ...row, slotKept: true }, at(13, 40)), "due", "kept once checked in on time");
});

test("waits count the booked patients who will go first", () => {
  const rows = [
    walkin("a", 1, 12, 50),
    walkin("b", 2, 12, 55),
    walkin("c", 3, 12, 58),
    visit("appt", 4, { timeSlot: "1:10 PM - 1:20 PM" }),
    visit("evening", 5, { timeSlot: "5:00 PM - 5:10 PM" }),
  ];
  const clock = at(13, 0);
  const turns = estimateTurns(orderedActive(rows, clock), clock, 10);
  assert.deepEqual(["a", "appt", "b", "c", "evening"].map((id) => turns.get(id)), [0, 10, 20, 30, 240]);
  assert.equal(walkInWait(orderedActive(rows, clock), clock, 10), 40);
});

test("a long visit in the room is never counted as over, a short one brings the line forward", () => {
  const clock = at(13, 0);
  const next = (startedAt: string) => {
    const line = orderedActive([visit("room", 1, { status: "in_consultation", startedAt }), walkin("next", 2, 12, 0)], clock);
    return estimateTurns(line, clock, 15, 0, Date.parse(iso(13, 0))).get("next");
  };
  assert.equal(next(iso(13, 0)), 15);
  assert.equal(next(iso(12, 55)), 10);
  assert.equal(next(iso(12, 20)), 5, "40 minutes in: a little longer, never zero");
});

test("the desk is told when a booked time next starts or runs out", () => {
  assert.equal(secondsToNextChange([visit("appt", 1, { timeSlot: "1:30 PM - 1:40 PM" })], at(13, 0)), 15 * 60);
  assert.equal(secondsToNextChange([visit("appt", 1, { timeSlot: "1:00 PM - 1:10 PM" })], at(13, 0)), 16 * 60);
  assert.equal(secondsToNextChange([walkin("w", 1, 12, 0)], at(13, 0)), null);
});
