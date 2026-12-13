import assert from "node:assert/strict";
import { after, before, describe, test } from "node:test";
import { closeDatabase, openDatabase, seedIfEmpty } from "../db/database.ts";
import { clinicCheckInLink } from "../lib/booking-link.ts";
import { kolkataToday } from "../lib/dates.ts";
import { activeAppointmentsForPhone } from "../repositories/appointment.repository.ts";
import { findClinicBySlug } from "../repositories/clinic.repository.ts";
import { listDoctors, replaceSchedules } from "../repositories/doctor.repository.ts";
import { createBookingService } from "../services/clinic/booking.service.ts";
import { createBotService } from "../services/whatsapp/bot.service.ts";
import { createNotificationService } from "../services/whatsapp/notification.service.ts";
import type { WhatsAppProvider } from "../whatsapp/provider.ts";

describe("waiting-room QR: patients check themselves in", () => {
  const provider: WhatsAppProvider = { async send() { return { id: `mock_${crypto.randomUUID()}` }; } };
  const notifications = createNotificationService(provider, "http://localhost:3000", { enqueue: async () => undefined });
  const booking = createBookingService(notifications);
  const bot = createBotService(booking, notifications);
  const today = kolkataToday();
  let clinicId = "";
  let mehtaId = "";
  const say = (phone: string) => (text: string) => bot.handle(phone.slice(1), text, `wamid.${crypto.randomUUID()}`);
  const todays = async (phone: string) => (await activeAppointmentsForPhone(phone)).filter((row) => row.clinicId === clinicId && row.visitDate === today);

  before(async () => {
    await openDatabase({ ephemeral: true });
    await seedIfEmpty();
    clinicId = (await findClinicBySlug("city-clinic"))!.id;
    // Open all day, every day, so "today" is bookable whenever the test runs.
    for (const doctor of await listDoctors(clinicId)) {
      await replaceSchedules(doctor.id, [0, 1, 2, 3, 4, 5, 6].map((weekday) => ({ weekday, startTime: "00:00", endTime: "23:59", maxTokens: 100 })));
    }
    mehtaId = (await listDoctors(clinicId)).find((doctor) => doctor.name.includes("Mehta"))!.id;
  });
  after(async () => closeDatabase());

  test("the QR opens WhatsApp with HERE and the clinic code", async () => {
    const clinic = (await findClinicBySlug("city-clinic"))!;
    assert.match(clinicCheckInLink(clinic), /^https:\/\/wa\.me\/\d*\?text=HERE%20city-clinic$/);
  });

  test("a patient booked for today is marked arrived", async () => {
    const phone = "+919833300001";
    await booking.book({ clinicId, doctorId: mehtaId, visitDate: today, name: "Booked Today", phone, age: 40, source: "whatsapp", consent: true });
    assert.match(await say(phone)("HERE city-clinic"), /marked as at the clinic/);
    assert.equal((await todays(phone))[0]?.status, "arrived");
  });

  test("a walk-in with no visit books today on WhatsApp and is arrived at once, with no break in the flow", async () => {
    const phone = "+919833300002";
    const send = say(phone);
    assert.match(await send("HERE city-clinic"), /Which doctor|Choose a doctor|doctor/i, "starts booking, not a 'no visit' dead end");
    await send("1");
    await send("today");
    await send("Walk In Patient");
    await send("1");
    assert.match(await send("33"), /consent/i);
    assert.match(await send("Yes"), /Booking confirmed|confirmed/i);
    const visits = await todays(phone);
    assert.equal(visits.length, 1);
    assert.equal(visits[0]?.status, "arrived", "already in the waiting room");
  });

  test("booking another day from the door is not marked arrived", async () => {
    const phone = "+919833300003";
    const send = say(phone);
    await send("HERE city-clinic");
    await send("1");
    await send("tomorrow");
    await send("Later Patient");
    await send("1");
    await send("50");
    await send("Yes");
    const all = (await activeAppointmentsForPhone(phone)).filter((row) => row.clinicId === clinicId);
    assert.equal(all.length, 1);
    assert.equal(all[0]?.status, "booked");
  });

  test("a plain 'I am here' still works for a booked patient", async () => {
    const phone = "+919833300004";
    await booking.book({ clinicId, doctorId: mehtaId, visitDate: today, name: "Typed Here", phone, age: 25, source: "whatsapp", consent: true });
    await say(phone)("BOOK city-clinic");
    await say(phone)("english");
    assert.match(await say(phone)("I am here"), /marked as at the clinic/);
    assert.equal((await todays(phone))[0]?.status, "arrived");
  });

  test("a wrong code on the QR is answered, not sent to another clinic", async () => {
    assert.match(await say("+919833300005")("HERE no-such-clinic"), /could not find a clinic with the code/);
  });
});
