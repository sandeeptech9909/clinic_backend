import assert from "node:assert/strict";
import { after, before, describe, test } from "node:test";
import { closeDatabase, openDatabase, seedIfEmpty } from "../db/database.ts";
import type { StaffRecord } from "../domain.ts";
import { addDays, kolkataToday } from "../lib/dates.ts";
import { savePrescription } from "../repositories/appointment.repository.ts";
import { findClinicBySlug } from "../repositories/clinic.repository.ts";
import { listDoctors, replaceSchedules } from "../repositories/doctor.repository.ts";
import { createBookingService } from "../services/booking.service.ts";
import { createAuthService } from "../services/clinic/auth.service.ts";
import { createRxTemplateService } from "../services/clinic/rx-template.service.ts";
import { createNotificationService } from "../services/notification.service.ts";
import { createMockProvider } from "../whatsapp/mock.ts";

describe("prescription templates and repeat last Rx", () => {
  const auth = createAuthService("test-secret-test-secret-test-secret");
  const rx = createRxTemplateService();
  const booking = createBookingService(createNotificationService(createMockProvider(), "http://localhost:3000", { enqueue: async () => undefined }));
  const today = kolkataToday();
  let clinicId = "";
  let doctor: StaffRecord;
  let owner: StaffRecord;
  let desk: StaffRecord;
  let otherDoctorId = "";
  const signIn = async (email: string, password: string) => auth.requireStaff(`Bearer ${(await auth.login(email, password)).token}`);
  const fever = {
    name: "Viral fever",
    diagnosis: "Acute viral fever",
    advice: "Plenty of fluids, rest",
    followUpDays: 5,
    medicines: [
      { medicineName: "Tab. Paracetamol 650mg", dosage: "1 Tab", duration: "3 Days", instruction: "TDS after food" },
      { medicineName: "Tab. Cetirizine 10mg", dosage: "1 Tab", duration: "5 Days", instruction: "HS" },
    ],
  };

  before(async () => {
    await openDatabase({ ephemeral: true });
    await seedIfEmpty();
    clinicId = (await findClinicBySlug("city-clinic"))!.id;
    doctor = await signIn("doctor@cityclinic.test", "doctor12345");
    owner = await signIn("owner@cityclinic.test", "owner12345");
    desk = await signIn("desk@cityclinic.test", "desk12345");
    otherDoctorId = (await listDoctors(clinicId)).find((row) => row.id !== doctor.doctorId)!.id;
    await replaceSchedules(
      doctor.doctorId!,
      [0, 1, 2, 3, 4, 5, 6].map((weekday) => ({ weekday, startTime: "00:00", endTime: "23:59", maxTokens: 40 })),
    );
  });

  after(async () => closeDatabase());

  test("a doctor saves a template and sees it, with the clinic's shared ones; reception cannot", async () => {
    const made = await rx.create(doctor, fever);
    assert.equal(made.doctorId, doctor.doctorId, "a doctor's template is their own");
    assert.equal(made.medicines.length, 2);
    await assert.rejects(rx.create(doctor, fever), /already exists/);
    await assert.rejects(rx.create(doctor, { name: "Empty", medicines: [] }), /at least one medicine/);
    await assert.rejects(rx.list(desk), { statusCode: 403 });

    const shared = await rx.create(owner, { name: "BP follow-up", medicines: [{ medicineName: "Tab. Amlodipine 5mg", dosage: "1 Tab", duration: "30 Days", instruction: "OD" }], shared: true });
    assert.equal(shared.doctorId, null);
    const forOther = await rx.create(owner, { name: "Only theirs", diagnosis: "x", medicines: [], doctorId: otherDoctorId });

    const mine = (await rx.list(doctor)).templates.map((row) => row.name);
    assert.ok(mine.includes("Viral fever") && mine.includes("BP follow-up"));
    assert.ok(!mine.includes("Only theirs"), "another doctor's template stays theirs");
    // A doctor cannot change a shared template or another doctor's.
    await assert.rejects(rx.update(doctor, shared.id, { ...fever, name: "Mine now" }), /owner/);
    await assert.rejects(rx.remove(doctor, forOther.id), /owner/);
    // Most used first.
    await rx.used(doctor, shared.id);
    assert.equal((await rx.list(doctor)).templates[0]!.name, "BP follow-up");
    const renamed = await rx.update(doctor, made.id, { ...fever, name: "Fever (adult)" });
    assert.equal(renamed.name, "Fever (adult)");
    await rx.remove(owner, forOther.id);
  });

  test("repeat last Rx: the patient's previous prescription at this clinic, and the doctor's usual medicines", async () => {
    const book = (visitDate: string) =>
      booking.book({ clinicId, doctorId: doctor.doctorId!, visitDate, name: "Repeat Patient", phone: "+919811177001", age: 52, guardianName: null, source: "whatsapp", consent: true });
    const first = await book(today);
    const second = await book(addDays(today, 3));
    assert.equal((await rx.forVisit(doctor, second)).last, null, "no prescription yet");
    await savePrescription(first, { doctorId: doctor.doctorId!, doctorName: "Dr. Mehta", createdAt: new Date().toISOString(), ...fever });
    const help = await rx.forVisit(doctor, second);
    assert.equal(help.last?.appointmentId, first);
    assert.equal(help.last?.visitDate, today);
    assert.deepEqual(help.last?.rx.medicines.map((row) => row.medicineName), fever.medicines.map((row) => row.medicineName));
    assert.ok(help.frequent.some((row) => row.medicineName === "Tab. Paracetamol 650mg"), "the doctor's usual medicines");
    // The first visit has no earlier prescription of its own.
    assert.equal((await rx.forVisit(doctor, first)).last, null);
    await assert.rejects(rx.forVisit(desk, second), { statusCode: 403 });
  });
});
