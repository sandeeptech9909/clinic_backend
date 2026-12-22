import assert from "node:assert/strict";
import { after, before, describe, test } from "node:test";
import Fastify from "fastify";
import { serializerCompiler, validatorCompiler, type ZodTypeProvider } from "@fastify/type-provider-zod";
import { closeDatabase, collection, openDatabase, seedIfEmpty } from "../db/database.ts";
import { addDays, kolkataToday } from "../lib/dates.ts";
import { findClinicById, findClinicBySlug, updateClinic } from "../repositories/clinic.repository.ts";
import { findDoctor, listDoctors, replaceSchedules } from "../repositories/doctor.repository.ts";
import { registerAdminClinicCareRoutes } from "../routes/admin/admin-clinic-care.route.ts";
import { registerAdminClinicSupportRoutes } from "../routes/admin/admin-clinic-support.route.ts";
import { createAdminClinicService } from "../services/admin/admin-clinic.service.ts";
import { createAuthService } from "../services/clinic/auth.service.ts";
import { createBookingService } from "../services/clinic/booking.service.ts";
import { createDoctorService } from "../services/clinic/doctor.service.ts";
import { createQueueService } from "../services/clinic/queue.service.ts";
import { createNotificationService } from "../services/whatsapp/notification.service.ts";
import type { WhatsAppProvider } from "../whatsapp/provider.ts";

describe("first-run setup and support-run clinic care", () => {
  const provider: WhatsAppProvider = { async send() { return { id: `mock_${crypto.randomUUID()}` }; } };
  const notifications = createNotificationService(provider, "https://clinicturn.com", { enqueue: async () => undefined });
  const booking = createBookingService(notifications);
  const doctors = createDoctorService(notifications);
  const auth = createAuthService("test-secret-test-secret-test-secret");
  const today = kolkataToday();
  let clinicId = "";
  const owner = async () => auth.requireStaff(`Bearer ${(await auth.login("owner@cityclinic.test", "owner12345")).token}`);

  before(async () => {
    await openDatabase({ ephemeral: true });
    await seedIfEmpty();
    clinicId = (await findClinicBySlug("city-clinic"))!.id;
  });
  after(async () => closeDatabase());

  test("the desk opens only after the address, the hours, and a first doctor", async () => {
    const boss = await owner();
    const step = async () => (await auth.settings(boss)).clinic?.setupStep ?? null;
    assert.equal(await step(), null, "a clinic that already has doctors is never sent back to setup");

    const saved = await collection("doctors").find({ clinicId } as never).toArray();
    // An existing clinic whose doctors are all switched off is not sent back to setup.
    await collection("doctors").updateMany({ clinicId } as never, { $set: { isActive: false } });
    assert.equal(await step(), null);
    // A new clinic has no doctor at all.
    await collection("doctors").deleteMany({ clinicId } as never);
    const clinic = (await findClinicById(clinicId))!;
    await updateClinic(clinicId, { addressLine: null, clinicHoursConfigured: false, clinicWeeklyHours: [] });
    try {
      assert.equal(await step(), "clinic");
      await updateClinic(clinicId, { addressLine: clinic.addressLine ?? "1 Main Road", city: clinic.city ?? "Ahmedabad", state: clinic.state ?? "Gujarat", pincode: clinic.pincode ?? "380001" });
      await updateClinic(clinicId, { clinicHoursConfigured: true });
      assert.equal(await step(), "doctor");
      await collection("doctors").insertOne(saved[0] as never);
      assert.equal(await step(), null);
    } finally {
      await collection("doctors").deleteMany({ clinicId } as never);
      await collection("doctors").insertMany(saved as never);
      await updateClinic(clinicId, {
        addressLine: clinic.addressLine,
        clinicHoursConfigured: clinic.clinicHoursConfigured,
        clinicWeeklyHours: clinic.clinicWeeklyHours,
      });
    }
  });

  test("a new doctor starts on duty, so patients can book as soon as the doctor has hours; off duty stops them", async () => {
    const created = await doctors.create(await owner(), { name: "Dr. New Joiner", email: `new-${crypto.randomUUID().slice(0, 6)}@cityclinic.test`, specialty: "GP", avgConsultMinutes: 8 });
    assert.equal((await findDoctor(clinicId, created.id))!.onDuty, true);
    await replaceSchedules(created.id, [0, 1, 2, 3, 4, 5, 6].map((weekday) => ({ weekday, startTime: "00:00", endTime: "23:59", maxTokens: 20 })));
    const visit = { clinicId, doctorId: created.id, visitDate: addDays(today, 1), name: "First Patient", phone: "+919811100001", age: 30, source: "whatsapp" as const, consent: true };
    assert.ok(await booking.book(visit), "booked right away");
    await doctors.setDuty(await owner(), created.id, false);
    await assert.rejects(booking.book({ ...visit, name: "Second Patient", phone: "+919811100002" }), { statusCode: 409 });
  });

  test("ClinicTurn support sets a clinic's hours and a doctor's duty with the clinic's own rules", async () => {
    const app = Fastify().withTypeProvider<ZodTypeProvider>();
    app.setValidatorCompiler(validatorCompiler);
    app.setSerializerCompiler(serializerCompiler);
    const boss = await owner();
    const admin = { ...boss, role: "superadmin" as const, clinicId: null };
    registerAdminClinicCareRoutes(app, { auth, doctors, notifications, actor: async (header) => (header === "admin" ? admin : boss) });
    await app.ready();
    const mehtaId = (await listDoctors(clinicId)).find((doctor) => doctor.name.includes("Mehta"))!.id;

    const hours = [0, 1, 2, 3, 4, 5, 6].map((weekday) => ({ weekday, closed: weekday === 0, shifts: [{ openTime: "09:00", closeTime: "21:00" }] }));
    const denied = await app.inject({ method: "PUT", url: `/admin/clinics/${clinicId}/hours`, headers: { authorization: "owner" }, payload: { clinicWeeklyHours: hours } });
    assert.equal(denied.statusCode, 403, "only ClinicTurn support");
    const saved = await app.inject({ method: "PUT", url: `/admin/clinics/${clinicId}/hours`, headers: { authorization: "admin" }, payload: { clinicWeeklyHours: hours } });
    assert.equal(saved.statusCode, 200, saved.body);
    const clinic = (await findClinicById(clinicId))!;
    assert.equal(clinic.clinicWeeklyHours.find((row) => row.weekday === 0)?.closed, true);
    assert.equal(clinic.clinicHoursConfigured, true);

    const off = await app.inject({ method: "PATCH", url: `/admin/clinics/${clinicId}/doctors/${mehtaId}/duty`, headers: { authorization: "admin" }, payload: { onDuty: false } });
    assert.equal(off.statusCode, 200, off.body);
    assert.equal((await findDoctor(clinicId, mehtaId))!.onDuty, false);
    await app.inject({ method: "PATCH", url: `/admin/clinics/${clinicId}/doctors/${mehtaId}/duty`, headers: { authorization: "admin" }, payload: { onDuty: true } });
    await app.close();
  });

  test("only ClinicTurn lets a clinic type its own WhatsApp messages; a new clinic starts without it", async () => {
    const app = Fastify().withTypeProvider<ZodTypeProvider>();
    app.setValidatorCompiler(validatorCompiler);
    app.setSerializerCompiler(serializerCompiler);
    const boss = await owner();
    const admin = { ...boss, role: "superadmin" as const, clinicId: null };
    registerAdminClinicSupportRoutes(app, { queue: createQueueService(booking, notifications), notifications, actor: async (header) => (header === "admin" ? admin : boss) });
    await app.ready();
    const set = (who: string, allowed: boolean) => app.inject({ method: "PATCH", url: `/admin/clinics/${clinicId}/chat-replies`, headers: { authorization: who }, payload: { allowed } });
    const shown = async () => (await auth.settings(boss)).clinic?.chatRepliesAllowed;
    const plan = (await findClinicById(clinicId))!.plan;
    await updateClinic(clinicId, { plan: "pro" });
    assert.equal(await shown(), false);
    assert.equal((await set("owner", true)).statusCode, 403);
    assert.equal(await shown(), false);
    assert.equal((await set("admin", true)).statusCode, 200);
    assert.equal(await shown(), true);
    assert.ok(await collection("audits").countDocuments({ clinicId, action: "chat_replies.allowed" } as never));
    // On Starter there is no chat to type in, approved or not.
    await updateClinic(clinicId, { plan: "starter" });
    assert.equal(await shown(), false);
    await set("admin", false);
    assert.equal((await set("admin", true)).statusCode, 409);
    await updateClinic(clinicId, { plan });
    await app.close();
  });

  test("leave on several days at once: checked together, booked patients told, repeats skipped", async () => {
    const boss = await owner();
    const doctor = (await listDoctors(clinicId)).find((row) => row.name.includes("Shah"))!;
    const days = [addDays(today, 20), addDays(today, 21), addDays(today, 22)];
    await assert.rejects(doctors.addLeaves(boss, doctor.id, [addDays(today, -1), days[0]!], "Trip"), /past/);
    const first = await doctors.addLeaves(boss, doctor.id, days, "Conference");
    assert.deepEqual({ added: first.added, skipped: first.skipped }, { added: 3, skipped: 0 });
    const again = await doctors.addLeaves(boss, doctor.id, [days[2]!, addDays(today, 23)], "Conference");
    assert.deepEqual({ added: again.added, skipped: again.skipped }, { added: 1, skipped: 1 });
    await assert.rejects(doctors.addLeaves(boss, doctor.id, days, null), { statusCode: 409 });
    for (const day of [...days, addDays(today, 23)]) await doctors.deleteLeave(boss, doctor.id, day);
  });

  test("ClinicTurn support saves a clinic's address in the same parts the clinic app uses", async () => {
    const boss = await owner();
    const admin = { ...boss, role: "superadmin" as const, clinicId: null };
    const service = createAdminClinicService();
    const before = (await findClinicById(clinicId))!;
    const base = { name: before.name, address: before.address, phone: before.phone, turnAlertAhead: before.turnAlertAhead };
    await assert.rejects(
      service.updateClinic(admin, clinicId, { ...base, location: { addressLine: "12 MG Road", city: "Ahmedabad", state: "Gujarat", pincode: "0123" } }),
      /PIN code/,
    );
    await service.updateClinic(admin, clinicId, {
      ...base,
      location: { addressLine: "12 MG Road, Navrangpura", city: "Ahmedabad", state: "gujarat", pincode: "380009" },
    });
    const saved = (await findClinicById(clinicId))!;
    assert.equal(saved.state, "Gujarat");
    assert.equal(saved.pincode, "380009");
    assert.match(saved.address ?? "", /12 MG Road, Navrangpura, Ahmedabad, Gujarat 380009/);
    // Without a location the address is kept as sent, and the parts stay as they were.
    await service.updateClinic(admin, clinicId, { ...base, address: saved.address });
    assert.equal((await findClinicById(clinicId))!.city, "Ahmedabad");
  });
});
