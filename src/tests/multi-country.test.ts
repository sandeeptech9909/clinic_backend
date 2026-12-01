import assert from "node:assert/strict";
import test from "node:test";
import { formatClinicDate, getClinicTimeParts, getClinicToday } from "../lib/dates.ts";
import { maskPhone, toE164 } from "../lib/phone.ts";

test("multi-country phone parsing and formatting", () => {
  // India defaults
  assert.equal(toE164("9876543210", "IN"), "+919876543210");
  assert.equal(toE164("+919876543210", "IN"), "+919876543210");
  assert.equal(toE164("09876543210", "IN"), "+919876543210");
  assert.equal(maskPhone("+919876543210", "IN"), "•••• 3210");

  // India only: a bare 10-digit number is an Indian mobile, so it must start with 6–9.
  assert.throws(() => toE164("5552345678"), { statusCode: 400 });
  assert.equal(toE164("6552345678"), "+916552345678");
  // An explicit + number from another country is kept.
  assert.equal(toE164("+15552345678"), "+15552345678");
  assert.equal(maskPhone("+15552345678"), "•••• 5678");
});

test("multi-country date formatting", () => {
  const iso = "2026-10-22";

  // India / UK style: DD/MM/YYYY
  assert.equal(formatClinicDate(iso, "DD/MM/YYYY"), "22/10/2026");
  assert.equal(formatClinicDate(iso, "DD/MM/YYYY", { monthStyle: "short" }), "22 Oct 2026");

});

test("multi-country timezone resolution", () => {
  const fixedNow = new Date("2026-10-22T02:30:00Z"); // 2:30 AM UTC

  // In India (UTC+5:30), 2:30 AM UTC is 8:00 AM on Oct 22
  const inToday = getClinicToday("Asia/Kolkata", fixedNow);
  assert.equal(inToday, "2026-10-22");

  // In US Pacific (UTC-7 PDT), 2:30 AM UTC on Oct 22 is 7:30 PM on Oct 21!
  const usPacificToday = getClinicToday("America/Los_Angeles", fixedNow);
  assert.equal(usPacificToday, "2026-10-21");

  // Time parts check
  const inParts = getClinicTimeParts("Asia/Kolkata", fixedNow);
  assert.equal(inParts.date, "2026-10-22");
  assert.equal(inParts.minutes, 8 * 60); // 8:00 AM = 480 mins

  const usParts = getClinicTimeParts("America/Los_Angeles", fixedNow);
  assert.equal(usParts.date, "2026-10-21");
  assert.equal(usParts.minutes, 19 * 60 + 30); // 7:30 PM = 1170 mins
});
