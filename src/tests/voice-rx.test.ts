import assert from "node:assert/strict";
import { after, before, describe, test } from "node:test";
import { closeDatabase, openDatabase, seedIfEmpty } from "../db/database.ts";
import type { StaffRecord } from "../domain.ts";
import { kolkataToday } from "../lib/dates.ts";
import { markAiConfiguredForTests } from "../lib/ai/access.ts";
import { setTestModel, type JsonCall } from "../lib/ai/claude.ts";
import { findClinicById, findClinicBySlug, updateClinic } from "../repositories/clinic.repository.ts";
import { listDoctors, replaceSchedules } from "../repositories/doctor.repository.ts";
import { createBookingService } from "../services/clinic/booking.service.ts";
import { createRxDraftService } from "../services/clinic/rx-draft.service.ts";
import { createNotificationService } from "../services/whatsapp/notification.service.ts";
import { createMockProvider } from "../whatsapp/mock.ts";

const future = () => new Date(Date.now() + 30 * 86_400_000).toISOString();
const staff = (role: StaffRecord["role"], clinicId: string, doctorId: string | null = null) =>
  ({ id: `s-${role}`, clinicId, role, name: role, email: `${role}@x.test`, passwordHash: "", tokenVersion: 0, passwordSet: true, doctorId, deletedAt: null }) as StaffRecord;

const SPOKEN = "Viral fever, Dolo 650 one zero one after food paanch din, Azithral 500 ek tablet raat ko 3 din, plenty of fluids, follow up 5 days";

describe("voice prescription: dictation into a draft the doctor checks", () => {
  const notifications = createNotificationService(createMockProvider(), "http://localhost:3000", { enqueue: async () => undefined });
  const booking = createBookingService(notifications);
  const rx = createRxDraftService();
  const calls: JsonCall[] = [];
  let reply: unknown = null;
  let clinicId = "";
  let doctorId = "";
  let otherDoctorId = "";
  let visitId = "";

  before(async () => {
    await openDatabase({ ephemeral: true });
    await seedIfEmpty();
    clinicId = (await findClinicBySlug("city-clinic"))!.id;
    const doctors = await listDoctors(clinicId);
    doctorId = doctors[0]!.id;
    otherDoctorId = doctors[1]!.id;
    await replaceSchedules(doctorId, [0, 1, 2, 3, 4, 5, 6].map((weekday) => ({ weekday, startTime: "00:00", endTime: "23:59", maxTokens: 100 })));
    visitId = await booking.book({ clinicId, doctorId, visitDate: kolkataToday(), name: "Fever Patient", phone: "+919855500001", age: 34, source: "walkin", consent: true });
    markAiConfiguredForTests(true);
    setTestModel(async (call) => {
      calls.push(call);
      if (reply instanceof Error) throw reply;
      return reply;
    });
  });
  after(async () => {
    setTestModel(null);
    markAiConfiguredForTests(false);
    await closeDatabase();
  });

  test("without the AI add-on it says so and calls nothing", async () => {
    await assert.rejects(rx.draft(staff("doctor", clinicId, doctorId), visitId, { text: SPOKEN }), { statusCode: 402 });
    assert.equal(calls.length, 0);
  });

  test("the spoken words become medicines with pattern, timing and days, cleaned and de-duplicated", async () => {
    await updateClinic(clinicId, { ai: { enabled: true, activeUntil: future(), credits: 100 } });
    reply = {
      complaints: "Fever",
      diagnosis: "Viral fever",
      advice: "Plenty of fluids",
      followUpDays: 5,
      medicines: [
        { name: "Dolo 650", pattern: "1-0-1", timing: "after_food", days: 5, instruction: "" },
        { name: "Azithral 500", pattern: "0-0-1", timing: "", days: 3, instruction: "" },
        { name: "dolo 650", pattern: "1-0-1", timing: "", days: 5, instruction: "" },
        { name: "Mystery", pattern: "twice daily maybe", timing: "", days: 9999, instruction: "" },
        { name: "Allegra 120", pattern: "0-0-0.5", timing: "", days: 0, instruction: "" },
        { name: "Nothing", pattern: "0-0-0", timing: "", days: 0, instruction: "" },
      ],
    };
    const draft = await rx.draft(staff("doctor", clinicId, doctorId), visitId, { text: SPOKEN });
    assert.equal(draft.diagnosis, "Viral fever");
    assert.equal(draft.followUpDays, 5);
    assert.deepEqual(draft.medicines.map((med) => med.medicineName), ["Dolo 650", "Azithral 500", "Mystery", "Allegra 120", "Nothing"]);
    assert.equal(draft.medicines[3]!.pattern, "0-0-½", "half a tablet at night is kept, written as on paper");
    assert.equal(draft.medicines[4]!.pattern, null, "no dose at all is left for the doctor");
    assert.equal(draft.medicines[0]!.pattern, "1-0-1");
    assert.equal(draft.medicines[0]!.timing, "after_food");
    assert.equal(draft.medicines[0]!.days, 5);
    assert.equal(draft.medicines[0]!.duration, "5 days");
    assert.equal(draft.medicines[2]!.pattern, null, "an unclear pattern is left for the doctor");
    assert.equal(draft.medicines[2]!.days, null);
    assert.equal((await findClinicById(clinicId))!.ai.credits, 84, "a voice prescription costs 16 credits");
    const sent = String(calls.at(-1)!.user);
    assert.match(sent, /Dolo 650/);
    assert.doesNotMatch(sent, /Fever Patient|9855500001/, "the patient's name and phone never go to the AI");
  });

  test("another doctor's visit and reception cannot ask", async () => {
    await assert.rejects(rx.draft(staff("doctor", clinicId, otherDoctorId), visitId, { text: SPOKEN }), { statusCode: 403 });
    await assert.rejects(rx.draft(staff("receptionist", clinicId), visitId, { text: SPOKEN }), { statusCode: 403 });
  });

  test("a failed read gives the credits back", async () => {
    const before = (await findClinicById(clinicId))!.ai.credits;
    reply = new Error("provider down");
    await assert.rejects(rx.draft(staff("owner", clinicId), visitId, { text: SPOKEN }), { statusCode: 502 });
    assert.equal((await findClinicById(clinicId))!.ai.credits, before);
  });
});
