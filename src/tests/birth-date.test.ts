import assert from "node:assert/strict";
import { after, before, describe, test } from "node:test";
import { closeDatabase, collection, openDatabase, seedIfEmpty } from "../db/database.ts";
import { ageFromBirthDate, kolkataToday } from "../lib/dates.ts";
import { findClinicBySlug, updateClinic } from "../repositories/clinic.repository.ts";
import { findPatient } from "../repositories/patient.repository.ts";
import { listDoctors, replaceSchedules, setDoctorDuty } from "../repositories/doctor.repository.ts";
import { addDays } from "../lib/dates.ts";
import { createAuthService } from "../services/clinic/auth.service.ts";
import { createBookingService } from "../services/clinic/booking.service.ts";
import { createQueueService } from "../services/clinic/queue.service.ts";
import { createNotificationService } from "../services/whatsapp/notification.service.ts";

describe("date of birth on the patient", () => {
  const notifications = createNotificationService({ async send() { return { id: `mock_${crypto.randomUUID()}` }; } }, "http://localhost:3000", { enqueue: async () => undefined });
  const booking = createBookingService(notifications);
  const queue = createQueueService(booking, notifications);
  const auth = createAuthService("test-secret-test-secret-test-secret");
  let owner: Awaited<ReturnType<typeof auth.requireStaff>>;
  let clinicId = "";
  let doctorId = "";

  before(async () => {
    await openDatabase({ ephemeral: true });
    await seedIfEmpty();
    clinicId = (await findClinicBySlug("city-clinic"))!.id;
    doctorId = (await listDoctors(clinicId)).find((row) => row.name.includes("Shah"))!.id;
    await replaceSchedules(doctorId, [0, 1, 2, 3, 4, 5, 6].map((weekday) => ({ weekday, startTime: "00:00", endTime: "23:59", maxTokens: 80 })));
    await updateClinic(clinicId, { clinicWeeklyHours: [0, 1, 2, 3, 4, 5, 6].map((weekday) => ({ weekday, closed: false, open24Hours: true, shifts: [] })), clinicHoursConfigured: true });
    owner = await auth.requireStaff(`Bearer ${(await auth.login("owner@cityclinic.test", "owner12345")).token}`);
  });
  after(async () => closeDatabase());

  test("age counts whole years, birthday or not yet", () => {
    assert.equal(ageFromBirthDate("1990-03-15", "2026-03-14"), 35);
    assert.equal(ageFromBirthDate("1990-03-15", "2026-03-15"), 36);
    assert.equal(ageFromBirthDate("2026-04-01", "2026-12-05"), 0, "a baby is 0");
    assert.equal(ageFromBirthDate("2027-01-01", "2026-12-05"), null, "a future date is refused");
    assert.equal(ageFromBirthDate("1850-01-01", "2026-12-05"), null);
    assert.equal(ageFromBirthDate("2026-02-30", "2026-12-05"), null);
  });

  test("a walk-in with a birth date saves it, the age follows it, and a later visit keeps it", async () => {
    const birthDate = "1990-03-15";
    const visit = await queue.walkIn(owner, { doctorId, firstName: "Born", lastName: "Dated", phone: "9822299001", age: 5, birthDate, consent: true, paymentStatus: "pending" });
    const patientId = (visit as { patientId: string }).patientId;
    const saved = await findPatient(clinicId, patientId);
    assert.equal(saved?.birthDate, birthDate);
    assert.equal(saved?.age, ageFromBirthDate(birthDate, kolkataToday()), "the birth date wins over a typed age");

    // Years later the stored age is old, but the patient's age is still right.
    await collection("patients").updateOne({ _id: patientId } as never, { $set: { age: 1 } } as never);
    assert.equal((await findPatient(clinicId, patientId))?.age, ageFromBirthDate(birthDate));

    const lookup = await queue.patientsByPhone(owner, "9822299001");
    assert.equal(lookup.patients[0]?.birthDate, birthDate, "the desk lookup fills it back in");
  });

  test("a wrong birth date is refused", async () => {
    await assert.rejects(
      queue.walkIn(owner, { doctorId, firstName: "Future", phone: "9822299002", birthDate: "2999-01-01", consent: true, paymentStatus: "pending" }),
      /Check the date of birth/,
    );
    await assert.rejects(queue.createPatient(owner, { firstName: "Future", phone: "9822299003", birthDate: "2999-01-01" }), /Check the date of birth/);
  });

  test("registering a child with a birth date sets the age and asks for a guardian", async () => {
    const year = Number(kolkataToday().slice(0, 4)) - 4;
    await assert.rejects(queue.createPatient(owner, { firstName: "Little", phone: "9822299004", birthDate: `${year}-01-01` }), /guardian/);
    const made = await queue.createPatient(owner, { firstName: "Little", phone: "9822299004", birthDate: `${year}-01-01`, guardianName: "Parent" });
    const child = await findPatient(clinicId, made.id);
    assert.equal(child?.birthDate, `${year}-01-01`);
    assert.ok(child?.age === 3 || child?.age === 4);
  });

  test("off duty: patients cannot book or move a visit to the doctor; the desk still can, and the queue keeps going", async () => {
    const day = addDays(kolkataToday(), 2);
    const deskBooked = await queue.walkIn(owner, { doctorId, firstName: "Queue", lastName: "Stays", phone: "9822299010", consent: true, paymentStatus: "pending" });
    const later = await booking.book({ clinicId, doctorId, visitDate: addDays(day, 1), name: "Desk Booked", phone: "+919822299011", age: 40, source: "web", consent: true, patientId: (await queue.createPatient(owner, { firstName: "Desk", lastName: "Booked", phone: "9822299011", age: 40 })).id });
    await setDoctorDuty(clinicId, doctorId, false);
    try {
      await assert.rejects(booking.book({ clinicId, doctorId, visitDate: day, name: "On Whatsapp", phone: "+919822299012", age: 30, source: "whatsapp", consent: true }), /not taking bookings/);
      // A visit the desk booked, moved by the patient (WhatsApp or the change link): refused too.
      await assert.rejects(booking.reschedule(clinicId, later, day), /not taking bookings/);
      // The desk can still move it, and still add walk-ins.
      assert.ok(await booking.reschedule(clinicId, later, day, undefined, undefined, { byDesk: true }));
      assert.ok(await queue.walkIn(owner, { doctorId, firstName: "Late", lastName: "Walkin", phone: "9822299013", consent: true, paymentStatus: "pending" }));
      // No days are offered to patients while off duty.
      assert.deepEqual(await booking.getAvailableDays(clinicId, doctorId, undefined, { forPatients: true }), []);
      // Nobody new is called in while off duty; the call is refused before the visit in the room closes.
      await assert.rejects(queue.nextPatient(owner, doctorId), /off duty/);
      const lateId = (await queue.queue(owner, doctorId, kolkataToday())).waiting.at(-1)!.id;
      await assert.rejects(queue.setStatus(owner, lateId, "in_consultation"), /off duty/);
      // The patients already here are still in the queue.
      const today = await queue.queue(owner, doctorId, kolkataToday());
      const ids = [...(today.nowServing ? [today.nowServing] : []), ...today.waiting].map((card) => card.id);
      assert.ok(ids.includes((deskBooked as { id: string }).id));
    } finally {
      await setDoctorDuty(clinicId, doctorId, true);
    }
    // Back on duty, the next patient is called in.
    assert.ok((await queue.nextPatient(owner, doctorId)).appointmentId);
  });
});
