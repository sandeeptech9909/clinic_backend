import assert from "node:assert/strict";
import { after, before, describe, test } from "node:test";
import { closeDatabase, collection, openDatabase, seedIfEmpty } from "../db/database.ts";
import { findClinicBySlug } from "../repositories/clinic.repository.ts";
import { addCredits } from "../repositories/credit.repository.ts";
import { enqueueOutbound } from "../repositories/message.repository.ts";
import { createNotificationService } from "../services/whatsapp/notification.service.ts";
import type { WhatsAppProvider } from "../whatsapp/provider.ts";

// Audit area 05: one WhatsApp message is sent once, credit top-ups keep their ledger, and the
// date-range lookups have their indexes.
describe("data safety (audit 05)", () => {
  let clinicId = "";
  before(async () => {
    await openDatabase({ ephemeral: true });
    await seedIfEmpty();
    clinicId = (await findClinicBySlug("city-clinic"))!.id;
  });
  after(async () => closeDatabase());

  const queueText = async (to: string) => {
    const row = await enqueueOutbound({ clinicId, appointmentId: null, template: null, body: "Your receipt", to });
    return row.id;
  };
  const messageRow = (id: string) =>
    collection<{ _id: string; status: string; sendClaimedAt?: string | null; attempts: number }>("messages").findOne({ _id: id });

  test("the desk's 'send now' and the worker reaching one message at once send it once", async () => {
    let sends = 0;
    const slow: WhatsAppProvider = {
      async send() {
        sends += 1;
        await new Promise((resolve) => setTimeout(resolve, 50));
        return { id: `mock_${crypto.randomUUID()}` };
      },
    };
    const notifications = createNotificationService(slow, "http://localhost:3000", { enqueue: async () => undefined });
    const id = await queueText("+919811100001");
    await Promise.all([notifications.sendOne(id), notifications.sendOne(id), notifications.sendOne(id)]);
    assert.equal(sends, 1, "the patient gets exactly one message");
    assert.equal((await messageRow(id))?.status, "sent");
  });

  test("a failed send releases the claim, so the next attempt goes out at once", async () => {
    let calls = 0;
    const flaky: WhatsAppProvider = {
      async send() {
        calls += 1;
        if (calls === 1) throw new Error("Meta timeout");
        return { id: `mock_${crypto.randomUUID()}` };
      },
    };
    const notifications = createNotificationService(flaky, "http://localhost:3000", { enqueue: async () => undefined });
    const id = await queueText("+919811100002");
    await assert.rejects(notifications.sendOne(id));
    const failedOnce = await messageRow(id);
    assert.equal(failedOnce?.status, "queued", "one failure is retried, not given up");
    assert.equal(failedOnce?.sendClaimedAt ?? null, null, "the claim is released");
    await notifications.sendOne(id);
    assert.equal(calls, 2);
    assert.equal((await messageRow(id))?.status, "sent");
  });

  test("a claim left by a crashed sender is taken over after 5 minutes, not before", async () => {
    let sends = 0;
    const provider: WhatsAppProvider = { async send() { sends += 1; return { id: `mock_${crypto.randomUUID()}` }; } };
    const notifications = createNotificationService(provider, "http://localhost:3000", { enqueue: async () => undefined });
    const fresh = await queueText("+919811100003");
    await collection("messages").updateOne({ _id: fresh } as never, { $set: { sendClaimedAt: new Date().toISOString() } });
    await notifications.sendOne(fresh);
    assert.equal(sends, 0, "another sender still holds it");
    const stale = await queueText("+919811100004");
    await collection("messages").updateOne({ _id: stale } as never, { $set: { sendClaimedAt: new Date(Date.now() - 6 * 60_000).toISOString() } });
    await notifications.sendOne(stale);
    assert.equal(sends, 1);
  });

  test("a credit top-up and its ledger line are written together", async () => {
    const before = (await collection<{ credits?: { extra?: number } }>("clinics").findOne({ _id: clinicId } as never))?.credits?.extra ?? 0;
    assert.equal(await addCredits({ clinicId, credits: 50, kind: "purchase", amountInr: 100, by: "test" }), true);
    const after = (await collection<{ credits?: { extra?: number } }>("clinics").findOne({ _id: clinicId } as never))?.credits?.extra ?? 0;
    assert.equal(after, before + 50);
    assert.equal(await collection("credit_ledger").countDocuments({ clinicId, credits: 50 } as never), 1);
    // A correction below zero is refused and writes nothing.
    assert.equal(await addCredits({ clinicId, credits: -(after + 1), kind: "adjust", by: "test" }), false);
    assert.equal(await collection("credit_ledger").countDocuments({ clinicId } as never), 1);
  });

  test("recall, dose-answer and day-close lookups have their indexes", async () => {
    const keys = async (name: string) => (await collection(name).indexes()).map((index) => JSON.stringify(index.key));
    assert.ok((await keys("recall_log")).includes(JSON.stringify({ clinicId: 1, sentAt: -1 })));
    assert.ok((await keys("dose_answers")).includes(JSON.stringify({ clinicId: 1, at: -1 })));
    assert.ok((await keys("day_closes")).includes(JSON.stringify({ clinicId: 1, date: 1 })));
  });
});

describe("permanent clinic delete (audit 05 F1)", () => {
  before(async () => {
    await openDatabase({ ephemeral: true });
    await seedIfEmpty();
  });
  after(async () => closeDatabase());

  test("removes every row the clinic owns, keeps tax records without the patient's name, and leaves other clinics alone", async () => {
    const { hardDeleteClinic, setClinicFileRemover } = await import("../repositories/clinic-lifecycle.repository.ts");
    const gone = crypto.randomUUID();
    const other = crypto.randomUUID();
    const otherLab = crypto.randomUUID();
    const removedFiles: string[] = [];
    setClinicFileRemover(async (clinicId) => {
      removedFiles.push(clinicId);
    });
    const put = (name: string, doc: Record<string, unknown>) => collection(name).insertOne({ _id: crypto.randomUUID(), ...doc } as never);
    await collection("clinics").insertOne({ _id: gone, name: "Gone Clinic", slug: `gone-${gone}` } as never);
    for (const name of [
      "patients", "appointments", "messages", "lab_reports", "consent_log", "treatment_plans", "patient_care",
      "memberships", "feedback", "recall_log", "dose_answers", "teleconsults", "pharmacy_items", "attendance",
      "day_closes", "rx_library", "ai_usage", "credit_ledger", "lab_tests",
      // A collection that does not exist yet in the code: the delete must still find it.
      "future_feature_rows",
    ]) {
      await put(name, { clinicId: gone, note: "patient data" });
    }
    await put("patients", { clinicId: other, note: "another clinic's patient" });
    await put("payments", { clinicId: gone, kind: "plan", amountPaise: 99900 });
    await put("tax_documents", { clinicId: gone, patientName: "Ravi Kumar", totalInr: 500 });
    await collection("booking_otps").insertOne({ _id: `${gone}:wa:+919800000001`, codeHash: "x" } as never);
    await put("payment_intents", { order: { clinicId: gone }, linkId: null });
    await put("dental_lab_cases", { labId: gone, clinicId: other, patientName: "Lab patient" });
    await collection("dental_lab_profiles").insertOne({ _id: gone } as never);
    await collection("dental_lab_counters").insertOne({ _id: `${gone}:case`, seq: 4 } as never);
    // Another lab's own record of work it did for this clinic stays with that lab.
    await put("dental_lab_cases", { labId: otherLab, clinicId: gone, patientName: "Other lab's case" });

    await hardDeleteClinic(gone);

    const names = (await collection("clinics").db.listCollections({}, { nameOnly: true }).toArray()).map((row) => row.name);
    for (const name of names.filter((row) => !["payments", "tax_documents", "dental_lab_cases"].includes(row))) {
      assert.equal(await collection(name).countDocuments({ clinicId: gone } as never), 0, `${name} still has the clinic's rows`);
    }
    assert.equal(await collection("clinics").countDocuments({ _id: gone } as never), 0);
    assert.equal(await collection("booking_otps").countDocuments({ _id: { $regex: `^${gone}:` } } as never), 0);
    assert.equal(await collection("payment_intents").countDocuments({ "order.clinicId": gone } as never), 0);
    assert.equal(await collection("dental_lab_cases").countDocuments({ labId: gone } as never), 0);
    assert.equal(await collection("dental_lab_profiles").countDocuments({ _id: gone } as never), 0);
    assert.equal(await collection("dental_lab_counters").countDocuments({ _id: `${gone}:case` } as never), 0);
    assert.equal(await collection("dental_lab_cases").countDocuments({ labId: otherLab } as never), 1, "another lab keeps its records");
    assert.equal(await collection("payments").countDocuments({ clinicId: gone } as never), 1, "ClinicTurn's sales record is kept");
    const tax = await collection<{ patientName: string; totalInr: number }>("tax_documents").findOne({ clinicId: gone } as never);
    assert.equal(tax?.patientName, "Deleted patient");
    assert.equal(tax?.totalInr, 500);
    assert.equal(await collection("patients").countDocuments({ clinicId: other } as never), 1, "other clinics are untouched");
    assert.deepEqual(removedFiles, [gone]);
  });
});
