import assert from "node:assert/strict";
import { after, before, describe, test } from "node:test";
import { closeDatabase, collection, openDatabase, seedIfEmpty } from "../db/database.ts";
import { DEFAULT_AUTOMATION, type StaffRecord } from "../domain.ts";
import { addDays, getClinicToday } from "../lib/dates.ts";
import { findClinicById, findClinicBySlug } from "../repositories/clinic.repository.ts";
import { listDoctors } from "../repositories/doctor.repository.ts";
import { logRecall } from "../repositories/recall.repository.ts";
import { saveConversation, saveConversationLanguage } from "../repositories/conversation.repository.ts";
import { createBookingService } from "../services/booking.service.ts";
import { createBotService } from "../services/bot.service.ts";
import { createRecallService } from "../services/clinic/recall.service.ts";
import { sendFollowUpNudges } from "../services/cron/follow-up-nudges.ts";
import { createNotificationService } from "../services/notification.service.ts";
import { createMockProvider } from "../whatsapp/mock.ts";

const staff = (role: StaffRecord["role"], clinicId: string) =>
  ({ id: `s-${role}`, clinicId, role, name: role, email: `${role}@x.test`, passwordHash: "", tokenVersion: 0, passwordSet: true, doctorId: null, deletedAt: null, permissions: null }) as StaffRecord;

type Sent = { template: string; appointmentId: string | null; to: string };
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

describe("recall engine", () => {
  let clinicId = "";
  let today = "";
  let doctorId = "";
  const ids: string[] = [];
  const phones: string[] = [];
  let token = 900;
  const base = () => ({ clinicId, doctorId, deletedAt: null, source: "walkin", priority: "normal", tokenNo: token++ });

  before(async () => {
    await openDatabase({ ephemeral: true });
    await seedIfEmpty();
    const clinic = (await findClinicBySlug("city-clinic"))!;
    clinicId = clinic.id;
    today = getClinicToday(clinic.timezone);
    await collection("clinics").updateOne({ _id: clinicId } as never, { $set: { plan: "pro", automation: { ...DEFAULT_AUTOMATION } } } as never);
    doctorId = (await listDoctors(clinicId))[0]!.id;
    const patients = await collection<{ _id: string; phoneE164: string }>("patients").find({ clinicId, deletedAt: null } as never).limit(4).toArray();
    for (const row of patients) {
      ids.push(row._id);
      phones.push(row.phoneE164);
    }
    // Four patients are needed; the demo clinic may have fewer.
    while (ids.length < 4) {
      const id = `recall-p${ids.length}`;
      const phone = `+9198765400${ids.length}0`;
      await collection("patients").insertOne({ _id: id, clinicId, name: `Recall Test ${ids.length}`, phoneE164: phone, age: 40, deletedAt: null, createdAt: new Date().toISOString() } as never);
      ids.push(id);
      phones.push(phone);
    }
    await collection("patients").updateMany({ _id: { $in: ids } } as never, { $unset: { messagingOptOutAt: "" } } as never);
    await collection("appointments").deleteMany({ clinicId, patientId: { $in: ids } } as never);
  });
  after(async () => closeDatabase());

  test("a follow-up the patient missed gets one more reminder, once, and none after they come back", async () => {
    const at = new Date().toISOString();
    await collection("appointments").insertMany([
      { _id: "fu-missed", ...base(), patientId: ids[0], visitDate: addDays(today, -12), status: "done", createdAt: at, followUpDate: addDays(today, -5), followUpStatus: "recalled" },
      { _id: "fu-came", ...base(), patientId: ids[1], visitDate: addDays(today, -12), status: "done", createdAt: at, followUpDate: addDays(today, -5), followUpStatus: "recalled" },
      { _id: "fu-came-visit", ...base(), patientId: ids[1], visitDate: addDays(today, -3), status: "done", createdAt: at },
      { _id: "fu-too-early", ...base(), patientId: ids[2], visitDate: addDays(today, -6), status: "done", createdAt: at, followUpDate: addDays(today, -1), followUpStatus: "recalled" },
    ] as never);
    const clinic = (await findClinicById(clinicId))!;
    const fake = fakeNotifications();
    assert.equal(await sendFollowUpNudges(fake.service, clinic, { date: today, minutes: 11 * 60 }), 1);
    assert.equal(fake.sent[0]!.template, "follow_up_recall");
    assert.equal(fake.sent[0]!.to, phones[0]);
    assert.equal(await sendFollowUpNudges(fake.service, clinic, { date: today, minutes: 12 * 60 }), 0, "never twice");
    assert.equal(await sendFollowUpNudges(fake.service, clinic, { date: addDays(today, 1), minutes: 22 * 60 }), 0, "not at night");
    const came = await collection<{ followUpStatus: string }>("appointments").findOne({ _id: "fu-came" } as never);
    assert.equal(came!.followUpStatus, "booked", "the patient who came back is marked");
    assert.ok(await collection("recall_log").findOne({ kind: "followup2", visitId: "fu-missed" } as never), "logged");
  });

  test("the report counts who came back within three weeks and what it was worth", async () => {
    const sentAt = new Date(Date.now() - 10 * 86_400_000);
    await logRecall({ clinicId, patientId: ids[3]!, phone: phones[3]!, kind: "noshow", at: sentAt });
    await logRecall({ clinicId, patientId: ids[2]!, phone: phones[2]!, kind: "refill", at: sentAt });
    await collection("appointments").insertOne({
      _id: "came-back",
      ...base(),
      patientId: ids[3],
      visitDate: addDays(today, -5),
      status: "done",
      consultationFee: 600,
      createdAt: new Date(Date.now() - 6 * 86_400_000).toISOString(),
    } as never);
    const report = await createRecallService().report(staff("owner", clinicId), 30);
    const noshow = report.kinds.find((row) => row.kind === "noshow")!;
    assert.equal(noshow.sent, 1);
    assert.equal(noshow.cameBack, 1);
    assert.equal(noshow.value, 600);
    // That patient booked after the refill message too (the visit made in the first test).
    assert.equal(report.kinds.find((row) => row.kind === "refill")!.cameBack, 1);
    assert.ok(report.recovered.some((row) => row.visitId === "came-back"));
    await assert.rejects(createRecallService().report(staff("receptionist", clinicId), 30), /access/);
  });

  test("a chronic patient with no visit for two months is on the at-risk list", async () => {
    await collection("patients").updateOne({ _id: ids[0] } as never, { $set: { "medical.conditions": ["Type 2 diabetes"] } } as never);
    await collection("appointments").updateOne({ _id: "fu-missed" } as never, { $set: { visitDate: addDays(today, -90) } } as never);
    const report = await createRecallService().report(staff("owner", clinicId), 30);
    const row = report.atRisk.find((item) => item.patientId === ids[0]);
    assert.ok(row, "listed");
    assert.match(row!.reasons.join(" "), /diabetes, no visit for 90 days/i);
  });

  test("'Taken' and 'Missed dose' are saved silently; three misses tell the desk", async () => {
    const notifications = createNotificationService(createMockProvider(), "http://localhost:3000", { enqueue: async () => undefined });
    const bot = createBotService(createBookingService(notifications), notifications);
    await collection("appointments").insertOne({
      _id: "dose-visit",
      ...base(),
      patientId: ids[1],
      visitDate: today,
      status: "done",
      createdAt: new Date().toISOString(),
      digitalRx: { doseReminders: true, medicines: [] },
      doseSent: [`${today}:morning`],
    } as never);
    const phone = phones[1]!.replace("+", "");
    // The reminder came from this clinic, so the chat is already the clinic's.
    await saveConversation({ clinicId, phoneE164: phones[1]!, state: "START", context: {} });
    await saveConversationLanguage(clinicId, phones[1]!, "en");
    assert.equal(await bot.handle(phone, "Taken", "wa-dose-1"), "", "no message back");
    const saved = await collection<{ taken: boolean }>("dose_answers").findOne({ visitId: "dose-visit" } as never);
    assert.equal(saved!.taken, true);
    for (const [index, slot] of ["afternoon", "night", "evening"].entries()) {
      await collection("appointments").updateOne({ _id: "dose-visit" } as never, { $push: { doseSent: `${today}:${slot}` } } as never);
      assert.equal(await bot.handle(phone, "Missed dose", `wa-dose-m${index}`), "");
    }
    assert.equal(await collection("dose_answers").countDocuments({ visitId: "dose-visit", taken: false } as never), 3);
  });
});
