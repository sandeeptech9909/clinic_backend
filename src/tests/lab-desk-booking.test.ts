import assert from "node:assert/strict";
import { after, before, describe, test } from "node:test";
import { closeDatabase, collection, openDatabase, seedIfEmpty } from "../db/database.ts";
import { addDays, kolkataToday } from "../lib/dates.ts";
import { readDeskToken, signDeskToken } from "../lib/rebook-link.ts";
import { findClinicBySlug, updateClinic } from "../repositories/clinic.repository.ts";
import { createAuthService } from "../services/clinic/auth.service.ts";
import { createBookingService } from "../services/clinic/booking.service.ts";
import { createLabService } from "../services/lab/lab.service.ts";
import { createPublicBookingService } from "../services/public/public-booking.service.ts";
import { createNotificationService } from "../services/whatsapp/notification.service.ts";
import type { WhatsAppProvider } from "../whatsapp/provider.ts";

describe("lab reception books for the patient at the counter, without a code", () => {
  const provider: WhatsAppProvider = { async send() { return { id: `mock_${crypto.randomUUID()}` }; } };
  const notifications = createNotificationService(provider, "https://clinicturn.com", { enqueue: async () => undefined });
  const lab = createLabService(notifications, "test-secret-test-secret-test-secret", "https://api.test");
  const page = createPublicBookingService(createBookingService(notifications), notifications, lab, { requirePhoneCheck: true });
  const auth = createAuthService("test-secret-test-secret-test-secret");
  const secretBefore = process.env.SESSION_SECRET;
  let clinicId = "";
  let owner: Awaited<ReturnType<typeof auth.requireStaff>>;
  let visit: Record<string, unknown>;

  before(async () => {
    process.env.SESSION_SECRET = "test-secret-test-secret-test-secret";
    await openDatabase({ ephemeral: true });
    await seedIfEmpty();
    clinicId = (await findClinicBySlug("city-clinic"))!.id;
    await collection("clinics").updateOne({ _id: clinicId } as never, { $set: { kind: "lab" } } as never);
    await collection("doctors").updateMany({ clinicId } as never, { $set: { isActive: false } } as never);
    await updateClinic(clinicId, {
      clinicHoursConfigured: true,
      clinicWeeklyHours: [0, 1, 2, 3, 4, 5, 6].map((weekday) => ({ weekday, closed: false, open24Hours: false, shifts: [{ openTime: "07:00", closeTime: "20:00" }] })),
    });
    await lab.ensureCounters(clinicId);
    owner = await auth.requireStaff(`Bearer ${(await auth.login("owner@cityclinic.test", "owner12345")).token}`);
    const cbc = await lab.addTest(owner, { name: "CBC", price: 300, sampleType: "blood", fastingHours: 0, reportTime: "Same day", homeCollection: true });
    const home = (await page.info("city-clinic")).doctors.find((row) => row.labCounter === "home")!;
    const day = addDays(kolkataToday(), 1);
    const slot = (await page.slots("city-clinic", home.id, day)).slots.find((row) => row.free)!.slot;
    visit = {
      doctorId: home.id, visitDate: day, timeSlot: slot, firstName: "Desk", lastName: "Patient", phone: "9876512399", age: 45, consent: true,
      collection: "home", tests: [cbc.id], address: { line: "12 MG Road, Navrangpura", pincode: "380009", landmark: null, location: { lat: 23.0369, lng: 72.5611 } },
    };
  });
  after(async () => {
    if (secretBefore === undefined) delete process.env.SESSION_SECRET;
    else process.env.SESSION_SECRET = secretBefore;
    await closeDatabase();
  });

  const tokenOf = (url: string) => url.split("#desk=")[1]!;
  const book = (extra: Record<string, unknown> = {}) => page.book("city-clinic", { ...visit, ...extra } as never);

  test("the desk's link books at once, as a desk booking, and keeps the home's pin", async () => {
    await assert.rejects(book(), /verify with the code/, "a patient on their own still needs the code");
    const { url } = await lab.deskBookingLink(owner);
    assert.match(url, /\/book\/city-clinic#desk=/, "the key sits after #, out of server logs");
    const booked = await book({ deskToken: tokenOf(url) });
    const row = await collection<{ online?: boolean; lab: { address: unknown } }>("appointments").findOne({ clinicId, tokenNo: booked.tokenNo, visitDate: booked.visitDate } as never);
    assert.ok(row && !row.online, "not counted as an online booking");
    assert.deepEqual(row?.lab.address, { line: "12 MG Road, Navrangpura", pincode: "380009", landmark: null, location: { lat: 23.0369, lng: 72.5611 } });
  });

  test("a forged, expired, other lab's or removed person's key is refused", async () => {
    const good = signDeskToken({ clinicId, staffId: owner.id })!;
    assert.equal(readDeskToken(`${good}x`), null);
    assert.equal(readDeskToken(good, Date.now() + 5 * 60 * 60 * 1000), null, "ends after 4 hours");
    for (const deskToken of [`${good}x`, signDeskToken({ clinicId: "other", staffId: owner.id })!, signDeskToken({ clinicId, staffId: "nobody" })!]) {
      await assert.rejects(book({ deskToken }), { statusCode: 403 });
    }
    await collection("staff").updateOne({ _id: owner.id } as never, { $set: { deletedAt: new Date().toISOString() } } as never);
    await assert.rejects(book({ deskToken: good }), { statusCode: 403 });
    await collection("staff").updateOne({ _id: owner.id } as never, { $set: { deletedAt: null } } as never);
  });

  test("a collector cannot open the desk's booking page", async () => {
    await assert.rejects(lab.deskBookingLink({ ...owner, role: "collector" } as never), { statusCode: 403 });
  });
});
