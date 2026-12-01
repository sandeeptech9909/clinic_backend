import assert from "node:assert/strict";
import { after, before, describe, test } from "node:test";
import { closeDatabase, collection, openDatabase, seedIfEmpty } from "../db/database.ts";
import type { StaffRecord } from "../domain.ts";
import { aiStatus, markAiConfiguredForTests, spendAiCredits } from "../lib/ai/access.ts";
import { setTestModel, type JsonCall } from "../lib/ai/claude.ts";
import { findClinicById, findClinicBySlug, updateClinic } from "../repositories/clinic.repository.ts";
import { saveConversation, saveConversationLanguage } from "../repositories/conversation.repository.ts";
import { createBookingService } from "../services/booking.service.ts";
import { createBotService } from "../services/bot.service.ts";
import { createAiAddonService } from "../services/clinic/ai-addon.service.ts";
import { createNotificationService } from "../services/notification.service.ts";
import { AI_MESSAGES_PER_PATIENT_PER_DAY } from "../services/whatsapp/ai-front-desk.ts";
import { createMockProvider } from "../whatsapp/mock.ts";

const notifications = createNotificationService(createMockProvider(), "http://localhost:3000", { enqueue: async () => undefined });
const bot = createBotService(createBookingService(notifications), notifications);
const staff = (role: StaffRecord["role"], clinicId: string | null) =>
  ({ id: `s-${role}`, clinicId, role, name: role, email: `${role}@x.test`, passwordHash: "", tokenVersion: 0, passwordSet: true, doctorId: null, deletedAt: null }) as StaffRecord;

const future = () => new Date(Date.now() + 30 * 86_400_000).toISOString();

describe("AI add-on gate", () => {
  test("ready only with a live subscription, switched on, credits left and a model", () => {
    markAiConfiguredForTests(true);
    assert.equal(aiStatus({ enabled: true, activeUntil: null, credits: 5 }).reason, "no_subscription");
    assert.equal(aiStatus({ enabled: true, activeUntil: "2020-01-01T00:00:00.000Z", credits: 5 }).reason, "expired");
    assert.equal(aiStatus({ enabled: false, activeUntil: future(), credits: 5 }).reason, "off");
    assert.equal(aiStatus({ enabled: true, activeUntil: future(), credits: 0 }).reason, "no_credits");
    assert.ok(aiStatus({ enabled: true, activeUntil: future(), credits: 5 }).ready);
    markAiConfiguredForTests(false);
    assert.equal(aiStatus({ enabled: true, activeUntil: future(), credits: 5 }).reason, "not_configured");
  });
});

describe("AI front desk on WhatsApp", () => {
  let clinicId = "";
  const calls: JsonCall[] = [];
  let answer = "medical";
  let n = 0;
  const send = (phone: string, text: string) => bot.handle(phone, text, `wa-ai-${n++}`);
  const fresh = async (phone: string) => {
    await saveConversation({ clinicId, phoneE164: `+${phone}`, state: "START", context: {} });
    await saveConversationLanguage(clinicId, `+${phone}`, "en");
  };

  before(async () => {
    await openDatabase({ ephemeral: true });
    await seedIfEmpty();
    clinicId = (await findClinicBySlug("city-clinic"))!.id;
    markAiConfiguredForTests(true);
    setTestModel(async (call) => {
      calls.push(call);
      return { intent: answer };
    });
  });
  after(async () => {
    setTestModel(null);
    markAiConfiguredForTests(false);
    await closeDatabase();
  });

  test("with the add-on off, AI is never called and the bot answers as before", async () => {
    await fresh("919811100001");
    const reply = await send("919811100001", "mujhe 3 din se bukhar hai kya karun");
    assert.equal(calls.length, 0);
    assert.ok(reply.length > 0, "the usual menu");
  });

  test("owner can switch on only with a subscription; admin grants it", async () => {
    const ai = createAiAddonService();
    await assert.rejects(ai.setEnabled(staff("owner", clinicId), true), /not active/);
    await assert.rejects(ai.grant(staff("owner", clinicId), clinicId, { addCredits: 100 }), /ClinicTurn admins/);
    await ai.grant(staff("superadmin", null), clinicId, { activeUntil: future(), addCredits: 20 });
    const on = await ai.setEnabled(staff("owner", clinicId), true);
    assert.equal(on.ready, true);
    assert.equal(on.credits, 20);
    await assert.rejects(ai.get(staff("receptionist", clinicId)), /owner/);
  });

  test("a health question gets 'book an appointment' once a day, never advice; credits are spent", async () => {
    await fresh("919811100002");
    answer = "medical";
    const first = await send("919811100002", "mujhe 3 din se bukhar hai kya dawai lu");
    assert.match(first, /book an appointment/i);
    assert.doesNotMatch(first, /paracetamol|tablet|dose/i);
    assert.equal(await send("919811100002", "aur sir dard bhi hai"), "", "the same note does not go twice in a day");
    assert.equal((await findClinicById(clinicId))!.ai.credits, 18);
    assert.ok(calls.at(-1)!.system.includes("medical"), "the model only sorts the message");
  });

  test("chit-chat gets no reply; a greeting gets the menu once; an emergency always gets 108", async () => {
    await fresh("919811100003");
    answer = "other";
    assert.equal(await send("919811100003", "cricket score kya hai"), "");
    answer = "emergency";
    assert.match(await send("919811100003", "papa ko chest pain ho raha hai saans nahi aa rahi"), /108/);
    assert.match(await send("919811100003", "please jaldi"), /108/, "never held back");
    answer = "greeting";
    assert.ok((await send("919811100003", "namaste ji")).length > 0, "the menu");
    // A second greeting later the same day (back at the start) gets nothing.
    await saveConversation({ clinicId, phoneE164: "+919811100003", state: "START", context: {} });
    assert.equal(await send("919811100003", "thank you ji"), "");
  });

  test("a patient's messages past the daily cap get no reply and cost nothing", async () => {
    await fresh("919811100004");
    answer = "other";
    const before = (await findClinicById(clinicId))!.ai.credits;
    for (let i = 0; i < AI_MESSAGES_PER_PATIENT_PER_DAY + 3; i += 1) assert.equal(await send("919811100004", `random baat number ${i}`), "");
    assert.equal((await findClinicById(clinicId))!.ai.credits, before - AI_MESSAGES_PER_PATIENT_PER_DAY);
  });

  test("credits run out or the subscription ends: AI stops on its own", async () => {
    await updateClinic(clinicId, { ai: { enabled: true, activeUntil: future(), credits: 1 } });
    assert.ok(await spendAiCredits(clinicId, "frontDesk"));
    assert.equal(await spendAiCredits(clinicId, "frontDesk"), false, "no credits left");
    await updateClinic(clinicId, { ai: { enabled: true, activeUntil: "2020-01-01T00:00:00.000Z", credits: 50 } });
    assert.equal(await spendAiCredits(clinicId, "frontDesk"), false, "subscription ended");
    const count = calls.length;
    await fresh("919811100005");
    assert.ok((await send("919811100005", "bukhar hai")).length > 0, "back to the usual bot");
    assert.equal(calls.length, count);
    assert.ok(await collection("ai_usage").countDocuments({ clinicId } as never) > 0, "usage is logged");
  });
});
