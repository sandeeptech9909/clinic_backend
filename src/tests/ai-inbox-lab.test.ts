import assert from "node:assert/strict";
import { after, before, describe, test } from "node:test";
import { closeDatabase, collection, openDatabase, seedIfEmpty } from "../db/database.ts";
import type { StaffRecord } from "../domain.ts";
import { markAiConfiguredForTests } from "../lib/ai/access.ts";
import { setTestModel, type JsonCall } from "../lib/ai/claude.ts";
import { findClinicById, findClinicBySlug, updateClinic } from "../repositories/clinic.repository.ts";
import { saveConversation, saveConversationLanguage } from "../repositories/conversation.repository.ts";
import { createBookingService } from "../services/booking.service.ts";
import { createBotService } from "../services/bot.service.ts";
import { createLabReportService } from "../services/clinic/lab-report.service.ts";
import { createPatientBriefService } from "../services/clinic/patient-brief.service.ts";
import { createNotificationService } from "../services/notification.service.ts";
import { createMockProvider } from "../whatsapp/mock.ts";

const notifications = createNotificationService(createMockProvider(), "http://localhost:3000", { enqueue: async () => undefined });
const bot = createBotService(createBookingService(notifications), notifications);
const staff = (role: StaffRecord["role"], clinicId: string) =>
  ({ id: `s-${role}`, clinicId, role, name: role, email: `${role}@x.test`, passwordHash: "", tokenVersion: 0, passwordSet: true, doctorId: null, deletedAt: null }) as StaffRecord;
const future = () => new Date(Date.now() + 30 * 86_400_000).toISOString();

const LAB = {
  reportDate: "2026-11-20",
  labName: "City Diagnostics",
  results: [
    { test: "HbA1c", value: "8.4", unit: "%", range: "4.0-5.6", flag: "high" },
    { test: "Fasting Blood Sugar", value: "152", unit: "mg/dL", range: "70-100", flag: "high" },
    { test: "Haemoglobin", value: "13.5", unit: "g/dL", range: "13-17", flag: "normal" },
  ],
};

describe("AI inbox sorting and lab report reading", () => {
  let clinicId = "";
  let patientId = "";
  const calls: JsonCall[] = [];
  let n = 0;

  before(async () => {
    await openDatabase({ ephemeral: true });
    await seedIfEmpty();
    clinicId = (await findClinicBySlug("city-clinic"))!.id;
    patientId = (await collection<{ _id: string }>("patients").findOne({ clinicId, deletedAt: null } as never))!._id;
    markAiConfiguredForTests(true);
    setTestModel(async (call) => {
      calls.push(call);
      if (call.system.includes("lab reports")) return LAB;
      if (call.system.includes("front desk of a small clinic")) return { category: "report", urgent: false, summary: "Wants the doctor to look at last week's sugar report" };
      return { intent: "medical" };
    });
  });
  after(async () => {
    setTestModel(null);
    markAiConfiguredForTests(false);
    await closeDatabase();
  });

  const deskChat = async (digits: string, text: string) => {
    await saveConversation({ clinicId, phoneE164: `+${digits}`, state: "DESK_CHAT", context: { acknowledged: "1" } });
    await saveConversationLanguage(clinicId, `+${digits}`, "en");
    await bot.handle(digits, text, `wa-inbox-${n++}`);
    return collection<{ triage?: { category: string; urgent: boolean; summary: string | null; by: string } }>("messages").findOne(
      { clinicId, to: `+${digits}`, direction: "in" } as never,
      { sort: { createdAt: -1 } },
    );
  };

  test("without the AI add-on, inbox messages are not labelled and nothing is spent", async () => {
    const row = await deskChat("919811200001", "Sir maine pichle hafte sugar test karwaya tha, report bhej raha hoon, dekh lijiye aur batayiye dawai badalni hai kya, kal se thakaan bhi hai");
    assert.equal(row?.triage ?? null, null);
    assert.equal(calls.length, 0);
  });

  test("with it, a message for the desk gets a label and a one-line summary", async () => {
    await updateClinic(clinicId, { ai: { enabled: true, activeUntil: future(), credits: 40 } });
    const row = await deskChat("919811200002", "Sir maine pichle hafte sugar test karwaya tha, report bhej raha hoon, dekh lijiye aur batayiye dawai badalni hai kya, kal se thakaan bhi hai");
    assert.equal(row!.triage!.category, "report");
    assert.equal(row!.triage!.urgent, false);
    assert.match(row!.triage!.summary ?? "", /sugar report/);
    assert.equal((await findClinicById(clinicId))!.ai.credits, 39);
    const short = await deskChat("919811200003", "ok thanks");
    assert.equal(short!.triage!.summary, null, "a short message needs no summary");
  });

  test("a lab report waits on the file without AI, and is read into values with it", async () => {
    const labs = createLabReportService();
    await updateClinic(clinicId, { ai: { enabled: false, activeUntil: future(), credits: 40 } });
    const pdf = Buffer.from("%PDF-1.4 sample lab report").toString("base64");
    await assert.rejects(labs.upload(staff("receptionist", clinicId), patientId, { fileName: "x.exe", mimeType: "application/x-msdownload", dataBase64: pdf }), /PDF or a photo/);
    const stored = await labs.upload(staff("receptionist", clinicId), patientId, { fileName: "sugar.pdf", mimeType: "application/pdf", dataBase64: pdf });
    assert.equal(stored.status, "stored");
    await assert.rejects(labs.readAgain(staff("doctor", clinicId), patientId, stored.id), /Turn on the AI assistant/);

    await updateClinic(clinicId, { ai: { enabled: true, activeUntil: future(), credits: 40 } });
    const read = await labs.readAgain(staff("doctor", clinicId), patientId, stored.id);
    assert.equal(read.status, "read");
    assert.equal(read.results.length, 3);
    assert.equal(read.results[0]!.flag, "high");
    assert.equal((await findClinicById(clinicId))!.ai.credits, 32, "a report costs 8 credits");
    const sent = calls.at(-1)!;
    assert.ok(Array.isArray(sent.user) && sent.user[0]!.type === "document", "the PDF goes as a document");

    const file = await labs.file(staff("doctor", clinicId), patientId, stored.id);
    assert.equal(file.data.toString(), "%PDF-1.4 sample lab report");
    const brief = await createPatientBriefService().brief(staff("doctor", clinicId), patientId);
    // Followed tests show as trend lines; they are not listed again as loose flags.
    assert.deepEqual(brief.labTrends.map((row) => row.key), ["hba1c", "fbs", "hemoglobin"]);
    assert.equal(brief.labTrends[0]!.flag, "high");
    assert.deepEqual(brief.labFlags, []);

    await assert.rejects(labs.remove(staff("doctor", clinicId), patientId, stored.id), /owner or reception/);
    assert.deepEqual(await labs.remove(staff("receptionist", clinicId), patientId, stored.id), { ok: true });
    assert.equal((await labs.list(staff("doctor", clinicId), patientId)).reports.length, 0);
  });

  test("a report uploaded while AI is on is read straight away; a failed read returns the credits", async () => {
    const labs = createLabReportService();
    const photo = Buffer.from("fake-jpeg-bytes").toString("base64");
    const done = await labs.upload(staff("owner", clinicId), patientId, { fileName: "cbc.jpg", mimeType: "image/jpeg", dataBase64: photo });
    assert.equal(done.status, "read");
    setTestModel(async () => {
      throw new Error("down");
    });
    const before = (await findClinicById(clinicId))!.ai.credits;
    const failed = await labs.upload(staff("owner", clinicId), patientId, { fileName: "lft.jpg", mimeType: "image/jpeg", dataBase64: photo });
    assert.equal(failed.status, "stored");
    assert.equal((await findClinicById(clinicId))!.ai.credits, before, "credits came back");
  });
});
