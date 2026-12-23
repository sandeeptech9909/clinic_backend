import assert from "node:assert/strict";
import { after, before, beforeEach, describe, test } from "node:test";
import { closeDatabase, collection, openDatabase, seedIfEmpty } from "../db/database.ts";
import { addDays, kolkataToday } from "../lib/dates.ts";
import { clinicVersions, resetSyncMemory } from "../lib/sync-cache.ts";
import { findClinicBySlug } from "../repositories/clinic.repository.ts";
import { hardDeleteDoctor } from "../repositories/clinic-lifecycle.repository.ts";
import { listDoctors, replaceSchedules } from "../repositories/doctor.repository.ts";
import { countFailedSince } from "../repositories/message.repository.ts";
import { softDeletePatient } from "../repositories/patient.repository.ts";
import { createBookingService } from "../services/clinic/booking.service.ts";
import { startChangeFeed } from "../services/sync/change-feed.ts";
import { createNotificationService } from "../services/whatsapp/notification.service.ts";
import type { OutboundMessage, WhatsAppProvider } from "../whatsapp/provider.ts";

describe("a message waiting in the queue is checked again before it goes", () => {
  const sent: OutboundMessage[] = [];
  const provider: WhatsAppProvider = {
    async send(message) {
      sent.push(message);
      return { id: `mock_${crypto.randomUUID()}` };
    },
  };
  // Redis holds the job and nothing has sent it yet.
  const notifications = createNotificationService(provider, "https://clinicturn.com", { enqueue: async () => undefined });
  const booking = createBookingService(notifications);
  const messages = () => collection<{ _id: string; appointmentId: string; template: string; status: string; error: string | null }>("messages");
  const tomorrow = addDays(kolkataToday(), 1);
  let clinicId = "";
  let doctorId = "";
  let counter = 0;

  before(async () => {
    await openDatabase({ ephemeral: true });
    await seedIfEmpty();
    clinicId = (await findClinicBySlug("city-clinic"))!.id;
    doctorId = (await listDoctors(clinicId)).find((doctor) => doctor.name.includes("Mehta"))!.id;
    await replaceSchedules(doctorId, [0, 1, 2, 3, 4, 5, 6].map((weekday) => ({ weekday, startTime: "00:00", endTime: "23:59", maxTokens: 200 })));
  });
  beforeEach(() => void (sent.length = 0));
  after(closeDatabase);

  async function visitWithReminder() {
    const phone = `+9198333${String(++counter).padStart(5, "0")}`;
    const id = await booking.book({ clinicId, doctorId, visitDate: tomorrow, name: `Queue Patient ${counter}`, phone, age: 30, source: "whatsapp", consent: true });
    await notifications.queueTemplate({ clinicId, appointmentId: id, template: "visit_reminder_tomorrow", to: phone, params: ["24 Dec", "Dr Mehta", "1"] });
    const waiting = await messages().find({ appointmentId: id, status: "queued" }).toArray();
    assert.ok(waiting.length >= 2, "the confirmation and the reminder are waiting");
    return { id, waiting };
  }
  const sendAll = async (rows: Array<{ _id: string }>) => {
    for (const row of rows) await notifications.sendOne(row._id);
  };

  test("a live visit gets its confirmation and reminder", async () => {
    const { waiting } = await visitWithReminder();
    await sendAll(waiting);
    assert.equal(sent.length, waiting.length);
  });

  test("a visit cancelled meanwhile gets neither, and it is not counted as a WhatsApp failure", async () => {
    const { id, waiting } = await visitWithReminder();
    const since = new Date(Date.now() - 60_000).toISOString();
    const failedBefore = await countFailedSince(since);
    await booking.cancel(clinicId, id, undefined, { notifyPatient: true });
    await sendAll(waiting);
    assert.equal(sent.length, 0);
    const row = await messages().findOne({ _id: waiting[0]!._id });
    assert.equal(row?.status, "failed");
    assert.match(row?.error ?? "", /^Not sent: /);
    assert.equal(await countFailedSince(since), failedBefore);
    // The cancellation notice itself still goes.
    await sendAll(await messages().find({ appointmentId: id, template: { $regex: "cancel" }, status: "queued" }).toArray());
    assert.equal(sent.length, 1);
  });

  test("a finished visit gets no late reminder", async () => {
    const { id, waiting } = await visitWithReminder();
    await collection("appointments").updateOne({ _id: id } as never, { $set: { status: "done" } });
    await sendAll(waiting.filter((row) => /reminder/.test(row.template)));
    assert.equal(sent.length, 0);
  });

  test("a deleted patient's waiting messages stop", async () => {
    const { id, waiting } = await visitWithReminder();
    const visit = await collection<{ _id: string; patientId: string }>("appointments").findOne({ _id: id });
    await softDeletePatient(clinicId, visit!.patientId, new Date().toISOString());
    await sendAll(waiting);
    assert.equal(sent.length, 0);
    assert.equal(await messages().countDocuments({ appointmentId: id, status: "queued" }), 0);
  });

  test("a deleted doctor's visits send nothing more", async () => {
    const other = (await listDoctors(clinicId)).find((doctor) => doctor.id !== doctorId)!;
    const { id, waiting } = await visitWithReminder();
    await collection("appointments").updateOne({ _id: id } as never, { $set: { doctorId: other.id } });
    await hardDeleteDoctor(clinicId, other.id);
    await sendAll(waiting);
    assert.equal(sent.length, 0);
  });

  test("recalls that belong to no visit reach every patient, while a visit's own message still goes once", async () => {
    const recall = (appointmentId: string | null, to: string) =>
      notifications.queueTemplate({ clinicId, appointmentId, template: "follow_up_recall", to, params: ["Asha", "Mehta", "Vaccination due", "https://x"] });
    const ids: string[] = [];
    for (const to of ["+919833311111", "+919833322222", "+919833333333"]) {
      const result = await recall(null, to);
      assert.equal(result.created, true);
      ids.push(result.id!);
    }
    for (const id of ids) await notifications.sendOne(id);
    assert.deepEqual(sent.map((message) => message.to), ["+919833311111", "+919833322222", "+919833333333"]);

    const { id } = await visitWithReminder();
    const both = await Promise.all([recall(id, "+919833344444"), recall(id, "+919833344444")]);
    assert.equal(both.filter((row) => row.created).length, 1);
    assert.equal(await messages().countDocuments({ appointmentId: id, template: { $regex: "follow_up" } }), 1);
  });

  test("deleting many rows makes the desks refetch a few times, not once per row", async () => {
    resetSyncMemory();
    const feed = startChangeFeed();
    await new Promise((resolve) => setTimeout(resolve, 300));
    try {
      const rows = Array.from({ length: 400 }, () => ({ _id: crypto.randomUUID(), clinicId, direction: "in", status: "received", bulk: true }));
      await collection("messages").insertMany(rows as never);
      const before = (await clinicVersions(clinicId)).epoch;
      await collection("messages").deleteMany({ bulk: true } as never);
      await new Promise((resolve) => setTimeout(resolve, 2_500));
      const moved = (await clinicVersions(clinicId)).epoch - before;
      assert.ok(moved >= 1 && moved <= 4, `epoch moved ${moved} times`);
    } finally {
      await feed.stop();
    }
  });
});
