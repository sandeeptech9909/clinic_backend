import assert from "node:assert/strict";
import { after, before, describe, test } from "node:test";
import { closeDatabase, collection, openDatabase, seedIfEmpty } from "../db/database.ts";
import { addDays, kolkataToday } from "../lib/dates.ts";
import { findClinicBySlug } from "../repositories/clinic.repository.ts";
import { listDoctors, replaceSchedules } from "../repositories/doctor.repository.ts";
import { claimInbound, listMessages } from "../repositories/message.repository.ts";
import { createBookingService } from "../services/clinic/booking.service.ts";
import { createBotService } from "../services/whatsapp/bot.service.ts";
import { createNotificationService } from "../services/whatsapp/notification.service.ts";
import { createCloudProvider } from "../whatsapp/cloud.ts";
import { catalogByName } from "../whatsapp/template-catalog.ts";
import type { OutboundMessage, WhatsAppProvider } from "../whatsapp/provider.ts";

describe("no message goes out in the old paragraph format when a better one is possible", () => {
  const sent: OutboundMessage[] = [];
  let acceptPro = false;
  const provider: WhatsAppProvider = {
    async send(message) {
      sent.push(message);
      // Stands in for Meta: the *_pro template only works once approved.
      if (message.upgrade && acceptPro) return { id: `mock_${crypto.randomUUID()}`, templateUsed: message.upgrade.templateName };
      return { id: `mock_${crypto.randomUUID()}` };
    },
  };
  const notifications = createNotificationService(provider, "https://clinicturn.com", { enqueue: async () => undefined });
  const booking = createBookingService(notifications);
  const bot = createBotService(booking, notifications);
  const today = kolkataToday();
  let clinicId = "";
  let mehtaId = "";
  let counter = 0;
  const nextPhone = () => `+9193${String(50000000 + ++counter)}`;
  const say = (phone: string) => (text: string) => bot.handle(phone.slice(1), text, `wamid.${crypto.randomUUID()}`);
  const queuedFor = (phone: string) =>
    collection<{ _id: string; to: string; template: string | null; status: string; sentAs?: string; sentTemplate?: string }>("messages")
      .find({ to: phone, direction: "out" } as never)
      .toArray();

  before(async () => {
    await openDatabase({ ephemeral: true });
    await seedIfEmpty();
    clinicId = (await findClinicBySlug("city-clinic"))!.id;
    mehtaId = (await listDoctors(clinicId)).find((doctor) => doctor.name.includes("Mehta"))!.id;
    await replaceSchedules(mehtaId, [0, 1, 2, 3, 4, 5, 6].map((weekday) => ({ weekday, startTime: "00:00", endTime: "23:59", maxTokens: 100 })));
  });
  after(async () => closeDatabase());

  test("a booking made in the chat is confirmed with one full card, not a card plus a template", async () => {
    const phone = nextPhone();
    const send = say(phone);
    await send("BOOK city-clinic");
    await send("english"); // a new number is asked its language once
    await send("1");
    await send("1");
    await send("Card Patient");
    await send("1");
    await send("33");
    const reply = await send("1. Yes, I agree");
    assert.match(reply, /\*Booking confirmed\* ✅\n\nPatient: Card Patient\nDoctor: Dr\. Mehta\nDate: .+\nQueue no\.: \d+\n\nLive queue:\nhttps:\/\/\S+\/q\/city-clinic\//);
    const templates = (await queuedFor(phone)).filter((row) => row.template);
    assert.equal(templates.length, 0, "no separate visit_booked template");
  });

  test("inside the 24-hour window, an automatic message goes out as the professional card with buttons", async () => {
    const phone = nextPhone();
    await claimInbound({ clinicId, waMessageId: `wamid.${crypto.randomUUID()}`, from: phone, body: "Hi" });
    sent.length = 0;
    const appointment = await booking.bookAndNotify({ clinicId, doctorId: mehtaId, visitDate: addDays(today, 2), name: "Window Patient", phone, age: 40, source: "walkin", consent: true });
    const row = (await queuedFor(phone)).find((message) => message.template);
    assert.ok(row);
    await notifications.sendOne(row._id);
    const out = sent.find((message) => message.to === phone);
    assert.ok(out);
    assert.equal(out.templateName, undefined, "a chat card, not a template");
    assert.match(out.text, /^\*Appointment confirmed\*\n\nPatient: Window Patient\nDoctor: Dr\. Mehta/);
    assert.deepEqual(
      out.interactive?.options.map((option) => (typeof option === "string" ? option : option.id)),
      ["kw:cancel", "kw:change", "kw:location"],
    );
    const after = (await queuedFor(phone)).find((message) => message._id === row._id);
    assert.equal(after?.sentAs, "chat");
    const logged = (await listMessages(clinicId)).find((message) => message.id === row._id);
    assert.match(logged?.text ?? "", /^\*Appointment confirmed\*/, "the desk sees what the patient saw");
    assert.deepEqual(logged?.buttons, ["Cancel visit", "Change date or time", "Clinic location"]);
    assert.ok(appointment.tokenNo > 0);
  });

  test("outside the window the professional template is tried first, and the live one stays the fallback", async () => {
    const phone = nextPhone();
    sent.length = 0;
    await booking.bookAndNotify({ clinicId, doctorId: mehtaId, visitDate: addDays(today, 3), name: "Cold Patient", phone, age: 50, source: "walkin", consent: true });
    const row = (await queuedFor(phone)).find((message) => message.template)!;
    await notifications.sendOne(row._id);
    const out = sent.find((message) => message.to === phone)!;
    assert.equal(out.templateName, "visit_booked");
    assert.equal(out.upgrade?.templateName, "visit_booked_pro_v2");
    assert.equal(out.upgrade?.templateParams.length, 5, "the pro version gets date and time apart");

    // Once Meta approves the pro version it is what goes out, with no one pressing Activate.
    const phone2 = nextPhone();
    acceptPro = true;
    try {
      await booking.bookAndNotify({ clinicId, doctorId: mehtaId, visitDate: addDays(today, 4), name: "Approved Patient", phone: phone2, age: 50, source: "walkin", consent: true });
      const row2 = (await queuedFor(phone2)).find((message) => message.template)!;
      await notifications.sendOne(row2._id);
      const stored = (await queuedFor(phone2)).find((message) => message._id === row2._id);
      assert.equal(stored?.sentTemplate, "visit_booked_pro_v2");
      const logged = (await listMessages(clinicId)).find((message) => message.id === row2._id);
      assert.match(logged?.text ?? "", /^\*Appointment confirmed\*/);
    } finally {
      acceptPro = false;
    }
  });

  test("the Cloud sender falls back to the live template while the pro one is in review", async () => {
    const calls: string[] = [];
    const realFetch = globalThis.fetch;
    let proApproved = false;
    globalThis.fetch = (async (_url: string, init?: RequestInit) => {
      const body = JSON.parse(String(init?.body ?? "{}")) as { template?: { name: string } };
      calls.push(body.template?.name ?? "");
      if (body.template?.name === "visit_booked_pro" && !proApproved) {
        return new Response(JSON.stringify({ error: { code: 132001, message: "Template name does not exist in the translation" } }), { status: 404 });
      }
      return new Response(JSON.stringify({ messages: [{ id: "wamid.ok" }] }), { status: 200 });
    }) as typeof fetch;
    try {
      const cloud = createCloudProvider({ token: "t", phoneNumberId: "1000001" });
      const message = {
        to: "+919800000000",
        text: "x",
        templateName: "visit_booked",
        templateParams: ["A", "Dr B", "12 Nov 2026", "1"],
        upgrade: { templateName: "visit_booked_pro", templateParams: ["A", "Dr B", "12 Nov 2026", "10:00 AM", "1"] },
      };
      const fallback = await cloud.send(message);
      assert.equal(fallback.templateUsed, undefined);
      assert.ok(calls.includes("visit_booked"), "the live template still went out");
      calls.length = 0;
      proApproved = true;
      const upgraded = await cloud.send(message);
      assert.equal(upgraded.templateUsed, "visit_booked_pro");
      assert.deepEqual(calls, ["visit_booked_pro"]);
    } finally {
      globalThis.fetch = realFetch;
    }
  });
});

describe("a redesigned professional template waits for Meta", () => {
  test("until visit_booked_pro_v2 is approved, the approved visit_booked_pro goes out with the same values", async () => {
    const calls: string[] = [];
    const realFetch = globalThis.fetch;
    let v2Approved = false;
    globalThis.fetch = (async (_url: string, init?: RequestInit) => {
      const body = JSON.parse(String(init?.body ?? "{}")) as { template?: { name: string; components?: Array<{ parameters: unknown[] }> } };
      calls.push(`${body.template?.name}:${body.template?.components?.[0]?.parameters.length ?? 0}`);
      if (body.template?.name === "visit_booked_pro_v2" && !v2Approved) {
        return new Response(JSON.stringify({ error: { code: 132001, message: "Template name does not exist in the translation" } }), { status: 404 });
      }
      return new Response(JSON.stringify({ messages: [{ id: "wamid.ok" }] }), { status: 200 });
    }) as typeof fetch;
    try {
      const cloud = createCloudProvider({ token: "t", phoneNumberId: "1000001" });
      const params = ["A", "Dr B", "12 Nov 2026", "10:00 AM", "1"];
      // Sent as the live name with the redesign as the upgrade (Activate not pressed yet).
      const viaUpgrade = await cloud.send({ to: "+919800000000", text: "x", templateName: "visit_booked", templateParams: ["A", "Dr B", "12 Nov 2026", "1"], upgrade: { templateName: "visit_booked_pro_v2", templateParams: params } });
      assert.equal(viaUpgrade.templateUsed, "visit_booked_pro", "the previous professional card, not the plain live one");
      // Sent as the redesign itself (Activate pressed).
      calls.length = 0;
      await cloud.send({ to: "+919800000000", text: "x", templateName: "visit_booked_pro_v2", templateParams: params });
      assert.deepEqual(calls.filter((call) => call.startsWith("visit_booked_pro:")), ["visit_booked_pro:5"]);
      calls.length = 0;
      v2Approved = true;
      const approved = await cloud.send({ to: "+919800000000", text: "x", templateName: "visit_booked", templateParams: ["A", "Dr B", "12 Nov 2026", "1"], upgrade: { templateName: "visit_booked_pro_v2", templateParams: params } });
      assert.equal(approved.templateUsed, "visit_booked_pro_v2");
      assert.equal(catalogByName("visit_booked_pro")?.name, "visit_booked", "old messages still belong to the booking confirmation");
    } finally {
      globalThis.fetch = realFetch;
    }
  });
});

describe("fallback templates carry the right values", () => {
  test("the approved primary keeps its own values; a fallback gets mapped ones, or is skipped when it would not be true", async () => {
    const calls: Array<{ name: string; params: number }> = [];
    const realFetch = globalThis.fetch;
    const approved = new Set(["lab_booked", "delay_update"]);
    globalThis.fetch = (async (_url: string, init?: RequestInit) => {
      const body = JSON.parse(String(init?.body ?? "{}")) as { template?: { name: string; components?: Array<{ parameters: unknown[] }> } };
      const name = body.template?.name ?? "";
      calls.push({ name, params: body.template?.components?.[0]?.parameters.length ?? 0 });
      if (!approved.has(name)) return new Response(JSON.stringify({ error: { code: 132001, message: "missing" } }), { status: 404 });
      return new Response(JSON.stringify({ messages: [{ id: "wamid.ok" }] }), { status: 200 });
    }) as typeof fetch;
    try {
      const cloud = createCloudProvider({ token: "t", phoneNumberId: "1000001" });
      // Approved lab_booked: its own 8 values, untouched.
      await cloud.send({ to: "+919800000000", text: "x", templateName: "lab_booked", templateParams: ["A", "Lab", "CBC", "Fri 20 Nov · 9:00 AM", "At the lab", "₹300", "4", "No prep"] });
      assert.deepEqual(calls.at(-1), { name: "lab_booked", params: 8 });
      // A pause with a time: the running-late message, in minutes.
      calls.length = 0;
      await cloud.send({ to: "+919800000000", text: "x", templateName: "queue_paused", templateParams: ["A", "Dr B", "4", "about 1 hour", "https://q"] });
      assert.deepEqual(calls.at(-1), { name: "delay_update", params: 3 });
      // A pause with no time ("soon"): nothing untrue goes out instead.
      calls.length = 0;
      await assert.rejects(cloud.send({ to: "+919800000000", text: "x", templateName: "queue_paused", templateParams: ["A", "Dr B", "4", "soon", "https://q"] }));
      assert.ok(!calls.some((call) => call.name.startsWith("delay_update")));
    } finally {
      globalThis.fetch = realFetch;
    }
  });
});
