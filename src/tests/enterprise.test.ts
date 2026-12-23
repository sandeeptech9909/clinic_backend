import assert from "node:assert/strict";
import { after, before, describe, test } from "node:test";
import { closeDatabase, collection, openDatabase, seedIfEmpty } from "../db/database.ts";
import { PLAN_LIMITS, type StaffRecord } from "../domain.ts";
import { addDays, kolkataToday, weekdayOf } from "../lib/dates.ts";
import { findClinicById, findClinicBySlug, updateClinic } from "../repositories/clinic.repository.ts";
import { listDoctors, replaceSchedules } from "../repositories/doctor.repository.ts";
import { createAuthService } from "../services/clinic/auth.service.ts";
import { createBookingService } from "../services/clinic/booking.service.ts";
import { createReportService } from "../services/clinic/report.service.ts";
import { createWhatsAppConnectionService } from "../services/clinic/whatsapp-connection.service.ts";
import { runEnterpriseAutomations } from "../services/cron/enterprise-automations.ts";
import { createNotificationService } from "../services/whatsapp/notification.service.ts";
import type { WhatsAppProvider } from "../whatsapp/provider.ts";

describe("Enterprise plan", () => {
  const provider: WhatsAppProvider = { async send() { return { id: `mock_${crypto.randomUUID()}` }; } };
  const notifications = createNotificationService(provider, "http://localhost:3000", { enqueue: async () => undefined });
  const booking = createBookingService(notifications);
  const auth = createAuthService("test-secret-test-secret-test-secret");
  const reports = createReportService();
  const today = kolkataToday();
  let clinicId = "";
  let mehtaId = "";
  let owner: StaffRecord;
  let counter = 0;
  const phone = () => `+9197${String(30000000 + ++counter)}`;
  const appointments = () => collection<{ _id: string; visitDate: string; status: string; arrivedAt?: string | null; paymentStatus?: string; consultationFee?: number }>("appointments");
  const setPlan = async (plan: "starter" | "pro" | "enterprise") => {
    await updateClinic(clinicId, { plan, subscriptionStatus: "active", planExpiresAt: new Date(Date.now() + 30 * 86_400_000).toISOString() });
    return (await findClinicById(clinicId))!;
  };

  before(async () => {
    await openDatabase({ ephemeral: true });
    await seedIfEmpty();
    const clinic = await findClinicBySlug("city-clinic");
    assert.ok(clinic);
    clinicId = clinic.id;
    mehtaId = (await listDoctors(clinicId)).find((d) => d.name.includes("Mehta"))?.id ?? "";
    await replaceSchedules(mehtaId, [0, 1, 2, 3, 4, 5, 6].map((weekday) => ({ weekday, startTime: "09:00", endTime: "13:00", maxTokens: 60 })));
    owner = await auth.requireStaff(`Bearer ${(await auth.login("owner@cityclinic.test", "owner12345")).token}`);
  });
  after(async () => closeDatabase());

  test("Pro has insights + automation; Enterprise adds CSV export and priority support", () => {
    assert.equal(PLAN_LIMITS.pro.allowOwnWhatsAppNumber, true, "Pro can connect the clinic's own number");
    assert.equal(PLAN_LIMITS.starter.allowOwnWhatsAppNumber, false);
    for (const key of ["allowAdvancedAutomation", "allowChooseAutomation", "allowReports"] as const) {
      assert.equal(PLAN_LIMITS.pro[key], true, key);
      assert.equal(PLAN_LIMITS.enterprise[key], true, key);
      assert.equal(PLAN_LIMITS.starter[key], false, key);
    }
    assert.equal(PLAN_LIMITS.pro.allowReportsCsv, false);
    assert.equal(PLAN_LIMITS.enterprise.allowReportsCsv, true);
    assert.equal(PLAN_LIMITS.enterprise.allowPrioritySupport, true);
    assert.equal(PLAN_LIMITS.pro.allowPrioritySupport, false);
    assert.ok(PLAN_LIMITS.enterprise.maxDoctors > PLAN_LIMITS.pro.maxDoctors);
    assert.equal(PLAN_LIMITS.starter.maxBranches, 1);
    assert.equal(PLAN_LIMITS.pro.maxBranches, 2);
    assert.equal(PLAN_LIMITS.enterprise.maxBranches, 3);
  });

  test("weekly report: Monday morning, last week's numbers, once", async () => {
    const clinic = await setPlan("enterprise");
    let monday = today;
    while (weekdayOf(monday) !== 1) monday = addDays(monday, 1);
    const id = await booking.book({ clinicId, doctorId: mehtaId, visitDate: today, name: "Weekly Patient", phone: phone(), age: 40, source: "whatsapp", consent: true });
    await appointments().updateOne({ _id: id }, { $set: { visitDate: addDays(monday, -3), status: "done", paymentStatus: "paid", consultationFee: 500 } });
    const outbox = () => collection<{ subject: string }>("mail_outbox").countDocuments({ subject: /last week/ } as never);
    await runEnterpriseAutomations(notifications, clinic, { date: monday, minutes: 7 * 60 }, new Date());
    assert.equal(await outbox(), 0, "not before 8 am");
    await runEnterpriseAutomations(notifications, clinic, { date: monday, minutes: 9 * 60 }, new Date());
    await runEnterpriseAutomations(notifications, clinic, { date: monday, minutes: 10 * 60 }, new Date());
    assert.equal(await outbox(), 1);
  });

  test("doctor brief: one WhatsApp to the doctor in the hour before the first shift", async () => {
    const clinic = await setPlan("enterprise");
    await collection<{ _id: string }>("doctors").updateOne({ _id: mehtaId }, { $set: { whatsappPhone: "+919811155555" } });
    await booking.book({ clinicId, doctorId: mehtaId, visitDate: today, name: "Brief Patient", phone: phone(), age: 30, source: "whatsapp", consent: true });
    const briefs = () => collection("messages").countDocuments({ template: "doctor_brief", to: "+919811155555" } as never);
    await runEnterpriseAutomations(notifications, clinic, { date: today, minutes: 7 * 60 }, new Date());
    assert.equal(await briefs(), 0, "too early");
    await runEnterpriseAutomations(notifications, clinic, { date: today, minutes: 8 * 60 + 30 }, new Date());
    await runEnterpriseAutomations(notifications, clinic, { date: today, minutes: 8 * 60 + 45 }, new Date());
    assert.equal(await briefs(), 1);
  });

  test("long wait: the desk hears once when the first in line has waited an hour", async () => {
    const clinic = await setPlan("enterprise");
    const id = await booking.book({ clinicId, doctorId: mehtaId, visitDate: today, name: "Waiting Patient", phone: phone(), age: 50, source: "walkin", consent: true });
    await appointments().updateOne({ _id: id }, { $set: { status: "arrived", arrivedAt: new Date(Date.now() - 90 * 60_000).toISOString() } });
    const alerts = () => collection("inbox_items").countDocuments({ clinicId, title: /Long wait/ } as never);
    await runEnterpriseAutomations(notifications, clinic, { date: today, minutes: 11 * 60 }, new Date());
    await runEnterpriseAutomations(notifications, clinic, { date: today, minutes: 11 * 60 + 15 }, new Date());
    assert.equal(await alerts(), 1);
  });

  test("Starter gets none of the advanced automations, and cannot choose its messages", async () => {
    const clinic = await setPlan("starter");
    await collection("automation_claims").deleteMany({});
    const before = await collection("messages").countDocuments({ template: { $in: ["doctor_brief", "doctor_brief_pro"] } } as never);
    await runEnterpriseAutomations(notifications, clinic, { date: today, minutes: 8 * 60 + 30 }, new Date());
    assert.equal(await collection("messages").countDocuments({ template: { $in: ["doctor_brief", "doctor_brief_pro"] } } as never), before);
    assert.equal(clinic.automation.noShowRebook, false, "Starter's fixed set leaves out the outreach messages");
    assert.equal(clinic.automation.bookingConfirmation, true);
    await assert.rejects(
      auth.updateSettings(owner, { name: "City Clinic", address: null, phone: null, turnAlertAhead: 2, automation: { noShowRebook: true } }),
      { statusCode: 403, message: /Pro plan/ },
    );
    await setPlan("enterprise");
  });

  test("CSV export: Enterprise owner only, every visit, spreadsheet-safe", async () => {
    await setPlan("enterprise");
    await booking.book({ clinicId, doctorId: mehtaId, visitDate: today, name: "=HYPERLINK(\"x\")", phone: phone(), age: 33, source: "whatsapp", consent: true });
    const { csv, filename } = await reports.visitsCsv(owner, addDays(today, -30), today);
    assert.match(filename, /^city-clinic-visits-/);
    assert.match(csv, /^﻿Date,Token,Patient,Phone,Doctor/);
    assert.match(csv, /'=HYPERLINK/);
    assert.doesNotMatch(csv, /,=HYPERLINK/);
    const summary = await reports.summary(owner, addDays(today, -30), today);
    assert.ok(summary.total >= 1);

    await assert.rejects(reports.visitsCsv({ ...owner, role: "receptionist" }, today, today), { statusCode: 403 });
    await assert.rejects(reports.visitsCsv(owner, today, addDays(today, 400)), { statusCode: 400 });
    await setPlan("pro");
    await assert.rejects(reports.visitsCsv(owner, today, today), { statusCode: 403, message: /Enterprise/ });
  });

  test("insights: daily trend, payment modes, pending fees, sources, waits and peak hours", async () => {
    await setPlan("enterprise");
    const day = addDays(today, -40);
    const ids: string[] = [];
    for (const source of ["walkin", "whatsapp", "web"] as const) {
      const id = await booking.book({ clinicId, doctorId: mehtaId, visitDate: today, name: `Insight ${source}`, phone: phone(), age: 30, source: "whatsapp", consent: true });
      await appointments().updateOne({ _id: id }, { $set: { source } } as never);
      ids.push(id);
    }
    void day;
    // Visit 1: paid ₹500 by UPI, arrived 10:00 IST, seen 10:20, done 10:30. Visit 2: done, ₹300 pending.
    const at = (hhmm: string) => new Date(`${today}T${hhmm}:00+05:30`).toISOString();
    await appointments().updateOne({ _id: ids[0]! }, { $set: { status: "done", consultationFee: 500, paymentStatus: "paid", paymentMode: "upi", arrivedAt: at("10:00"), startedAt: at("10:20"), completedAt: at("10:30") } } as never);
    await appointments().updateOne({ _id: ids[1]! }, { $set: { status: "done", consultationFee: 300, paymentStatus: "pending", arrivedAt: at("10:40"), startedAt: at("10:50"), completedAt: at("11:00") } } as never);
    const s = await reports.summary(owner, today, today);
    assert.equal(s.days.length, 1);
    assert.ok(s.days[0]!.visits >= 3);
    assert.ok(s.paymentModes.upi >= 500);
    assert.ok(s.pending.amount >= 300 && s.pending.count >= 1);
    assert.ok(s.walkIns >= 1 && s.whatsapp >= 1 && s.web >= 1);
    assert.ok((s.peakHours.find((row) => row.hour === 10)?.arrivals ?? 0) >= 2);
    assert.ok(s.avgWaitMinutes !== null && s.avgWaitMinutes >= 10);
    assert.ok(s.avgConsultMinutes !== null && s.avgConsultMinutes >= 10);
    const mehta = s.doctors.find((row) => row.name.includes("Mehta"));
    assert.ok(mehta && mehta.collected >= 500);
    // A week range always has 7 days, even with no visits on most of them.
    assert.equal((await reports.summary(owner, addDays(today, -6), today)).days.length, 7);
  });

  test("own WhatsApp number: Pro and Enterprise, not Starter; Meta is asked before going live", async () => {
    await setPlan("starter");
    const base = { name: "City Clinic", address: null, phone: null, turnAlertAhead: 2 };
    await assert.rejects(
      createWhatsAppConnectionService((async () => new Response("{}")) as typeof fetch).check(owner, "1234567890"),
      { statusCode: 403, message: /Pro and Enterprise/ },
    );
    await setPlan("pro");
    const saved = await auth.updateSettings(owner, {
      ...base,
      whatsappPhoneNumberId: "1234567890",
      whatsappDisplayPhone: "+919812300000",
      whatsappBusinessAccountId: "5550001112",
    });
    assert.equal(saved.clinic?.whatsappChannelType, "dedicated");
    assert.equal(saved.clinic?.whatsappBusinessAccountId, "5550001112");
    await assert.rejects(auth.updateSettings(owner, { ...base, whatsappBusinessAccountId: "not-digits" }), { statusCode: 400 });

    const previous = process.env.WHATSAPP_TOKEN;
    process.env.WHATSAPP_TOKEN = "test-token";
    try {
      const calls: string[] = [];
      const meta = (numbersInAccount: string[]) =>
        (async (url: string | URL, init?: RequestInit) => {
          const path = String(url);
          calls.push(`${init?.method ?? "GET"} ${path.replace(/\?.*$/, "")}`);
          if (path.includes("/phone_numbers")) return new Response(JSON.stringify({ data: numbersInAccount.map((id) => ({ id })) }));
          if (path.includes("/subscribed_apps")) return new Response(JSON.stringify({ success: true }));
          return new Response(JSON.stringify({ display_phone_number: "+91 98123 00000", verified_name: "City Clinic", name_status: "APPROVED", quality_rating: "GREEN" }));
        }) as typeof fetch;
      const check = await createWhatsAppConnectionService(meta(["1234567890"])).check(owner, "1234567890", "5550001112");
      assert.equal(check.ok, true);
      assert.equal(check.verifiedName, "City Clinic");
      assert.ok(calls.some((call) => call === "POST https://graph.facebook.com/v22.0/5550001112/subscribed_apps"), "replies are subscribed");
      const otherAccount = await createWhatsAppConnectionService(meta(["999"])).check(owner, "1234567890", "5550001112");
      assert.equal(otherAccount.ok, false);
      assert.match(otherAccount.message, /not in that WhatsApp Business Account/);
      const refused = (async () => new Response("{}", { status: 400 })) as typeof fetch;
      assert.equal((await createWhatsAppConnectionService(refused).check(owner, "1234567890")).ok, false);
      assert.equal((await createWhatsAppConnectionService(meta([])).check(owner, "abc")).ok, false);
    } finally {
      process.env.WHATSAPP_TOKEN = previous;
    }
  });

  test("own number before Meta approves its templates: the ClinicTurn number sends; once live, only the own number", async () => {
    await setPlan("pro");
    const { WhatsAppSendError } = await import("../whatsapp/cloud.ts");
    await auth.updateSettings(owner, { name: "City Clinic", address: null, phone: null, turnAlertAhead: 2, whatsappPhoneNumberId: "1234567890", whatsappDisplayPhone: "+919812300000" });
    const sends: Array<string | undefined> = [];
    let ownFails = false;
    const provider: WhatsAppProvider = {
      async send(message) {
        sends.push(message.fromPhoneNumberId);
        if (message.fromPhoneNumberId && ownFails) throw new WhatsAppSendError(404, "132001", "template does not exist");
        return { id: `mock_${crypto.randomUUID()}` };
      },
    };
    const notifications = createNotificationService(provider, "https://clinicturn.com", { enqueue: async () => undefined });
    const send = async () => {
      const to = phone();
      const appointmentId = await booking.book({ clinicId, doctorId: mehtaId, visitDate: addDays(today, 1), name: "Asha", phone: to, age: 30, source: "whatsapp", consent: true });
      const queued = await notifications.queueTemplate({ clinicId, appointmentId, to, template: "visit_booked", params: ["Asha", "Dr Mehta", "Mon", "4", "https://x"] });
      await notifications.sendOne(queued.id!).catch(() => undefined);
      return (await collection<{ status: string }>("messages").findOne({ _id: queued.id! } as never))?.status;
    };
    // Waiting for approval: straight from the ClinicTurn number, the own number is not tried.
    assert.equal(await send(), "sent");
    assert.deepEqual(sends, [undefined]);
    // Live: from the own number only, and a failure there does not fall back to ClinicTurn's.
    await updateClinic(clinicId, { whatsappOwnLineLiveAt: new Date().toISOString() });
    sends.length = 0;
    assert.equal(await send(), "sent");
    assert.deepEqual(sends, ["1234567890"]);
    ownFails = true;
    sends.length = 0;
    assert.notEqual(await send(), "sent");
    assert.deepEqual(sends, ["1234567890"], "the ClinicTurn number is not used");
    await updateClinic(clinicId, { whatsappOwnLineLiveAt: null });
  });
});
