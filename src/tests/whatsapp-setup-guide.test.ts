import assert from "node:assert/strict";
import { after, before, describe, test } from "node:test";
import { closeDatabase, openDatabase, seedIfEmpty } from "../db/database.ts";
import { findClinicBySlug, updateClinic } from "../repositories/clinic.repository.ts";
import { sendMonthlyWhatsAppSetupGuide } from "../services/cron/whatsapp-setup-guide.ts";
import { sendWhatsAppSetupGuideEmail } from "../services/email/mail.service.ts";

/** 23 Nov 2026 at the given India time, as a Date. */
const india = (day: string, time: string) => new Date(`${day}T${time}:00+05:30`);

describe("monthly own-WhatsApp setup guide email", () => {
  let clinicId = "";
  const sent: Array<{ to: string; clinicName: string; started: boolean }> = [];
  const send = async (input: { to: string; clinicName: string; started: boolean }) => {
    sent.push({ to: input.to, clinicName: input.clinicName, started: input.started });
    return true;
  };

  before(async () => {
    await openDatabase({ ephemeral: true });
    await seedIfEmpty();
    clinicId = (await findClinicBySlug("city-clinic"))!.id;
    await updateClinic(clinicId, { plan: "pro", subscriptionStatus: "active", status: "active" });
  });

  after(async () => closeDatabase());

  test("goes at 11 am India time, once a month, to owners not live on their own number", async () => {
    assert.equal(await sendMonthlyWhatsAppSetupGuide(india("2026-11-23", "10:55"), send as never), 0, "not before 11 am");
    assert.equal(sent.length, 0);

    const first = await sendMonthlyWhatsAppSetupGuide(india("2026-11-23", "11:02"), send as never);
    assert.ok(first >= 1);
    assert.ok(sent.some((row) => row.to === "owner@cityclinic.test" && row.clinicName === "City Clinic" && !row.started));

    // The next scheduler tick, or another server, sends nothing more this month.
    const count = sent.length;
    assert.equal(await sendMonthlyWhatsAppSetupGuide(india("2026-11-23", "11:07"), send as never), 0);
    assert.equal(await sendMonthlyWhatsAppSetupGuide(india("2026-11-30", "18:00"), send as never), 0);
    assert.equal(sent.length, count);

    // Next month: again, unless the clinic went live on its own number; a saved number gets the "finish" email.
    await updateClinic(clinicId, { whatsappChannelType: "dedicated", whatsappPhoneNumberId: "445566778899", whatsappDisplayPhone: "+919812300077" });
    await sendMonthlyWhatsAppSetupGuide(india("2026-12-01", "11:00"), send as never);
    assert.ok(sent.slice(count).some((row) => row.to === "owner@cityclinic.test" && row.started), "number saved, templates pending");

    await updateClinic(clinicId, { whatsappOwnLineLiveAt: new Date().toISOString() });
    const beforeJan = sent.length;
    await sendMonthlyWhatsAppSetupGuide(india("2027-01-01", "11:00"), send as never);
    assert.ok(!sent.slice(beforeJan).some((row) => row.to === "owner@cityclinic.test"), "live on its own number: no email");

    // Starter cannot use its own number, so it is not asked to.
    await updateClinic(clinicId, { plan: "starter", whatsappOwnLineLiveAt: null, whatsappChannelType: "shared", whatsappPhoneNumberId: null, whatsappDisplayPhone: null });
    const beforeFeb = sent.length;
    await sendMonthlyWhatsAppSetupGuide(india("2027-02-01", "11:00"), send as never);
    assert.ok(!sent.slice(beforeFeb).some((row) => row.to === "owner@cityclinic.test"));
    await updateClinic(clinicId, { plan: "pro" });
  });

  test("the email carries the PDF guide and Sandeep's number", async () => {
    const realFetch = globalThis.fetch;
    const bodies: Array<Record<string, unknown>> = [];
    process.env.RESEND_API_KEY = "re_test";
    globalThis.fetch = (async (url: string, init?: { body?: string }) => {
      if (String(url).endsWith("/emails") && init?.body) bodies.push(JSON.parse(init.body) as Record<string, unknown>);
      return new Response(JSON.stringify({}), { status: 200 });
    }) as typeof fetch;
    try {
      await sendWhatsAppSetupGuideEmail({
        to: "owner@cityclinic.test",
        clinicId,
        ownerName: "Clinic Owner",
        clinicName: "City Clinic",
        settingsUrl: "https://app.clinicturn.com/app/settings#whatsapp",
        started: false,
      });
    } finally {
      globalThis.fetch = realFetch;
      delete process.env.RESEND_API_KEY;
    }
    const mail = bodies[0]!;
    const attachments = mail.attachments as Array<{ filename: string; content: string }>;
    assert.equal(attachments[0]!.filename, "ClinicTurn-WhatsApp-setup-guide.pdf");
    assert.equal(Buffer.from(attachments[0]!.content, "base64").subarray(0, 5).toString(), "%PDF-");
    assert.match(String(mail.text), /Sandeep Prajapati/);
    assert.match(String(mail.text), /\+91 99092 28051/);
    assert.match(String(mail.subject), /own number/);
  });
});
