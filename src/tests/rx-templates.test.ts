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

  test("a sample PDF needs prescriber access and never saves a prescription", async () => {
    await assert.rejects(rx.previewPdf(desk, fever), { statusCode: 403 });
    const before = await rx.list(doctor);
    const pdf = await rx.previewPdf(doctor, fever);
    assert.equal(pdf.subarray(0, 5).toString(), "%PDF-");
    assert.deepEqual(await rx.list(doctor), before);
  });

  test("a doctor saves a template and sees it, with the clinic's shared ones; reception cannot", async () => {
    const made = await rx.create(doctor, fever);
    assert.equal(made.doctorId, doctor.doctorId, "a doctor's template is their own");
    assert.equal(made.medicines.length, 2);
    const structured = await rx.create(doctor, {
      name: "Structured",
      medicines: [{ medicineName: "Tab. Dolo 650", dosage: "1 Tab", duration: "3 Days", instruction: "1-0-1 · After food", pattern: "1-0-1", timing: "after_food", days: 3 }],
    });
    assert.deepEqual(
      { pattern: structured.medicines[0]!.pattern, timing: structured.medicines[0]!.timing, days: structured.medicines[0]!.days },
      { pattern: "1-0-1", timing: "after_food", days: 3 },
      "a template keeps the dose pattern, timing and days",
    );
    await rx.remove(doctor, structured.id);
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
    await assert.rejects(rx.used(doctor, forOther.id), { statusCode: 404 });
    const other = { ...doctor, doctorId: otherDoctorId };
    const personal = await rx.create(doctor, { ...shared, name: "Personal copy", shared: true });
    assert.equal(personal.doctorId, doctor.doctorId);
    await rx.update(doctor, personal.id, { ...personal, advice: "Personal note" });
    const visible = (await rx.list(other)).templates;
    assert.ok(!visible.some(row => row.id === personal.id));
    assert.equal(visible.find(row => row.id === shared.id)?.advice, shared.advice);
    await rx.remove(doctor, personal.id);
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

  test("rx help learns the doctor's habits per diagnosis and finds medicines still running", async () => {
    const book = (visitDate: string, phone: string) =>
      booking.book({ clinicId, doctorId: doctor.doctorId!, visitDate, name: `Habit ${phone.slice(-3)}`, phone, age: 40, guardianName: null, source: "whatsapp", consent: true });
    const para = { medicineName: "Tab. Dolo 650", dosage: "1 Tab", duration: "3 Days", instruction: "1-0-1", pattern: "1-0-1", timing: "after_food" as const, days: 3 };
    const cetirizine = { medicineName: "Tab. Cetirizine 10mg", dosage: "1 Tab", duration: "5 Days", instruction: "0-0-1", pattern: "0-0-1", timing: "bedtime" as const, days: 5 };
    const once = { medicineName: "Syp. Rare Tonic", dosage: "10 ml", duration: "5 Days", instruction: "1-0-0", days: 5 };
    const amlo = { medicineName: "Tab. Amlodipine 5mg", dosage: "1 Tab", duration: "30 Days", instruction: "1-0-0", pattern: "1-0-0", days: 30 };
    const save = (id: string, rx: { diagnosis: string; medicines: object[]; advice?: string; followUpDays?: number }) =>
      savePrescription(id, { doctorId: doctor.doctorId!, doctorName: "Dr. Mehta", createdAt: new Date().toISOString(), ...rx } as never);

    const a = await book(today, "+919811177101");
    const b = await book(today, "+919811177102");
    const c = await book(today, "+919811177103");
    await save(a, { diagnosis: "Viral Fever", medicines: [para, cetirizine, once], advice: "Fluids and rest", followUpDays: 5 });
    await save(b, { diagnosis: "viral fever.", medicines: [para, cetirizine], advice: "Fluids and rest", followUpDays: 5 });
    await save(c, { diagnosis: "Viral fever", medicines: [para], advice: "Steam", followUpDays: 3 });

    // The same patient back in 10 days: the 30-day BP tablet is still running, the 3-day course is not.
    const patientVisit = await book(today, "+919811177104");
    await save(patientVisit, { diagnosis: "Hypertension", medicines: [amlo, para], followUpDays: 30 });
    const back = await book(addDays(today, 10), "+919811177104");

    const help = await rx.forVisit(doctor, back);
    const fever = help.patterns.find((row) => row.diagnosis.toLowerCase().startsWith("viral fever"));
    assert.ok(fever, "spelling and case of the diagnosis do not split it");
    assert.equal(fever.count, 3);
    assert.deepEqual(
      fever.medicines.map((row) => row.medicineName),
      ["Tab. Dolo 650", "Tab. Cetirizine 10mg"],
      "medicines in at least half of the prescriptions, most used first; a one-off is left out",
    );
    assert.equal(fever.advice, "Fluids and rest");
    assert.equal(fever.followUpDays, 5);

    assert.deepEqual(help.running.map((row) => row.item.medicineName), ["Tab. Amlodipine 5mg"], "only the course with days left");
    assert.equal(help.running[0]!.until, addDays(today, 29));
    assert.equal(help.running[0]!.item.pattern, "1-0-0", "comes back with its dose, ready to continue");
    assert.equal(help.usualFollowUpDays, 5, "the follow-up this doctor gives most");
  });

  test("a child's dose is never offered as the doctor's habit for an adult", async () => {
    const syrup = { medicineName: "Syp. Child Paracetamol", dosage: "5 ml", duration: "3 Days", instruction: "SOS", days: 3 };
    const tablet = { medicineName: "Tab. Adult Paracetamol", dosage: "1 Tab", duration: "3 Days", instruction: "1-1-1", days: 3 };
    const visit = async (phone: string, age: number, medicines: object[]) => {
      const id = await booking.book({ clinicId, doctorId: doctor.doctorId!, visitDate: addDays(today, 1), name: `Age ${phone.slice(-3)}`, phone, age, guardianName: age < 18 ? "Meena Shah" : null, source: "whatsapp", consent: true });
      if (medicines.length) await savePrescription(id, { doctorId: doctor.doctorId!, doctorName: "Dr. Mehta", createdAt: new Date().toISOString(), diagnosis: "Seasonal flu", medicines } as never);
      return id;
    };
    await visit("+919811177201", 5, [syrup]);
    await visit("+919811177202", 5, [syrup]);
    await visit("+919811177203", 40, [tablet]);
    const adult = await rx.forVisit(doctor, await visit("+919811177204", 34, []));
    const flu = adult.patterns.find((row) => row.diagnosis === "Seasonal flu");
    assert.equal(flu?.count, 1);
    assert.deepEqual(flu?.medicines.map((row) => row.medicineName), ["Tab. Adult Paracetamol"]);
    assert.ok(!adult.frequent.some((row) => row.medicineName === "Syp. Child Paracetamol"));
    // For a child the list still helps: the desk empties every dose there.
    const child = await rx.forVisit(doctor, await visit("+919811177205", 6, []));
    assert.ok(child.frequent.some((row) => row.medicineName === "Syp. Child Paracetamol"));
  });

  test("a prescription keeps its group and the ready one it came from; an older desk does not clear them", async () => {
    const made = await rx.create(doctor, { ...fever, name: "Skin rash", group: "skin", fromReady: "ready-allergy" });
    assert.equal(made.group, "skin");
    assert.equal(made.fromReady, "ready-allergy");
    const later = await rx.update(doctor, made.id, { ...fever, name: "Skin rash 2" });
    assert.equal(later.group, "skin");
    assert.equal(later.fromReady, "ready-allergy");
    assert.equal((await rx.update(doctor, made.id, { ...fever, name: "Skin rash 2", group: "general" })).group, "general");
    await rx.remove(doctor, made.id);
  });

  test("a ready prescription is taken off by a doctor for themselves, by the owner for all, and comes back", async () => {
    const seen = async (staff: StaffRecord, doctorId?: string) => (await rx.list(staff, doctorId)).hiddenReady;
    await assert.rejects(rx.hideReady(desk, "ready-fever", { hidden: true }), { statusCode: 403 });
    await rx.hideReady(doctor, "ready-fever", { hidden: true, doctorId: otherDoctorId });
    await rx.hideReady(doctor, "ready-fever", { hidden: true });
    assert.deepEqual(await seen(doctor), [{ id: "ready-fever", doctorId: doctor.doctorId }], "once, and only for that doctor");
    assert.deepEqual(await seen(owner, otherDoctorId), []);
    await rx.hideReady(owner, "ready-cold", { hidden: true });
    assert.deepEqual(await seen(owner, otherDoctorId), [{ id: "ready-cold", doctorId: null }]);
    await rx.hideReady(doctor, "ready-cold", { hidden: false });
    assert.equal((await seen(doctor)).length, 2, "a doctor cannot undo the owner's choice");
    await rx.hideReady(owner, "ready-cold", { hidden: false });
    await rx.hideReady(doctor, "ready-fever", { hidden: false });
    assert.deepEqual(await seen(doctor), []);
    await assert.rejects(rx.hideReady(owner, "ready-cold", { hidden: true, doctorId: "nobody" }), { statusCode: 404 });
  });
});
