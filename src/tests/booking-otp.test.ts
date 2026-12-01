import assert from "node:assert/strict";
import { after, before, describe, test } from "node:test";
import { closeDatabase, collection, openDatabase, seedIfEmpty } from "../db/database.ts";
import { findClinicBySlug } from "../repositories/clinic.repository.ts";
import { listDoctors } from "../repositories/doctor.repository.ts";
import { createBookingService } from "../services/clinic/booking.service.ts";
import { createBookingOtpService } from "../services/public/booking-otp.service.ts";
import { createPublicBookingService } from "../services/public/public-booking.service.ts";
import { createNotificationService } from "../services/whatsapp/notification.service.ts";
import { WhatsAppSendError } from "../whatsapp/cloud.ts";
import { templatesForKind } from "../whatsapp/template-catalog.ts";
import type { OutboundMessage, WhatsAppProvider } from "../whatsapp/provider.ts";

describe("the booking code: email until Meta approves it, then WhatsApp from the ClinicTurn number", () => {
  const mails: Array<{ to: string; code: string; clinicName: string }> = [];
  let deliver = true;
  const send = async (input: { to: string; code: string; clinicName: string }) => {
    mails.push(input);
    return deliver;
  };
  const sent: OutboundMessage[] = [];
  let approved = true;
  const provider: WhatsAppProvider = {
    async send(message) {
      if (message.templateName === "booking_otp" && !approved) throw new WhatsAppSendError(404, "132001", "not approved");
      sent.push(message);
      return { id: `mock_${crypto.randomUUID()}` };
    },
  };
  const notifications = createNotificationService(provider, "http://localhost:3000", { enqueue: async () => undefined });
  const booking = createBookingService(notifications);
  let channel: "whatsapp" | "email" = "email";
  const codeChannel = async () => channel;
  const page = createPublicBookingService(booking, notifications, undefined, { requirePhoneCheck: true, codeChannel });
  const otp = createBookingOtpService(notifications, { production: false, sendEmail: send as never, channel: codeChannel });
  const live = createBookingOtpService(notifications, { production: true, sendEmail: send as never, channel: codeChannel });
  let mehtaId = "";
  let day = "";

  before(async () => {
    await openDatabase({ ephemeral: true });
    await seedIfEmpty();
    const clinicId = (await findClinicBySlug("city-clinic"))!.id;
    mehtaId = (await listDoctors(clinicId)).find((doctor) => doctor.name.includes("Mehta"))!.id;
    day = (await page.info("city-clinic")).doctors.find((row) => row.id === mehtaId)!.days.at(-1)!.date;
  });
  after(async () => closeDatabase());

  const visit = (phone: string, extra: Record<string, unknown> = {}) => ({ doctorId: mehtaId, visitDate: day, firstName: "Otp", lastName: "Patient", phone, age: 40, consent: true as const, ...extra });

  test("a clinic's own WhatsApp account never needs the code template", () => {
    assert.ok(templatesForKind("clinic").some((row) => row.name === "booking_otp"), "the ClinicTurn account submits it");
    assert.ok(!templatesForKind("clinic", "clinic").some((row) => row.name === "booking_otp"), "a clinic's own account does not");
  });

  test("no booking without the emailed code; the right code books with the number and the email", async () => {
    await assert.rejects(page.book("city-clinic", visit("9812300001", { email: "asha@example.com" })), /verify with the code/);
    assert.equal((await page.info("city-clinic")).codeBy, "email");
    const result = await otp.send("city-clinic", { phone: "9812300001", email: " Asha@Example.com " });
    assert.ok(result.sent);
    assert.equal(result.by, "email");
    assert.equal(mails.at(-1)!.to, "asha@example.com");
    assert.equal(mails.at(-1)!.clinicName, "City Clinic");
    assert.equal(mails.at(-1)!.code, result.devCode);
    await assert.rejects(otp.verify("city-clinic", { by: "email", email: "asha@example.com", code: "000000" }), /not right\. 4 tries left/);
    const { proof } = await otp.verify("city-clinic", { by: "email", email: "ASHA@example.com", code: result.devCode! });
    await assert.rejects(otp.verify("city-clinic", { by: "email", email: "asha@example.com", code: result.devCode! }), /expired/, "a code works once");
    // The proof is for that email only.
    await assert.rejects(page.book("city-clinic", visit("9812300001", { email: "other@example.com", emailProof: proof })), /verify with the code/);
    const booked = await page.book("city-clinic", visit("9812300001", { email: "asha@example.com", emailProof: proof }));
    const row = await collection<{ online?: boolean; phoneVerified?: boolean; email?: string }>("appointments").findOne({ visitDate: day, tokenNo: booked.tokenNo, doctorId: mehtaId } as never);
    assert.equal(row?.online, true);
    assert.equal(row?.phoneVerified, true);
    assert.equal(row?.email, "asha@example.com");
  });

  test("5 wrong codes lock it; a quick second send waits; a bad address is refused", async () => {
    const result = await otp.send("city-clinic", { email: "lock@example.com" });
    await assert.rejects(otp.send("city-clinic", { email: "lock@example.com" }), /wait a few seconds/);
    for (let i = 0; i < 5; i += 1) await assert.rejects(otp.verify("city-clinic", { by: "email", email: "lock@example.com", code: "111111" }));
    await assert.rejects(otp.verify("city-clinic", { by: "email", email: "lock@example.com", code: (result as { devCode?: string }).devCode! }), /Too many wrong codes/);
    await assert.rejects(otp.send("city-clinic", { email: "not-an-email" }), /Enter your email/);
  });

  test("on the live site the code is never shown, and a failed email says so", async () => {
    const ok = await live.send("city-clinic", { email: "live@example.com" });
    assert.equal("devCode" in ok, false);
    deliver = false;
    try {
      await assert.rejects(live.send("city-clinic", { email: "bounce@example.com" }), /could not send the code/);
    } finally {
      deliver = true;
    }
  });

  test("once approved: no email, the code goes on WhatsApp from the ClinicTurn number, even for a clinic on its own number", async () => {
    channel = "whatsapp";
    try {
      const clinicId = (await findClinicBySlug("city-clinic"))!.id;
      await collection("clinics").updateOne({ _id: clinicId } as never, { $set: { whatsappChannelType: "dedicated", whatsappPhoneNumberId: "445566", whatsappOwnLineLiveAt: new Date().toISOString() } } as never);
      assert.equal((await page.info("city-clinic")).codeBy, "whatsapp");
      const before = mails.length;
      const result = await otp.send("city-clinic", { phone: "98123 00005" });
      assert.equal(result.by, "whatsapp");
      assert.equal(mails.length, before, "no email");
      const message = sent.at(-1)!;
      assert.equal(message.templateName, "booking_otp");
      assert.equal(message.fromPhoneNumberId, undefined, "the ClinicTurn number, not the clinic's own");
      assert.equal(await collection("messages").countDocuments({ template: "booking_otp" } as never), 0, "the code is never kept in the message log");
      const { proof } = await otp.verify("city-clinic", { by: "whatsapp", phone: "9812300005", code: result.devCode! });
      await assert.rejects(page.book("city-clinic", visit("9812300006", { phoneProof: proof })), /verify with the code/, "the proof is for that number only");
      const booked = await page.book("city-clinic", visit("9812300005", { phoneProof: proof }));
      const row = await collection<{ phoneVerified?: boolean }>("appointments").findOne({ visitDate: day, tokenNo: booked.tokenNo, doctorId: mehtaId } as never);
      assert.equal(row?.phoneVerified, true);
      await collection("clinics").updateOne({ _id: clinicId } as never, { $set: { whatsappChannelType: "shared", whatsappPhoneNumberId: null, whatsappOwnLineLiveAt: null } } as never);
    } finally {
      channel = "email";
    }
  });

  test("if Meta pauses the template, the page is told to use email instead", async () => {
    channel = "whatsapp";
    approved = false;
    try {
      const result = await otp.send("city-clinic", { phone: "9812300007" });
      assert.deepEqual(result, { sent: false, by: "email" });
    } finally {
      approved = true;
      channel = "email";
    }
  });
});
