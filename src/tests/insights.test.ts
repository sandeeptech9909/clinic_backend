import assert from "node:assert/strict";
import { after, before, describe, test } from "node:test";
import { closeDatabase, collection, openDatabase, seedIfEmpty } from "../db/database.ts";
import { DEFAULT_AUTOMATION, type DigitalRx, type StaffRecord } from "../domain.ts";
import { addDays, getClinicToday } from "../lib/dates.ts";
import { doseMessageCount, dosePlan, dosesDue, slotAt, slotsForPattern } from "../lib/dose-schedule.ts";
import { findClinicById, findClinicBySlug } from "../repositories/clinic.repository.ts";
import { listDoctors } from "../repositories/doctor.repository.ts";
import { sendDoseReminders } from "../services/cron/dose-reminders.ts";
import { createLostRevenueService } from "../services/clinic/lost-revenue.service.ts";
import { createPatientBriefService } from "../services/clinic/patient-brief.service.ts";

const staff = (role: StaffRecord["role"], clinicId: string, doctorId: string | null = null) =>
  ({ id: `s-${role}`, clinicId, role, name: role, email: `${role}@x.test`, passwordHash: "", tokenVersion: 0, passwordSet: true, doctorId, deletedAt: null }) as StaffRecord;

type Sent = { template: string; params: string[]; to: string; appointmentId: string | null };
function fakeNotifications() {
  const sent: Sent[] = [];
  return {
    sent,
    service: {
      async queueTemplate(input: Sent) {
        sent.push(input);
        return { id: `m${sent.length}`, created: true };
      },
      async deliverQueued() {},
    } as never,
  };
}

const rx = (medicines: DigitalRx["medicines"], extra: Partial<DigitalRx> = {}): DigitalRx => ({ doctorName: "Dr. Mehta", medicines, ...extra });
const med = (medicineName: string, pattern: string | null, days: number | null, more: Partial<DigitalRx["medicines"][number]> = {}) => ({
  medicineName,
  dosage: "",
  duration: days ? `${days} days` : "",
  instruction: "",
  pattern,
  days,
  ...more,
});

describe("dose schedule", () => {
  test("patterns become slots; zeros, SOS and odd text do not", () => {
    assert.deepEqual(slotsForPattern("1-0-1").map((row) => row.slot), ["morning", "night"]);
    assert.deepEqual(slotsForPattern("½-1-0").map((row) => row.slot), ["morning", "afternoon"]);
    assert.deepEqual(slotsForPattern("1-1-1-1").map((row) => row.slot), ["morning", "afternoon", "evening", "night"]);
    assert.deepEqual(slotsForPattern("SOS"), []);
    assert.deepEqual(slotsForPattern("0-0-0"), []);
    assert.deepEqual(slotsForPattern("twice daily"), []);
  });

  test("a pattern in the dosage counts; no pattern or no days is skipped", () => {
    const plan = dosePlan(rx([med("Pan 40", null, 5, { dosage: "1-0-0 before food" }), med("Crocin", "SOS", 3), med("Vit D", "1-0-0", null)]));
    assert.deepEqual(plan.rows.map((row) => row.name), ["Pan 40"]);
    assert.deepEqual(plan.skipped, ["Crocin", "Vit D"]);
  });

  test("what is due in a slot, within the course only, and the message count", () => {
    const course = rx([med("Paracetamol", "1-0-1", 3, { timing: "after_food" }), med("Pan 40", "1-0-0", 5, { timing: "before_food" })]);
    assert.equal(dosesDue(course, "2026-11-01", "2026-11-01", "morning"), "Paracetamol (1, after food); Pan 40 (1, before food)");
    assert.equal(dosesDue(course, "2026-11-01", "2026-11-04", "morning"), "Pan 40 (1, before food)");
    assert.equal(dosesDue(course, "2026-11-01", "2026-11-04", "night"), "");
    assert.equal(dosesDue(course, "2026-11-01", "2026-11-06", "morning"), "");
    assert.equal(dosesDue(course, "2026-11-01", "2026-10-31", "morning"), "");
    // Days 1-3: morning and night; days 4-5: morning only.
    assert.equal(doseMessageCount(course), 3 * 2 + 2);
    assert.equal(doseMessageCount(rx([med("Long", "1-0-1", 90)])), 60, "capped at 30 days");
  });

  test("send windows are the hour after each slot", () => {
    assert.equal(slotAt(8 * 60), "morning");
    assert.equal(slotAt(8 * 60 + 59), "morning");
    assert.equal(slotAt(9 * 60), null);
    assert.equal(slotAt(21 * 60 + 30), "night");
    assert.equal(slotAt(3 * 60), null);
  });
});

describe("insights on a clinic", () => {
  let clinicId = "";
  let today = "";
  let mehta = "";
  let patientId = "";
  let otherId = "";
  let thirdId = "";

  before(async () => {
    await openDatabase({ ephemeral: true });
    await seedIfEmpty();
    const clinic = (await findClinicBySlug("city-clinic"))!;
    clinicId = clinic.id;
    today = getClinicToday(clinic.timezone);
    await collection("clinics").updateOne({ _id: clinicId } as never, { $set: { plan: "pro", automation: { ...DEFAULT_AUTOMATION, doseReminders: true } } } as never);
    mehta = (await listDoctors(clinicId)).find((d) => d.name.includes("Mehta"))!.id;
    await collection("doctors").updateOne({ _id: mehta } as never, { $set: { consultationFee: 500, followUpFee: 300 } } as never);
    const patients = await collection<{ _id: string }>("patients").find({ clinicId, deletedAt: null } as never).limit(3).toArray();
    patientId = patients[0]!._id;
    otherId = patients[1]!._id;
    thirdId = patients[2]!._id;
    const ids = [patientId, otherId, thirdId];
    await collection("patients").updateMany({ _id: { $in: ids } } as never, { $unset: { messagingOptOutAt: "" } } as never);
    await collection("appointments").deleteMany({ clinicId, patientId: { $in: ids } } as never);
    const base = { clinicId, doctorId: mehta, deletedAt: null, createdAt: new Date().toISOString(), source: "walkin", priority: "normal" };
    await collection("appointments").insertMany([
      // Seen 20 days ago with a follow-up 10 days ago that never happened.
      {
        _id: "v-old",
        ...base,
        patientId,
        tokenNo: 1,
        visitDate: addDays(today, -20),
        status: "done",
        followUpDate: addDays(today, -10),
        followUpStatus: "recalled",
        vitals: { bpSystolic: 150, bpDiastolic: 95, pulse: 80, weightKg: 70 },
        digitalRx: rx([med("Amlodipine 5", "1-0-0", 60)], { diagnosis: "Hypertension", followUpDays: 10 }),
      },
      // A third patient's follow-up a week ago, never booked.
      { _id: "v-fu", ...base, patientId: thirdId, tokenNo: 6, visitDate: addDays(today, -14), status: "done", followUpDate: addDays(today, -7), followUpStatus: "pending" },
      // The other patient missed a visit and also came back later: nothing lost.
      { _id: "v-miss-back", ...base, patientId: otherId, tokenNo: 2, visitDate: addDays(today, -15), status: "no_show" },
      { _id: "v-back", ...base, patientId: otherId, tokenNo: 3, visitDate: addDays(today, -12), status: "done" },
      // ...and then missed again, never rebooked.
      { _id: "v-miss", ...base, patientId: otherId, tokenNo: 4, visitDate: addDays(today, -5), status: "no_show", consultationFee: 450 },
      // Today's visit with dose reminders on.
      {
        _id: "v-today",
        ...base,
        patientId,
        tokenNo: 5,
        visitDate: today,
        status: "done",
        vitals: { bpSystolic: 132, bpDiastolic: 84 },
        digitalRx: rx([med("Paracetamol", "1-0-1", 3, { timing: "after_food" })], { doseReminders: true }),
      },
    ] as never);
  });

  after(async () => closeDatabase());

  test("dose reminders: one per slot, never twice, only with the switch on", async () => {
    const clinic = (await findClinicById(clinicId))!;
    const fake = fakeNotifications();
    assert.equal(await sendDoseReminders(fake.service, clinic, { date: today, minutes: 8 * 60 + 5 }), 1);
    assert.equal(fake.sent[0]!.template, "medicine_dose_reminder");
    assert.equal(fake.sent[0]!.params[1], "morning");
    assert.equal(fake.sent[0]!.params[2], "Mehta");
    assert.match(fake.sent[0]!.params[3]!, /Paracetamol \(1, after food\)/);
    assert.equal(await sendDoseReminders(fake.service, clinic, { date: today, minutes: 8 * 60 + 30 }), 0, "the slot was taken");
    assert.equal(await sendDoseReminders(fake.service, clinic, { date: today, minutes: 13 * 60 + 40 }), 0, "nothing due in the afternoon");
    assert.equal(await sendDoseReminders(fake.service, clinic, { date: addDays(today, 3), minutes: 21 * 60 + 5 }), 0, "the course has ended");
    assert.equal(await sendDoseReminders(fake.service, { ...clinic, automation: { ...clinic.automation, doseReminders: false } }, { date: addDays(today, 1), minutes: 8 * 60 + 5 }), 0);
    assert.equal(fake.sent.length, 1);
  });

  test("lost revenue: missed follow-ups and missed visits with their fees", async () => {
    const lost = createLostRevenueService(fakeNotifications().service);
    const report = await lost.report(staff("owner", clinicId), 30);
    const ids = report.items.map((item) => `${item.kind}:${item.id}`);
    assert.ok(ids.includes("followup:v-fu"));
    assert.ok(!ids.includes("followup:v-old"), "that patient came back today");
    assert.ok(ids.includes("noshow:v-miss"));
    assert.ok(!ids.includes("noshow:v-miss-back"), "the patient came back after that one");
    assert.equal(report.items.find((item) => item.id === "v-fu")!.value, 300, "follow-up fee");
    assert.equal(report.items.find((item) => item.id === "v-miss")!.value, 450, "the visit's own fee");
    assert.equal(report.kinds.followup.count, 1);
    assert.ok(report.total >= 750);
    await assert.rejects(lost.report(staff("receptionist", clinicId), 30), /owner/);
    await assert.rejects(lost.report(staff("owner", clinicId), 45), /30, 60, 90/);
  });

  test("asking patients back: once a week, only for what the report shows", async () => {
    const fake = fakeNotifications();
    const lost = createLostRevenueService(fake.service);
    const first = await lost.recall(
      staff("owner", clinicId),
      [
        { kind: "followup", id: "v-fu" },
        { kind: "noshow", id: "v-miss" },
        { kind: "noshow", id: "not-a-visit" },
        { kind: "followup", id: "v-fu" },
      ],
      30,
    );
    assert.deepEqual(first, { ok: true, sent: 2, skipped: 1 });
    assert.deepEqual(fake.sent.map((row) => row.template).sort(), ["follow_up_recall", "no_show_rebook"]);
    assert.ok(fake.sent.every((row) => row.appointmentId === null));
    const again = await lost.recall(staff("owner", clinicId), [{ kind: "followup", id: "v-fu" }], 30);
    assert.deepEqual(again, { ok: true, sent: 0, skipped: 1 });
    const report = await lost.report(staff("owner", clinicId), 30);
    assert.ok(report.items.find((item) => item.id === "v-fu")!.recalledAt);
    await assert.rejects(lost.recall(staff("doctor", clinicId, mehta), [{ kind: "followup", id: "v-fu" }], 30), /owner/);
  });

  test("the patient brief: past visits, running medicines, trends", async () => {
    const brief = await createPatientBriefService().brief(staff("doctor", clinicId, mehta), patientId, "v-today");
    assert.deepEqual(brief.lastVisits.map((visit) => visit.id), ["v-old"], "today's visit is not 'past'");
    assert.equal(brief.lastVisits[0]!.diagnosis, "Hypertension");
    assert.deepEqual(brief.currentMeds.map((row) => row.name), ["Amlodipine 5"]);
    const bp = brief.trends.find((row) => row.kind === "bp")!;
    assert.equal(bp.latest, "132/84");
    assert.equal(bp.points.length, 2);
    assert.equal(bp.direction, "down");
    assert.ok(brief.due.some((line) => /Follow-up was due/.test(line)));
    await assert.rejects(createPatientBriefService().brief(staff("collector", clinicId), patientId), /clinic desk/);
  });
});
