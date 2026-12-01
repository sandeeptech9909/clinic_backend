import assert from "node:assert/strict";
import { after, before, describe, test } from "node:test";
import { closeDatabase, collection, openDatabase, seedIfEmpty } from "../db/database.ts";
import type { StaffRecord } from "../domain.ts";
import { markAiConfiguredForTests } from "../lib/ai/access.ts";
import { setTestModel, type JsonCall } from "../lib/ai/claude.ts";
import { findClinicById, findClinicBySlug, updateClinic } from "../repositories/clinic.repository.ts";
import { createBookingService } from "../services/clinic/booking.service.ts";
import { createQueueService } from "../services/clinic/queue.service.ts";
import { createRegisterImportService } from "../services/clinic/register-import.service.ts";
import { createNotificationService } from "../services/whatsapp/notification.service.ts";
import { createMockProvider } from "../whatsapp/mock.ts";

const notifications = createNotificationService(createMockProvider(), "http://localhost:3000", { enqueue: async () => undefined });
const queue = createQueueService(createBookingService(notifications), notifications, { rxLink: () => "http://api.test/rx" });
const imports = createRegisterImportService((staff, input) => queue.createPatient(staff, input));
const staff = (role: StaffRecord["role"], clinicId: string) =>
  ({ id: `s-${role}`, clinicId, role, name: role, email: `${role}@x.test`, passwordHash: "", tokenVersion: 0, passwordSet: true, doctorId: null, deletedAt: null }) as StaffRecord;
const future = () => new Date(Date.now() + 30 * 86_400_000).toISOString();
const photo = Buffer.from("fake-register-photo").toString("base64");

describe("paper register import (AI add-on)", () => {
  let clinicId = "";
  let known = { name: "", phone: "" };
  const calls: JsonCall[] = [];

  before(async () => {
    await openDatabase({ ephemeral: true });
    await seedIfEmpty();
    clinicId = (await findClinicBySlug("city-clinic"))!.id;
    const patient = (await collection<{ name: string; phoneE164: string }>("patients").findOne({ clinicId, deletedAt: null } as never))!;
    known = { name: patient.name, phone: patient.phoneE164.slice(-10) };
    markAiConfiguredForTests(true);
    setTestModel(async (call) => {
      calls.push(call);
      return {
        rows: [
          { name: "Mahesh Patel", phone: "98250 11122", age: "45", gender: "male", lastVisit: "2026-03-02", note: "fever", unsure: false },
          { name: "Kavita", phone: "98250", age: "", gender: "female", lastVisit: "", note: "", unsure: true },
          { name: "Riya Shah", phone: "+91-9824012345", age: "9", gender: "female", lastVisit: "", note: "", unsure: false },
          { name: known.name, phone: known.phone, age: "40", gender: "unknown", lastVisit: "", note: "", unsure: false },
        ],
      };
    });
  });
  after(async () => {
    setTestModel(null);
    markAiConfiguredForTests(false);
    await closeDatabase();
  });

  test("needs the AI add-on, and only the owner or reception", async () => {
    await assert.rejects(imports.read(staff("owner", clinicId), { mimeType: "image/jpeg", dataBase64: photo }), /AI assistant/);
    await updateClinic(clinicId, { ai: { enabled: true, activeUntil: future(), credits: 80 } });
    await assert.rejects(imports.read(staff("doctor", clinicId), { mimeType: "image/jpeg", dataBase64: photo }), /owner or reception/);
    await assert.rejects(imports.read(staff("owner", clinicId), { mimeType: "text/plain", dataBase64: photo }), /photo/);
    assert.equal(calls.length, 0);
  });

  test("a page is read into rows to check: numbers cleaned, problems and known patients marked", async () => {
    const { rows } = await imports.read(staff("receptionist", clinicId), { mimeType: "image/jpeg", dataBase64: photo });
    assert.equal(rows.length, 4);
    assert.equal(rows[0]!.phone, "+919825011122");
    assert.equal(rows[0]!.age, 45);
    assert.equal(rows[0]!.lastVisit, "2026-03-02");
    assert.deepEqual(rows[0]!.issues, []);
    assert.equal(rows[1]!.phoneValid, false);
    assert.match(rows[1]!.issues.join(" "), /Mobile number looks wrong/);
    assert.match(rows[1]!.issues.join(" "), /Hard to read/);
    assert.match(rows[2]!.issues.join(" "), /guardian/);
    assert.ok(rows[3]!.existing, "already on file");
    assert.equal((await findClinicById(clinicId))!.ai.credits, 76, "a page costs 4 credits");
    assert.ok(Array.isArray(calls[0]!.user) && calls[0]!.user[0]!.type === "image");
  });

  test("only the rows the desk adds are saved, with the usual patient checks", async () => {
    const result = await imports.save(staff("receptionist", clinicId), [
      { name: "Mahesh Patel", phone: "+919825011122", age: 45, gender: "male" },
      { name: "Riya Shah", phone: "+919824012345", age: 9, gender: "female" },
      { name: "Riya Shah", phone: "+919824012345", age: 9, gender: "female", guardianName: "Neha Shah" },
      { name: known.name, phone: `+91${known.phone}`, age: 40 },
    ]);
    assert.equal(result.created, 2);
    assert.equal(result.existing, 1);
    assert.equal(result.failed.length, 1);
    assert.match(result.failed[0]!.error, /guardian/);
    assert.ok(await collection("patients").findOne({ clinicId, phoneE164: "+919825011122" } as never));
    await assert.rejects(imports.save(staff("doctor", clinicId), [{ name: "X Y", phone: "+919825011199" }]), /owner or reception/);
  });

  test("a failed read returns the credits", async () => {
    setTestModel(async () => {
      throw new Error("down");
    });
    const before = (await findClinicById(clinicId))!.ai.credits;
    await assert.rejects(imports.read(staff("owner", clinicId), { mimeType: "image/png", dataBase64: photo }), /could not be read/);
    assert.equal((await findClinicById(clinicId))!.ai.credits, before);
  });
});
