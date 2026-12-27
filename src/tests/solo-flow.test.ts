import assert from "node:assert/strict";
import { after, before, describe, test } from "node:test";
import { closeDatabase, collection, openDatabase, seedIfEmpty } from "../db/database.ts";
import { PLAN_LIMITS, PLAN_PRICES, planLimitsFor } from "../domain.ts";
import { assertSeatFree } from "../lib/seat-use.ts";
import { kolkataToday } from "../lib/dates.ts";
import { findAppointment } from "../repositories/appointment.repository.ts";
import { findClinicBySlug } from "../repositories/clinic.repository.ts";
import { listDoctors, replaceSchedules } from "../repositories/doctor.repository.ts";
import { createAuthService, runsDeskAlone } from "../services/clinic/auth.service.ts";
import { createBookingService } from "../services/clinic/booking.service.ts";
import { createDoctorService } from "../services/clinic/doctor.service.ts";
import { createStaffService } from "../services/clinic/staff.service.ts";
import { createQueueService } from "../services/clinic/queue.service.ts";
import { createNotificationService } from "../services/whatsapp/notification.service.ts";
import type { WhatsAppProvider } from "../whatsapp/provider.ts";

/**
 * A doctor who works alone: the owner's own login is the doctor, there is no reception, and the
 * line runs itself. Next calls whoever is already in the waiting room; See now takes a walk-in
 * straight into an empty room.
 */
describe("solo doctor: one login, the line runs itself", () => {
  const provider: WhatsAppProvider = { async send() { return { id: `mock_${crypto.randomUUID()}` }; } };
  const notifications = createNotificationService(provider, "http://localhost:3000", { enqueue: async () => undefined });
  const booking = createBookingService(notifications);
  const doctors = createDoctorService(notifications);
  const queue = createQueueService(booking, notifications);
  const staffService = createStaffService();
  const auth = createAuthService("test-secret-test-secret-test-secret");
  const today = kolkataToday();
  let clinicId = "";
  let selfId = "";
  const owner = async () => auth.requireStaff(`Bearer ${(await auth.login("owner@cityclinic.test", "owner12345")).token}`);

  before(async () => {
    await openDatabase({ ephemeral: true });
    await seedIfEmpty();
    clinicId = (await findClinicBySlug("city-clinic"))!.id;
    // Make the seeded clinic a one-person clinic: no reception, no other doctor.
    await collection("staff").updateMany({ clinicId, role: { $ne: "owner" } } as never, { $set: { deletedAt: new Date().toISOString() } });
    await collection("doctors").updateMany({ clinicId } as never, { $set: { deletedAt: new Date().toISOString(), isActive: false } });
    selfId = (await doctors.create(await owner(), { name: "Dr. Solo Owner", self: true, specialty: "GP", avgConsultMinutes: 8 })).id;
    await replaceSchedules(selfId, [0, 1, 2, 3, 4, 5, 6].map((weekday) => ({ weekday, startTime: "00:00", endTime: "23:59", maxTokens: 100 })));
  });
  after(async () => closeDatabase());

  const book = (name: string, phone: string) =>
    booking.book({ clinicId, doctorId: selfId, visitDate: today, name, phone, age: 30, source: "whatsapp", consent: true });

  test("the clinic counts as solo, and the owner's login is the doctor", async () => {
    assert.equal(await runsDeskAlone(clinicId), true);
    assert.equal((await owner()).doctorId, selfId);
    assert.equal((await listDoctors(clinicId)).filter((doctor) => doctor.isActive).length, 1);
  });

  test("See now requires a prescriber with desk access before creating a visit", async () => {
    const actor = await owner();
    const before = await queue.listAppointments(actor, { visitDate: today });
    const request = { doctorId: selfId, name: "Demo Walk", phone: "9844400007", age: 41, consent: true, seeNow: true };
    for (const role of ["receptionist", "doctor"] as const) {
      await assert.rejects(queue.walkIn({ ...actor, role, permissions: role === "doctor" ? ["queue"] : ["queue", "doctorDesk"] }, request), /Doctor Desk access/);
    }
    assert.deepEqual(await queue.listAppointments(actor, { visitDate: today }), before);
  });

  test("Next calls someone already in the waiting room before a booked patient who is not here", async () => {
    const away = await book("Not Here Yet", "+919844400001");
    const here = await book("Already Here", "+919844400002");
    await queue.setStatus(await owner(), here, "arrived");
    const called = await queue.nextPatient(await owner(), selfId);
    assert.equal(called.appointmentId, here, "the arrived patient goes in first");
    assert.equal((await findAppointment(clinicId, away))?.status, "booked", "the absent one keeps their place");
    // Room cleared, nobody else arrived: the booked patient is called (and gets 'your turn').
    const second = await queue.nextPatient(await owner(), selfId);
    assert.equal(second.appointmentId, away);
    await queue.setStatus(await owner(), away, "done");
  });

  test("See now: a walk-in goes straight into the empty room in one step", async () => {
    const result = await queue.walkIn(await owner(), { doctorId: selfId, name: "Walked In", phone: "9844400003", age: 41, consent: true, seeNow: true });
    assert.equal(result.status, "in_consultation");
    assert.equal((await findAppointment(clinicId, result.id))?.status, "in_consultation");
  });

  test("See now works on a closed day and after hours, and sends no queue number; the line still waits for OPD", async () => {
    const hours = [0, 1, 2, 3, 4, 5, 6].map((weekday) => ({ weekday, startTime: "00:00", endTime: "23:59", maxTokens: 100 }));
    const open = await collection("appointments").findOne({ clinicId, status: "in_consultation" } as never);
    await queue.setStatus(await owner(), String(open!._id), "done");
    await replaceSchedules(selfId, hours.filter((row) => row.weekday !== new Date(`${today}T00:00:00Z`).getUTCDay()));
    const patient = { doctorId: selfId, name: "Sunday Patient", phone: "9844400009", age: 50, consent: true };
    await assert.rejects(queue.walkIn(await owner(), patient), /does not work that day/);
    const seen = await queue.walkIn(await owner(), { ...patient, seeNow: true });
    assert.equal(seen.status, "in_consultation");
    assert.equal(await collection("messages").countDocuments({ appointmentId: seen.id, template: "walkin_token" } as never), 0);
    await replaceSchedules(selfId, hours);
  });

  test("See now while someone is in the room is refused, and nothing is saved", async () => {
    const before = await collection("appointments").countDocuments({ clinicId } as never);
    await assert.rejects(
      queue.walkIn(await owner(), { doctorId: selfId, name: "Too Soon", phone: "9844400004", age: 22, consent: true, seeNow: true }),
      { statusCode: 409 },
    );
    assert.equal(await collection("appointments").countDocuments({ clinicId } as never), before);
  });

  test("Solo is its own plan: one doctor, no reception, its own price", () => {
    assert.equal(PLAN_LIMITS.solo.label, "Solo");
    assert.equal(PLAN_LIMITS.solo.maxDoctors, 1);
    assert.equal(PLAN_LIMITS.solo.maxReceptionists, 0);
    assert.equal(PLAN_LIMITS.solo.allowReceptionistLogins, false);
    assert.ok(PLAN_PRICES.solo.INR < PLAN_PRICES.starter.INR);
    // The dearer plan never has less: whatever Solo switches on, Starter has too.
    for (const [key, value] of Object.entries(PLAN_LIMITS.solo)) {
      if (value === true) assert.equal(PLAN_LIMITS.starter[key as keyof typeof PLAN_LIMITS.starter], true, key);
    }
    assert.equal(PLAN_LIMITS.starter.maxDoctors, 2, "Starter takes a second doctor");
    assert.ok(PLAN_LIMITS.starter.maxReceptionists > PLAN_LIMITS.solo.maxReceptionists);
    assert.ok(PLAN_LIMITS.starter.monthlyMessageCredits > PLAN_LIMITS.solo.monthlyMessageCredits);
  });

  test("a one-person clinic can ask for Solo, then grow back to Starter", async () => {
    const settings = await auth.requestPlanChange(await owner(), "solo");
    assert.equal(settings.clinic?.planRequest?.plan, "solo");
    await auth.requestPlanChange(await owner(), "starter");
    assert.equal((await findClinicBySlug("city-clinic"))?.planRequest?.plan, "starter");
  });

  test("a clinic with reception cannot drop to Solo until it removes them", async () => {
    await collection("staff").updateOne({ clinicId, role: "receptionist" } as never, { $set: { deletedAt: null } });
    await assert.rejects(auth.requestPlanChange(await owner(), "solo"), /Remove the other logins in Team/);
    await collection("staff").updateOne({ clinicId, role: "receptionist" } as never, { $set: { deletedAt: new Date().toISOString() } });
  });

  test("a full plan says only what the clinic can do: Solo moves up, a trial pays first, others pay the live price", async () => {
    const before = await findClinicBySlug("city-clinic");
    const seats = planLimitsFor(before).maxDoctors;
    const full = (plan: "solo" | "starter", subscriptionStatus: "active" | "trialing") =>
      collection("clinics").updateOne({ _id: clinicId } as never, { $set: { plan, subscriptionStatus } }).then(() => assertSeatFree(clinicId, "doctors", 50));
    await assert.rejects(full("solo", "active"), (error: Error) => /Move to Starter or Pro/.test(error.message) && !/Extra seats/.test(error.message));
    await assert.rejects(full("starter", "trialing"), /once the plan is paid for/);
    await assert.rejects(full("starter", "active"), /Add one more for ₹599\/month/);
    await collection("clinics").updateOne({ _id: clinicId } as never, { $set: { plan: before!.plan, subscriptionStatus: before!.subscriptionStatus } });
    assert.equal(planLimitsFor(await findClinicBySlug("city-clinic")).maxDoctors, seats);
  });

  test("on the Solo plan, reception is a plan change, not an extra login", async () => {
    await collection("clinics").updateOne({ _id: clinicId } as never, { $set: { plan: "solo" } });
    await assert.rejects(
      staffService.createReceptionist(await owner(), { name: "Desk Person", email: "desk.solo@example.test", password: "Desk-pass-2026!", profile: { phone: "9876500000", joinedOn: today } } as never),
      /Solo has no reception login/,
    );
    await collection("clinics").updateOne({ _id: clinicId } as never, { $set: { plan: "pro" } });
  });

  test("a clinic with reception is not solo: Next keeps the line order", async () => {
    await collection("staff").updateOne({ clinicId, role: "receptionist" } as never, { $set: { deletedAt: null } });
    assert.equal(await runsDeskAlone(clinicId), false);
  });
});
