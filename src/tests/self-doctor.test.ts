import assert from "node:assert/strict";
import { after, before, describe, test } from "node:test";
import { closeDatabase, openDatabase, seedIfEmpty } from "../db/database.ts";
import { findClinicBySlug } from "../repositories/clinic.repository.ts";
import { findDoctor } from "../repositories/doctor.repository.ts";
import { createAuthService } from "../services/clinic/auth.service.ts";
import { createDoctorService } from "../services/clinic/doctor.service.ts";
import { createNotificationService } from "../services/whatsapp/notification.service.ts";
import type { WhatsAppProvider } from "../whatsapp/provider.ts";

describe("owner who is also the doctor: one login", () => {
  const provider: WhatsAppProvider = { async send() { return { id: `mock_${crypto.randomUUID()}` }; } };
  const notifications = createNotificationService(provider, "https://clinicturn.com", { enqueue: async () => undefined });
  const doctors = createDoctorService(notifications);
  const auth = createAuthService("test-secret-test-secret-test-secret");
  let clinicId = "";
  const owner = async () => auth.requireStaff(`Bearer ${(await auth.login("owner@cityclinic.test", "owner12345")).token}`);

  before(async () => {
    await openDatabase({ ephemeral: true });
    await seedIfEmpty();
    clinicId = (await findClinicBySlug("city-clinic"))!.id;
  });
  after(async () => closeDatabase());

  test("a doctor with a login of their own still needs an email", async () => {
    await assert.rejects(doctors.create(await owner(), { name: "Dr. No Email", specialty: "GP", avgConsultMinutes: 8 }), { statusCode: 400 });
  });

  test("the owner adds themself: no new login, and the owner's session opens that doctor", async () => {
    const boss = await owner();
    assert.equal(boss.doctorId, null, "the seeded owner is not a doctor yet");
    const created = await doctors.create(boss, { name: "Dr. Owner Self", self: true, specialty: "GP", avgConsultMinutes: 8 });
    assert.equal(created.temporaryPassword, null);
    assert.equal(created.passwordSent, false);
    assert.equal(created.loginEmail, boss.email);
    assert.equal((await findDoctor(clinicId, created.id))!.staffId, boss.id);
    assert.equal((await owner()).doctorId, created.id, "the same login now carries the doctor");
    assert.equal((await owner()).role, "owner", "and stays the owner");
  });

  test("only one self doctor per owner", async () => {
    await assert.rejects(doctors.create(await owner(), { name: "Dr. Owner Again", self: true, specialty: "GP", avgConsultMinutes: 8 }), { statusCode: 409 });
  });

  test("removing the owner's own doctor keeps the owner's login", async () => {
    const boss = await owner();
    assert.ok(boss.doctorId);
    await doctors.remove(boss, boss.doctorId!);
    const after = await owner();
    assert.equal(after.role, "owner");
    assert.equal(after.doctorId, null);
  });
});
