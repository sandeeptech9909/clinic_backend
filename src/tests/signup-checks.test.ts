import assert from "node:assert/strict";
import { after, before, describe, test } from "node:test";
import { closeDatabase, openDatabase, seedIfEmpty } from "../db/database.ts";
import { clinicLocation } from "../lib/location.ts";
import { lookupPincode, pincodeStateMismatch, stateForPincode } from "../lib/pincode.ts";
import { emailProblem, emailSuggestion, isGoogleMapsLink, nameProblem } from "../lib/signup-checks.ts";
import { createAuthService } from "../services/clinic/auth.service.ts";
import { createSignupPhoneService } from "../services/clinic/signup-phone.service.ts";

describe("signup checks", () => {
  test("made-up names are refused, real ones pass", () => {
    for (const bad of ["test", "Test Clinic", "abc", "asdf", "Demo Hospital", "12345", "aaaa", "x", "sdfghjk", "Dr 987654"]) {
      assert.ok(nameProblem(bad, "clinic"), `${bad} should be refused`);
    }
    for (const good of ["City Clinic", "Sunrise Care 123456", "Dr. Asha Mehta", "श्री क्लिनिक", "Apollo Heart & Dental Care", "Om Sai Clinic", "Clinic Owner"]) {
      assert.equal(nameProblem(good, good.startsWith("Dr") || good === "Clinic Owner" ? "person" : "clinic"), null, `${good} should pass`);
    }
  });

  test("throwaway inboxes are refused and typos get a suggestion", () => {
    assert.match(emailProblem("asha@mailinator.com")!, /Throwaway/);
    assert.match(emailProblem("asha@yopmail.com")!, /Throwaway/);
    assert.equal(emailProblem("asha@gmail.com"), null);
    assert.equal(emailProblem("asha@sunriseclinic.in"), null);
    assert.match(emailProblem("asha@gmail")!, /valid/);
    assert.equal(emailSuggestion("asha@gmial.com"), "asha@gmail.com");
    assert.equal(emailSuggestion("Asha@GMAIL.CON"), "asha@gmail.com");
    assert.equal(emailSuggestion("asha@yahooo.com"), "asha@yahoo.com");
    assert.equal(emailSuggestion("asha@hotmial.com"), "asha@hotmail.com");
    assert.equal(emailSuggestion("asha@gmail.com"), null);
    assert.equal(emailSuggestion("asha@sunriseclinic.in"), null);
  });

  test("Google Maps links only", () => {
    for (const ok of ["https://maps.app.goo.gl/AbC123", "https://www.google.com/maps/place/City+Clinic", "https://goo.gl/maps/xyz", "https://maps.google.com/?q=1,2", "https://g.page/cityclinic"]) {
      assert.equal(isGoogleMapsLink(ok), true, ok);
    }
    for (const bad of ["https://maps.example.com/city", "https://facebook.com/clinic", "not a link", "https://google.com/search?q=clinic"]) {
      assert.equal(isGoogleMapsLink(bad), false, bad);
    }
  });

  test("PIN code gives the state and catches the wrong state", async () => {
    assert.equal(stateForPincode("380009"), "Gujarat");
    assert.equal(stateForPincode("400001"), "Maharashtra");
    assert.equal(stateForPincode("110001"), "Delhi");
    assert.equal(stateForPincode("560001"), "Karnataka");
    assert.equal(stateForPincode("500001"), "Telangana");
    assert.equal(stateForPincode("248001"), "Uttarakhand");
    assert.equal(stateForPincode("682551"), "Lakshadweep");
    assert.equal(stateForPincode("012345"), null);
    assert.equal(pincodeStateMismatch("380009", "Kerala"), true);
    assert.equal(pincodeStateMismatch("380009", "Gujarat"), false);
    assert.throws(() => clinicLocation({ addressLine: "3rd floor, CG Road", city: "Ahmedabad", state: "Kerala", pincode: "380009" }), /is in Gujarat, not Kerala/);
    const offline = await lookupPincode("380009", (async () => {
      throw new Error("offline");
    }) as typeof fetch);
    assert.deepEqual(offline, { pincode: "380009", state: "Gujarat", city: null, district: null, areas: [] });
    const online = await lookupPincode("380006", (async () =>
      new Response(JSON.stringify([{ Status: "Success", PostOffice: [{ Name: "Navrangpura", District: "Ahmedabad", State: "Gujarat", Block: "Ahmedabad City" }] }]))) as typeof fetch);
    assert.equal(online.city, "Ahmedabad");
    assert.deepEqual(online.areas, ["Navrangpura"]);
  });
});

describe("signup refuses made-up data, and the mobile code stays off until Meta approves it", () => {
  const auth = createAuthService("signup-checks-secret-0123456789abcdef");
  const fresh = () => {
    const n = String(Date.now()).slice(-6) + String(Math.floor(Math.random() * 90 + 10));
    return { clinicName: `Sunrise Care ${n}`, ownerName: "Dr. Asha Mehta", ownerEmail: `asha.${n}@example.com`, phone: `9${n.slice(0, 9).padEnd(9, "1")}` };
  };
  before(async () => {
    await openDatabase({ ephemeral: true });
    await seedIfEmpty();
  });
  after(async () => closeDatabase());

  test("registration refuses test names and throwaway email", async () => {
    await assert.rejects(auth.registerClinic({ ...fresh(), clinicName: "Test" }), /real name/);
    await assert.rejects(auth.registerClinic({ ...fresh(), ownerName: "asdf" }), /real name/);
    await assert.rejects(auth.registerClinic({ ...fresh(), ownerEmail: "x@mailinator.com" }), /Throwaway/);
  });

  test("mobile code: off by default, required and checked once the template is approved", async () => {
    const input = fresh();
    const result = await auth.registerClinic(input);
    const verified = await auth.verifyEmailCode(input.ownerEmail, result.devCode ?? "");
    const setupToken = (verified as { setupToken: string }).setupToken;
    const sent: string[] = [];
    const off = createSignupPhoneService({ sendOtp: async () => ({ id: "m1" }) }, { secret: "signup-checks-secret-0123456789abcdef", production: false, channel: async () => "email" });
    assert.equal((await off.status(setupToken)).required, false);
    assert.equal((await off.send(setupToken)).sent, false);
    const on = createSignupPhoneService(
      { sendOtp: async (_to: string, code: string) => (sent.push(code), { id: "m2" }) },
      { secret: "signup-checks-secret-0123456789abcdef", production: false, channel: async () => "whatsapp" },
    );
    const status = await on.status(setupToken);
    assert.equal(status.required, true);
    assert.equal(status.verified, false);
    const send = await on.send(setupToken);
    assert.equal(send.sent, true);
    await assert.rejects(on.verify(setupToken, "000000" === sent[0] ? "111111" : "000000"), /not right/);
    assert.deepEqual(await on.verify(setupToken, sent[0]!), { verified: true });
    assert.equal((await on.status(setupToken)).verified, true);
    // With email-only (the template not approved), the password step works as before.
    const done = await auth.setupPassword(setupToken, "Sunrise@2026");
    assert.ok(done.token);
  });
});
