import assert from "node:assert/strict";
import { after, before, describe, test } from "node:test";
import { closeDatabase, collection, openDatabase, seedIfEmpty } from "../db/database.ts";
import { botKeyword } from "../lib/bot-i18n.ts";
import { addDays, kolkataToday } from "../lib/dates.ts";
import { findClinicBySlug, insertClinic, updateClinic } from "../repositories/clinic.repository.ts";
import { enqueueOutbound } from "../repositories/message.repository.ts";
import { activeAppointmentsForPhone } from "../repositories/appointment.repository.ts";
import { insertDoctor, listDoctors, replaceSchedules } from "../repositories/doctor.repository.ts";
import { createBookingService } from "../services/clinic/booking.service.ts";
import { createBotService } from "../services/whatsapp/bot.service.ts";
import { createVisitChangeService } from "../services/public/visit-change.service.ts";
import { createNotificationService } from "../services/whatsapp/notification.service.ts";
import { interactiveBody } from "../whatsapp/cloud.ts";
import { readWhatsAppEvents } from "../whatsapp/events.ts";
import type { InteractiveReply, OutboundMessage, WhatsAppProvider } from "../whatsapp/provider.ts";
import { TEMPLATE_BUTTON_KEYWORDS, TEMPLATE_CATALOG, templateLintErrors } from "../whatsapp/template-catalog.ts";

describe("WhatsApp buttons", () => {
  test("every template button is a word the bot understands, and every template passes Meta's rules", () => {
    for (const template of TEMPLATE_CATALOG) {
      for (const version of [template, template.next].filter(Boolean)) {
        assert.deepEqual(templateLintErrors(version!), [], `${template.name}`);
        // A one-time code's "Copy code" copies the code; it never comes back as a reply.
        for (const button of (version!.buttons ?? []).filter((row) => row.type !== "OTP")) {
          assert.ok(botKeyword(button.text), `${template.name}: "${button.text}" has no bot keyword`);
          assert.equal(botKeyword(button.text), TEMPLATE_BUTTON_KEYWORDS[button.text.toLowerCase()]);
        }
      }
    }
  });

  test("a tapped action button is read by its id, whatever language its title is in", () => {
    const tap = (reply: object, type = "interactive") => ({
      entry: [{ changes: [{ value: { messages: [{ id: "wamid.1", from: "919800000000", type, ...reply }] } }] }],
    });
    const fromButton = readWhatsAppEvents(tap({ interactive: { type: "button_reply", button_reply: { id: "kw:status", title: "मेरी विज़िट" } } }));
    assert.equal(fromButton.messages[0]?.text.body, "status");
    assert.equal(fromButton.messages[0]?.label, "मेरी विज़िट", "the desk log shows what the patient tapped");
    const numbered = readWhatsAppEvents(tap({ interactive: { type: "list_reply", list_reply: { id: "opt_2", title: "2. Mon, 16 Nov" } } }));
    assert.equal(numbered.messages[0]?.text.body, "2. Mon, 16 Nov");
    const template = readWhatsAppEvents(tap({ button: { text: "Running late", payload: "Running late" } }, "button"));
    assert.equal(botKeyword(template.messages[0]?.text.body ?? ""), "late");
  });

  test("a menu with descriptions goes out as a list with a header and footer", () => {
    const body = interactiveBody({
      to: "+919800000000",
      text: "x",
      interactive: {
        prompt: "How can we help?",
        options: [
          { id: "kw:book", title: "Book a visit", description: "A new visit" },
          { id: "kw:status", title: "My visit", description: "Queue number" },
        ],
        button: "Options",
        footer: "Reply MENU any time",
      },
    } as OutboundMessage);
    assert.equal(body.interactive.type, "list");
    assert.deepEqual((body.interactive as { footer?: { text: string } }).footer, { text: "Reply MENU any time" });
    const rows = (body.interactive.action as { sections: Array<{ rows: Array<{ id: string; description?: string }> }> }).sections[0]?.rows;
    assert.equal(rows?.[0]?.id, "kw:book");
    assert.equal(rows?.[0]?.description, "A new visit");
    const buttons = interactiveBody({
      to: "+919800000000",
      text: "x",
      interactive: { prompt: "Done", options: [{ id: "kw:status", title: "My visit" }] },
    } as OutboundMessage);
    assert.equal(buttons.interactive.type, "button");
  });
});

describe("WhatsApp buttons against a database", () => {
  const provider: WhatsAppProvider = { async send() { return { id: `mock_${crypto.randomUUID()}` }; } };
  const notifications = createNotificationService(provider, "http://localhost:3000", { enqueue: async () => undefined });
  const booking = createBookingService(notifications);
  const bot = createBotService(booking, notifications);
  const today = kolkataToday();
  let clinicId = "";
  let mehtaId = "";
  let counter = 0;
  const nextPhone = () => `+9195${String(40000000 + ++counter)}`;
  const say = (phone: string) => (text: string) => bot.handle(phone.slice(1), text, `wamid.${crypto.randomUUID()}`);
  const lastReply = async (phone: string) =>
    (await collection<{ to: string; interactive?: InteractiveReply | null; createdAt: string }>("messages")
      .find({ to: phone, template: null } as never)
      .sort({ createdAt: -1 })
      .limit(1)
      .next())?.interactive ?? null;
  const ids = (reply: InteractiveReply | null) => (reply?.options ?? []).map((option) => (typeof option === "string" ? option : option.id));
  // The in-chat day picker that moves a visit ("Book again" after a missed visit uses it).
  const startMove = async (phone: string, visitId: string) =>
    collection("conversations").updateOne(
      { clinicId, phoneE164: phone } as never,
      { $set: { state: "CHOOSE_DAY", context: { doctorId: mehtaId, rescheduleId: visitId }, updatedAt: new Date().toISOString() } } as never,
      { upsert: true },
    );
  const inbox = (title: string) => collection("inbox_items").countDocuments({ clinicId, title } as never);
  const book = (visitDate: string, name: string, phone: string) =>
    booking.book({ clinicId, doctorId: mehtaId, visitDate, name, phone, age: 30, source: "whatsapp", consent: true });

  before(async () => {
    await openDatabase({ ephemeral: true });
    await seedIfEmpty();
    clinicId = (await findClinicBySlug("city-clinic"))!.id;
    mehtaId = (await listDoctors(clinicId)).find((doctor) => doctor.name.includes("Mehta"))!.id;
    await replaceSchedules(mehtaId, [0, 1, 2, 3, 4, 5, 6].map((weekday) => ({ weekday, startTime: "00:00", endTime: "23:59", maxTokens: 100 })));
    await updateClinic(clinicId, { chatRepliesAllowed: true });
  });
  after(async () => closeDatabase());

  test("a patient with a visit gets the full menu, and each button does its job", async () => {
    const phone = nextPhone();
    await book(today, "Menu Patient", phone);
    const send = say(phone);

    assert.match(await send("hi"), /How can we help you today/);
    const menu = await lastReply(phone);
    assert.deepEqual(ids(menu), ["kw:book", "kw:status", "kw:change", "kw:cancel", "kw:location", "kw:timings", "kw:fees", "kw:help", "kw:language"]);
    assert.doesNotMatch(menu?.prompt ?? "", /HINDI|GUJARATI/, "no language line under the menu");

    const status = await send("status");
    assert.match(status, /\*Your visit\*\n\nPatient: Menu Patient\nDoctor: Dr\. Mehta/);
    assert.deepEqual(ids(await lastReply(phone)), ["kw:change", "kw:cancel", "kw:location"]);

    assert.match(await send("location"), /City Clinic/);
    assert.match(await send("book"), /Which doctor|Choose a day/);
  });

  test("template buttons: on my way, running late, and ask the clinic reach the desk", async () => {
    const phone = nextPhone();
    await book(today, "Late Patient", phone);
    const before = { late: await inbox("Patient running late"), help: await inbox("Patient wants to talk"), way: await inbox("Patient is on the way") };
    assert.match(await say(phone)("On my way"), /knows you are coming/);
    assert.match(await say(phone)("Running late"), /running late/);
    // The desk cannot type in the chat until ClinicTurn approves it, so the bot promises no reply here.
    await updateClinic(clinicId, { chatRepliesAllowed: false });
    assert.match(await say(phone)("Ask the clinic"), /does not reply in this chat/);
    assert.match(await say(phone)("Is parking available?"), /the clinic has your message[\s\S]*call/);
    await updateClinic(clinicId, { chatRepliesAllowed: true });
    assert.match(await say(phone)("Ask the clinic"), /A person at the desk will reply/);
    assert.equal(await inbox("Patient is on the way"), before.way + 1);
    assert.equal(await inbox("Patient running late"), before.late + 1);
    assert.equal(await inbox("Patient wants to talk"), before.help + 2);
  });

  test("feedback buttons: a happy tap thanks them, an unhappy one tells the desk", async () => {
    const phone = nextPhone();
    await book(today, "Rating Patient", phone);
    const before = await inbox("Low patient rating");
    assert.match(await say(phone)("Excellent"), /Thank you for your rating/);
    assert.match(await say(phone)("Not happy"), /sorry/);
    assert.equal(await inbox("Low patient rating"), before + 1);
    // A stranger typing "good" is not rating anything.
    assert.doesNotMatch(await say(nextPhone())("good"), /rating/);
  });

  test("ratings are kept against the visit; an unhappy patient says what went wrong; the owner sees it all", async () => {
    const { createFeedbackService } = await import("../services/clinic/feedback.service.ts");
    const { createAuthService } = await import("../services/clinic/auth.service.ts");
    const auth = createAuthService("test-secret-test-secret-test-secret");
    const owner = await auth.requireStaff(`Bearer ${(await auth.login("owner@cityclinic.test", "owner12345")).token}`);
    const feedback = createFeedbackService();
    const before = (await feedback.list(owner, 30)).summary.count;

    const sad = nextPhone();
    const sadVisit = await book(today, "Unhappy Patient", sad);
    await collection<{ _id: string }>("appointments").updateOne({ _id: sadVisit }, { $set: { status: "done" } });
    assert.match(await say(sad)("Not happy"), /What went wrong/);
    const notes = await inbox("Patient feedback");
    // Words like "token" or "time" in a sentence do not start a booking.
    assert.match(await say(sad)("Waited 90 minutes after my token time"), /reached the City Clinic team/);
    assert.equal(await inbox("Patient feedback"), notes + 1);
    // The next message is the bot again, not another note.
    assert.doesNotMatch(await say(sad)("status"), /reached the City Clinic team/);

    const glad = nextPhone();
    const gladVisit = await book(today, "Happy Patient", glad);
    await collection<{ _id: string }>("appointments").updateOne({ _id: gladVisit }, { $set: { status: "done" } });
    await say(glad)("Good");
    // A second tap changes the rating; it does not count twice.
    await say(glad)("Excellent");

    const list = await feedback.list(owner, 30);
    assert.equal(list.summary.count, before + 2);
    const sadRow = list.items.find((row) => row.appointmentId === sadVisit)!;
    assert.deepEqual([sadRow.rating, sadRow.comment, sadRow.doctorName], [2, "Waited 90 minutes after my token time", "Dr. Mehta"]);
    assert.equal(sadRow.phoneLast4, sad.slice(-4), "only the last four digits");
    assert.equal(list.items.find((row) => row.appointmentId === gladVisit)!.rating, 5);
    assert.ok(list.summary.toFollowUp >= 1);
    assert.ok(list.summary.byDoctor.some((row) => row.doctorName === "Dr. Mehta"));
    await feedback.followUp(owner, sadRow.id, true);
    assert.ok((await feedback.list(owner, 30)).items.find((row) => row.id === sadRow.id)!.followedUpAt);
  });

  test("book follow-up picks the same doctor; tapping Yes on consent books the visit", async () => {
    const phone = nextPhone();
    const visitId = await book(today, "Follow Patient", phone);
    await collection<{ _id: string }>("appointments").updateOne({ _id: visitId }, { $set: { status: "done", visitDate: addDays(today, -3) } });
    const send = say(phone);
    assert.match(await send("Book follow-up"), /Dr\. Mehta is available on these days/);
    await send("1");
    await send("Follow Patient");
    await send("1. Male");
    assert.match(await send("40"), /Your consent/);
    assert.match(await send("1. Yes, I agree"), /Booking confirmed/);
    const open = await collection("appointments").countDocuments({ clinicId, status: "booked", visitDate: { $gte: today } } as never);
    assert.ok(open >= 1);
  });

  test("cancel from a template button, then book again", async () => {
    const phone = nextPhone();
    await book(addDays(today, 2), "Cancel Patient", phone);
    const send = say(phone);
    assert.match(await send("Cancel visit"), /Cancel this visit\?[\s\S]*Cancel Patient/);
    assert.equal((await lastReply(phone))?.options?.length, 2, "Yes, cancel it / Keep my visit");
    assert.match(await send("1"), /Visit cancelled/);
    assert.deepEqual(ids(await lastReply(phone)), ["kw:book", "kw:help"]);
    assert.match(await send("Book again"), /Choose a day/);
  });
  test("change date in the patient's own words moves the right visit, and a family with 3 visits can tell them apart", async () => {
    const phone = nextPhone();
    const send = say(phone);
    // Days no other test here books on.
    const day = (n: number) => addDays(today, n + 8);
    const first = await book(day(2), "Asha Patel", phone);
    // Their own words reach the change flow, not the menu.
    for (const words of ["Date change", "reschedule", "date badalni hai", "I want to change my appointment", "तारीख बदलें"]) {
      await collection("conversations").deleteMany({ phoneE164: phone } as never);
      assert.match(await send(words), /Change date|तारीख या समय बदलें/, words);
    }
    await collection("conversations").deleteMany({ phoneE164: phone } as never);
    await send("english");
    const confirm = await send("change");
    assert.match(confirm, /Asha Patel · Dr\. Mehta/, "names the visit being changed");
    assert.match(confirm, /What would you like to change\? Your visit stays booked/);
    assert.deepEqual(ids(await lastReply(phone)), [`do:sametime:${first}`, `do:otherday:${first}`, "do:keep"]);
    // A list from an old message (before this flow) still works: cancel, then the booking link.
    const legacy = await book(day(3), "Old Message", phone);
    const done = await send(`do:changego:${legacy}`);
    assert.match(done, /Old visit cancelled/);
    assert.match(done, new RegExp(`/book/city-clinic\\?doctor=${mehtaId}`), "a link to book the new day with the same doctor");
    assert.deepEqual((await activeAppointmentsForPhone(phone)).map((visit) => visit.id), [first], "only that visit was cancelled");
    await send(`do:sametime:${first}`);
    await send("do:keep");

    // A date typed the way people write it, when moving a visit in the chat.
    // The first visit is still booked: it is the one that moves.
    const mover = first;
    await startMove(phone, mover);
    const target = day(4);
    const moved = await send(`${Number(target.slice(8, 10))}/${Number(target.slice(5, 7))}`);
    assert.match(moved, /Visit moved/);
    assert.match(moved, /Earlier date: /);
    const open = (await activeAppointmentsForPhone(phone)).filter((visit) => visit.clinicId === clinicId);
    assert.deepEqual(open.map((visit) => visit.visitDate), [target]);

    // Three visits, two for the same person: each row says whose and which day.
    await book(day(5), "Asha Patel", phone);
    await book(day(6), "Kiran Patel", phone);
    assert.match(await send("kal nahi aa paunga"), /Which visit should be cancelled/);
    const cancelRows = (await lastReply(phone))?.options ?? [];
    const titles = cancelRows.map((option) => (typeof option === "string" ? option : option.title));
    assert.equal(new Set(titles).size, titles.length, "no two rows look the same");
    assert.ok(titles.every((title) => title.length <= 24));
    assert.match(titles[0] ?? "", /^1\. Asha · /);
    assert.match(titles.at(-1) ?? "", /Keep my visit/);
    await send(titles.at(-1)!);
    await send("change");
    const changeRows = (await lastReply(phone))?.options ?? [];
    assert.equal(changeRows.length, 3);
    assert.ok(changeRows.every((option) => typeof option !== "string" && /Dr\. Mehta · Queue no\./.test(option.description ?? "")));
  });

  test("change date or time: another time the same day keeps the queue number; another day asks its time", async () => {
    const phone = nextPhone();
    const send = say(phone);
    const visitDay = addDays(today, 30);
    const visitId = await book(visitDay, "Time Changer", phone);
    // Preserve changes for an older confirmed timed visit.
    await collection("appointments").updateOne({ _id: visitId } as never, { $set: { timeSlot: "10:00 AM - 10:15 AM" } });
    const before = (await activeAppointmentsForPhone(phone))[0]!;
    await send("english");

    // Same day, a tapped time.
    await send("change");
    const times = await send("1");
    assert.match(times, /Choose a new time[\s\S]*queue number stays the same/);
    assert.match(times, /type a time, like \*11:30\*/);
    const rows = ids(await lastReply(phone));
    const timeRows = rows.filter((id) => id.startsWith(`do:settime:${visitId}:`));
    assert.ok(timeRows.length > 0 && timeRows.length <= 8, "at most 8 times in one list");
    assert.deepEqual(rows.slice(-2), [`do:otherday:${visitId}`, "do:keep"]);
    const changed = await send(timeRows[0]!);
    assert.match(changed, /\*Time changed\* ✅[\s\S]*Queue number: \d+ \(same as before\)/);
    const afterTap = (await activeAppointmentsForPhone(phone))[0]!;
    assert.equal(afterTap.id, visitId, "the same visit, not a new one");
    assert.equal(afterTap.tokenNo, before.tokenNo);
    assert.ok(afterTap.timeSlot);

    // Same day, a typed time ("10:15 am" style) from the offered list.
    await send("change");
    await send("1");
    const reply = await lastReply(phone);
    const offered = (reply?.options ?? []).map((option) => (typeof option === "string" ? option : option.title)).find((title) => /\d:\d{2} [AP]M - /.test(title))!;
    const typed = offered.replace(/^\d+\. /, "").split(" - ")[0]!.toLowerCase();
    assert.match(await send(typed), /\*Time changed\* ✅/, typed);
    assert.equal((await activeAppointmentsForPhone(phone))[0]!.timeSlot?.split(" - ")[0]?.toLowerCase(), typed);
    // A time that is not free is not guessed.
    await send("change");
    await send("1");
    assert.match(await send("3:07 am"), /not free/);
    await send("do:keep");

    // Another day: the day, then its time; the visit moves only when the time is picked.
    await send("change");
    assert.match(await send("2"), /Choose a new day[\s\S]*You choose the time next/);
    const dayTimes = await send("1");
    assert.match(dayTimes, /Choose a time on/);
    assert.ok(ids(await lastReply(phone)).includes(ids(await lastReply(phone)).find((id) => id.startsWith("do:movequeue:"))!), "joining the queue is offered");
    assert.equal((await activeAppointmentsForPhone(phone))[0]!.id, visitId, "nothing moved yet");
    const moved = await send("1");
    assert.match(moved, /\*Visit moved\* ✅[\s\S]*Time: /);
    const now = await activeAppointmentsForPhone(phone);
    assert.equal(now.length, 1);
    assert.notEqual(now[0]!.visitDate, visitDay);
  });

  test("a signed link moves a daily token, to a time or in queue order, without losing it on failure", async () => {
    const previous = process.env.SESSION_SECRET;
    process.env.SESSION_SECRET = "test-secret-test-secret-test-secret";
    try {
      const changes = createVisitChangeService(booking, notifications);
      const phone = nextPhone();
      const send = say(phone);
      const day = addDays(today, 7);
      await book(day, "Daily Token", phone);
      await send("english");
      const link = (await send("change")).match(/change\?t=(\S+)/);
      assert.ok(link);
      const token = decodeURIComponent(link[1]!);
      const info = await changes.info(token);
      assert.equal(info.days.find((row) => row.date === day)?.current, true, "its own day is offered for a time");
      const target = info.days.find((row) => !row.current)!.date;
      assert.ok((await changes.slots(token, day)).slots.length > 0);
      await assert.rejects(changes.change(token, { visitDate: target, timeSlot: "3:07 AM - 3:11 AM" }), /just taken/);
      assert.equal((await changes.info(token)).visit.visitDate, day);
      const moved = await changes.change(token, { visitDate: target, timeSlot: null });
      assert.equal(moved.visit.timeSlot, null);
      assert.equal(moved.visit.visitDate, target);
      assert.equal((await activeAppointmentsForPhone(phone)).length, 1);
    } finally {
      if (previous === undefined) delete process.env.SESSION_SECRET;
      else process.env.SESSION_SECRET = previous;
    }
  });

  test("change date or time sends a link; its page offers only upcoming days and free times, and moves the visit", async () => {
    const previous = process.env.SESSION_SECRET;
    process.env.SESSION_SECRET = "test-secret-test-secret-test-secret";
    try {
      const changes = createVisitChangeService(booking, notifications);
      const phone = nextPhone();
      const send = say(phone);
      const visitDay = addDays(today, 2);
      const legacyId = await book(visitDay, "Link Patient", phone);
      await collection("appointments").updateOne({ _id: legacyId } as never, { $set: { timeSlot: "10:00 AM - 10:15 AM" } });
      await send("english");
      const reply = await send("change");
      const link = reply.match(/https?:\/\/\S+\/book\/city-clinic\/change\?t=(\S+)/);
      assert.ok(link, reply);
      assert.match(reply, /stays booked until you confirm/);
      const token = decodeURIComponent(link[1]!);

      const info = await changes.info(token);
      assert.equal(info.visit.patientName, "Link Patient");
      assert.equal(info.blocked, null);
      assert.ok(info.days.length > 1);
      assert.ok(info.days.every((day) => day.date > today), "no today and no past day");
      assert.ok(info.days.some((day) => day.date === visitDay && day.current), "its own day stays, for a new time");
      assert.deepEqual((await changes.slots(token, today)).slots, [], "today offers no times");

      // Same day: only free times; the queue number stays.
      const before = (await activeAppointmentsForPhone(phone))[0]!;
      const { slots } = await changes.slots(token, visitDay);
      assert.ok(slots.length > 3);
      const same = await changes.change(token, { visitDate: visitDay, timeSlot: slots[3]!.slot });
      assert.equal(same.sameDay, true);
      assert.equal(same.visit.tokenNo, before.tokenNo);
      assert.equal(same.visit.timeSlot, slots[3]!.slot);
      assert.ok(!(await changes.slots(token, visitDay)).slots.some((row) => row.slot === slots[3]!.slot), "its own time is not listed again");
      await assert.rejects(changes.change(token, { visitDate: today, timeSlot: null }), /not open/);

      // Another day, with a time: the visit moves, nothing to type.
      const target = info.days.find((day) => !day.current)!.date;
      const free = (await changes.slots(token, target)).slots;
      const moved = await changes.change(token, { visitDate: target, timeSlot: free[0]!.slot });
      assert.equal(moved.sameDay, false);
      const open = await activeAppointmentsForPhone(phone);
      assert.deepEqual(open.map((visit) => [visit.visitDate, visit.timeSlot]), [[target, free[0]!.slot]]);
      assert.equal((await changes.info(token)).visit.visitDate, target, "the first link follows the visit to its new day");
      assert.ok(moved.token, "a fresh link to change it again");

      await assert.rejects(changes.info(`${token.slice(0, -3)}abc`), /expired/);
      assert.ok((await inbox("Patient changed a visit online")) >= 2, "the desk is told");
    } finally {
      if (previous === undefined) delete process.env.SESSION_SECRET;
      else process.env.SESSION_SECRET = previous;
    }
  });

  test("every day list shows how to type a date, and a booking or date change can be stopped at any step", async () => {
    const phone = nextPhone();
    const send = say(phone);
    await send("BOOK city-clinic");
    // Booking: the doctor list and the day list both have a way out; the date format is shown.
    const doctorList = await send("english");
    assert.match(doctorList, /book online[\s\S]*\/book\/city-clinic/, "the chat also offers the booking page to pick a visit day");
    assert.equal(ids(await lastReply(phone)).at(-1), "do:stop");
    const days = await send("1");
    assert.match(days, /like \*20\/11\*, \*20 Nov\*/);
    assert.equal(ids(await lastReply(phone)).at(-1), "do:stop");
    assert.match(await send("do:stop"), /booking is stopped\. Nothing was saved/);
    // Typing CANCEL half-way through the questions stops the booking too.
    await send("book");
    await send("1");
    assert.match(await send("1"), /full name\?[\s\S]*reply CANCEL/);
    assert.match(await send("cancel"), /booking is stopped/);
    assert.equal((await activeAppointmentsForPhone(phone)).length, 0);
    // "kal" is tomorrow.
    await send("book");
    await send("1");
    assert.match(await send("kal"), /full name/);
    await send("rehne do");

    // Changing a date: the way out keeps the visit where it was.
    const when = addDays(today, 9);
    await book(when, "Stay Patient", phone);
    assert.match(await send("change"), /Stay Patient/);
    assert.equal(ids(await lastReply(phone)).at(-1), "do:keep");
    assert.match(await send("do:keep"), /nothing was changed\. Your visit stays on/);
    // Moving in the chat: the way out keeps the old date.
    const stay = (await activeAppointmentsForPhone(phone))[0]!;
    await startMove(phone, stay.id);
    await send("2020-01-01"); // not open: the day list comes back
    assert.equal(ids(await lastReply(phone)).at(-1), "do:stop");
    assert.match(await send("do:stop"), /nothing was changed\. Your visit stays on/);
    const open = await activeAppointmentsForPhone(phone);
    assert.deepEqual(open.map((visit) => visit.visitDate), [when]);
  });

  test("reschedule on WhatsApp keeps every booking rule and never shows another patient", async () => {
    const phone = nextPhone();
    const day1 = addDays(today, 3);
    const day2 = addDays(today, 4);
    const day3 = addDays(today, 5);
    const visitId = await book(day1, "Mover Patient", phone);
    await collection<{ _id: string }>("appointments").updateOne({ _id: visitId }, { $set: { timeSlot: "10:00 AM - 10:30 AM" } });
    // Someone else already holds 10:00 on day 2.
    const other = await book(day2, "Private Person", nextPhone());
    await collection<{ _id: string }>("appointments").updateOne({ _id: other }, { $set: { timeSlot: "10:00 AM - 10:30 AM" } });
    // The same patient already has a visit with this doctor on day 3.
    await book(day3, "Mover Patient", phone);

    const send = say(phone);
    await startMove(phone, visitId);
    const moves = await inbox("Patient moved a visit on WhatsApp");
    assert.match(await send(day1), /already on/, "the same day is not a move");
    assert.match(await send(day3), /already has a visit/, "no second visit the same day");
    const moved = await send(day2);
    assert.match(moved, /Visit moved/);
    assert.match(moved, /queue order/, "the taken time is dropped, not shared");
    assert.doesNotMatch(moved, /Private Person/);
    const rows = await collection<{ timeSlot?: string | null }>("appointments")
      .find({ clinicId, visitDate: day2, status: "booked" } as never)
      .toArray();
    assert.equal(rows.filter((row) => row.timeSlot === "10:00 AM - 10:30 AM").length, 1, "only the other patient holds 10:00");
    assert.equal(await inbox("Patient moved a visit on WhatsApp"), moves + 1);
  });

  test("a full day is not offered and cannot be typed in", async () => {
    const phone = nextPhone();
    const full = addDays(today, 6);
    const visitId = await book(addDays(today, 7), "Full Day Patient", phone);
    await replaceSchedules(mehtaId, [0, 1, 2, 3, 4, 5, 6].map((weekday) => ({ weekday, startTime: "00:00", endTime: "23:59", maxTokens: 1 })));
    try {
      await book(full, "First Comer", nextPhone());
      const send = say(phone);
      await startMove(phone, visitId);
      assert.match(await send(full), /not open/);
      assert.equal((await collection<{ _id: string; status: string }>("appointments").findOne({ _id: visitId }))?.status, "booked");
    } finally {
      await replaceSchedules(mehtaId, [0, 1, 2, 3, 4, 5, 6].map((weekday) => ({ weekday, startTime: "00:00", endTime: "23:59", maxTokens: 100 })));
    }
  });

  test("taps update the visit for the desk: on my way, running late, and I will come", async () => {
    const phone = nextPhone();
    const todayVisit = await book(today, "Signal Today", phone);
    const reply = async (id: string) => (await collection<{ _id: string; patientReply?: string }>("appointments").findOne({ _id: id }))?.patientReply;
    await say(phone)("On my way");
    assert.equal(await reply(todayVisit), "on_way");
    await say(phone)("Running late");
    assert.equal(await reply(todayVisit), "late");

    const other = nextPhone();
    const tomorrow = await book(addDays(today, 1), "Signal Tomorrow", other);
    assert.match(await say(other)("I will come"), /Thank you for confirming/);
    assert.equal(await reply(tomorrow), "coming");
  });

  test("a cancel on WhatsApp reaches the desk", async () => {
    const phone = nextPhone();
    await book(addDays(today, 8), "Cancel Alert", phone);
    const before = await inbox("Patient cancelled on WhatsApp");
    await say(phone)("cancel");
    await say(phone)("1");
    assert.equal(await inbox("Patient cancelled on WhatsApp"), before + 1);
  });

  test("a tap on an old cancel list still means that visit, never a menu", async () => {
    const phone = nextPhone();
    const first = await book(addDays(today, 9), "Old List One", phone);
    const second = await book(addDays(today, 9), "Old List Two", phone);
    const send = say(phone);
    await send("cancel");
    const list = await lastReply(phone);
    assert.deepEqual(ids(list), [`do:cancel:${first}`, `do:cancel:${second}`, "do:keep"]);
    // The patient taps row 1, then row 2 of the same, now old, list (the screenshot from the clinic).
    // A tap asks first; only "Yes, cancel it" cancels, and it carries the visit.
    assert.match(await send(`do:cancel:${first}`), /Cancel this visit\?[\s\S]*Old List One/);
    assert.deepEqual(ids(await lastReply(phone)), [`do:cancelyes:${first}`, "do:keep"]);
    assert.match(await send(`do:cancelyes:${first}`), /Visit cancelled/);
    assert.match(await send(`do:cancel:${second}`), /Cancel this visit\?[\s\S]*Old List Two/);
    assert.match(await send(`do:cancelyes:${second}`), /Visit cancelled/, "the second visit is cancelled too");
    assert.match(await send(`do:cancel:${first}`), /already cancelled/, "a repeat tap says so, and changes nothing");
    // Someone else's visit id typed into the chat does nothing to it.
    const stranger = await book(addDays(today, 9), "Not Yours", nextPhone());
    assert.match(await send(`do:cancel:${stranger}`), /no upcoming visit to cancel/i);
    const row = await collection<{ status: string }>("appointments").findOne({ _id: stranger } as never);
    assert.equal(row?.status, "booked");
  });

  test("timings show the clinic's own weekly hours and the next closed day", async () => {
    const hours = [0, 1, 2, 3, 4, 5, 6].map((weekday) => ({
      weekday,
      closed: weekday === 0,
      open24Hours: false,
      shifts: [{ openTime: "09:00", closeTime: "13:00" }, { openTime: "17:00", closeTime: "21:00" }],
    }));
    await updateClinic(clinicId, { clinicWeeklyHours: hours, clinicHolidays: [{ date: addDays(today, 3), closed: true, open24Hours: false, label: "Diwali", shifts: [] }] });
    const phone = nextPhone();
    // Sunday is closed above, so book the next open day (tomorrow is Sunday when the suite runs on a Saturday).
    const tomorrow = addDays(today, 1);
    const openDay = new Date(`${tomorrow}T00:00:00Z`).getUTCDay() === 0 ? addDays(today, 2) : tomorrow;
    await book(openDay, "Timings Patient", phone);
    const reply = await say(phone)("timings");
    assert.match(reply, /Mon–Sat: 9 AM–1 PM, 5 PM–9 PM/);
    assert.match(reply, /Sun: Closed/);
    assert.match(reply, /Closed on:.*Diwali/);
    await updateClinic(clinicId, { clinicWeeklyHours: [], clinicHolidays: [] });
  });

  test("Change date or time tapped on one visit's message changes that visit, without a list of every visit", async () => {
    const phone = nextPhone();
    const send = say(phone);
    const openDay = (n: number) => {
      let day = addDays(today, n);
      while (new Date(`${day}T00:00:00Z`).getUTCDay() === 0) day = addDays(day, 1);
      return day;
    };
    await book(openDay(30), "Manya Singh", phone);
    const second = await book(openDay(33), "Vidhi Shah", phone);
    await send("english");
    // The confirmation the clinic sent for the second visit, as Meta numbered it.
    const sent = `wamid.sent-${crypto.randomUUID()}`;
    const marked = await collection("messages").updateOne({ appointmentId: second, direction: "out" } as never, { $set: { waMessageId: sent, status: "sent" } } as never);
    assert.equal(marked.matchedCount, 1, "the booking queued a confirmation for that visit");
    const tapped = await bot.handle(phone.slice(1), "Change date or time", `wamid.${crypto.randomUUID()}`, { replyTo: sent });
    assert.doesNotMatch(tapped, /Which visit would you like to change/);
    assert.match(tapped, /Vidhi Shah/, "names the visit whose message was tapped");
    assert.deepEqual(ids(await lastReply(phone)), [`do:sametime:${second}`, `do:otherday:${second}`, "do:keep"]);
    // Typed, or tapped on a message we cannot match, it still asks which visit.
    await send("do:keep");
    assert.match(await send("change"), /Which visit would you like to change/);
  });

  test("Cancel visit tapped on one visit's message asks about that visit only, and No keeps it", async () => {
    const phone = nextPhone();
    const send = say(phone);
    const openDay = (n: number) => {
      let day = addDays(today, n);
      while (new Date(`${day}T00:00:00Z`).getUTCDay() === 0) day = addDays(day, 1);
      return day;
    };
    const first = await book(openDay(36), "Kiran Rao", phone);
    const second = await book(openDay(38), "Meera Rao", phone);
    await send("english");
    const sent = `wamid.sent-${crypto.randomUUID()}`;
    await collection("messages").updateOne({ appointmentId: second, direction: "out" } as never, { $set: { waMessageId: sent, status: "sent" } } as never);
    const tapped = await bot.handle(phone.slice(1), "Cancel visit", `wamid.${crypto.randomUUID()}`, { replyTo: sent });
    assert.doesNotMatch(tapped, /Which visit should be cancelled/);
    assert.match(tapped, /Cancel this visit\?[\s\S]*Meera Rao/);
    assert.deepEqual(ids(await lastReply(phone)), [`do:cancelyes:${second}`, "do:keep"]);
    assert.match(await send("do:keep"), /nothing was cancelled/);
    const statuses = await collection<{ _id: string; status: string }>("appointments").find({ _id: { $in: [first, second] } } as never).toArray();
    assert.deepEqual(statuses.map((row) => row.status), ["booked", "booked"]);
    // Typed with several visits: which one, then confirm, then cancelled.
    assert.match(await send("cancel"), /Which visit should be cancelled/);
    assert.match(await send("1"), /Cancel this visit\?[\s\S]*Kiran Rao/);
    assert.match(await send("haan"), /Visit cancelled/);
    // "nahi" at the list keeps the visit too.
    await book(openDay(40), "Tara Rao", phone);
    assert.match(await send("cancel"), /Which visit should be cancelled/);
    assert.match(await send("nahi"), /nothing was cancelled/);
  });

  test("the desk can move a WhatsApp visit while the doctor is off duty; the patient cannot", async () => {
    const { setDoctorDuty } = await import("../repositories/doctor.repository.ts");
    const phone = nextPhone();
    const day = (n: number) => {
      let date = addDays(today, n);
      while (new Date(`${date}T00:00:00Z`).getUTCDay() === 0) date = addDays(date, 1);
      return date;
    };
    const visit = await book(day(40), "Off Duty Move", phone);
    await setDoctorDuty(clinicId, mehtaId, false);
    try {
      await assert.rejects(booking.reschedule(clinicId, visit, day(42)), { statusCode: 409 }, "a patient's own move is refused");
      const moved = await booking.reschedule(clinicId, visit, day(42), undefined, undefined, { byDesk: true });
      assert.ok(moved, "the desk's move goes through");
    } finally {
      await setDoctorDuty(clinicId, mehtaId, true);
    }
  });

  test("a greeting always gets the menu with the clinic's name; a QR scan still opens booking", async () => {
    const phone = nextPhone();
    const send = say(phone);
    await send("BOOK city-clinic");
    assert.match(await send("english"), /Which doctor/, "the QR's booking opens once the language is chosen");
    for (const hello of ["hi", "Hii 🙏", "namaste ji", "Good morning doctor", "menu"]) {
      assert.match(await send(hello), /Welcome to \*City Clinic\*[\s\S]*How can we help/, hello);
    }
    assert.deepEqual(ids(await lastReply(phone)), ["kw:book", "kw:timings", "kw:fees", "kw:location", "kw:help", "kw:language"], "no rows about a visit they do not have");
    assert.match(await send("BOOK city-clinic"), /Which doctor/);
  });

  test("a clinic with 20 doctors: every doctor can be reached from the list, and a number works on any page", async () => {
    const added: string[] = [];
    for (let index = 1; index <= 20; index += 1) {
      const id = `many-doctors-${index}`;
      added.push(id);
      await insertDoctor({ id, clinicId, name: `Dr. Zed ${String(index).padStart(2, "0")}`, specialty: "GP", avgConsultMinutes: 10 });
      await replaceSchedules(id, [0, 1, 2, 3, 4, 5, 6].map((weekday) => ({ weekday, startTime: "00:00", endTime: "23:59", maxTokens: 100 })));
    }
    try {
      const total = (await listDoctors(clinicId)).filter((doctor) => doctor.isActive && doctor.onDuty).length;
      const phone = nextPhone();
      const send = say(phone);
      await send("BOOK city-clinic");
      await send("english");
      const seen = new Set<string>();
      for (let page = 0; page < Math.ceil(total / 8); page += 1) {
        const rows = ids(await lastReply(phone));
        assert.ok(rows.length <= 10, "WhatsApp allows 10 rows");
        assert.equal(rows.at(-1), "do:stop");
        for (const row of rows.slice(0, -2)) seen.add(row);
        await send(rows.at(-2)!);
      }
      assert.equal(seen.size, total, "every doctor was on a page");
      assert.ok(ids(await lastReply(phone))[0]?.startsWith("1. "), "after the last page, the first again");
      assert.match(await send(String(total)), /Dr\. Zed 20 is available/);
    } finally {
      await collection("doctors").deleteMany({ _id: { $in: added } } as never);
    }
  });

  test("a doctor going off duty after the list was sent never turns the patient's tap into another doctor", async () => {
    const added = ["duty-a", "duty-b", "duty-c"];
    for (const [index, id] of added.entries()) {
      await insertDoctor({ id, clinicId, name: `Dr. Aaduty ${["Ek", "Do", "Teen"][index]}`, specialty: "GP", avgConsultMinutes: 10 });
      await replaceSchedules(id, [0, 1, 2, 3, 4, 5, 6].map((weekday) => ({ weekday, startTime: "00:00", endTime: "23:59", maxTokens: 100 })));
    }
    try {
      const phone = nextPhone();
      const send = say(phone);
      await send("BOOK city-clinic");
      await send("english");
      const rows = ids(await lastReply(phone));
      const teen = rows.find((row) => row.endsWith("Dr. Aaduty Teen"))!;
      const number = teen.split(".")[0]!;
      // The doctor above them leaves the list: every number below moves up by one.
      await collection("doctors").updateOne({ _id: "duty-a" } as never, { $set: { onDuty: false } } as never);
      assert.match(await send(number), /Dr\. Aaduty Teen is available/, "a typed number means the list the patient saw");
      await send("BOOK city-clinic");
      assert.match(await send(teen), /Dr\. Aaduty Teen is available/, "a tap on the older list means the name on it");
      // The chosen doctor is the one who left: say so and show who can be booked.
      await send("BOOK city-clinic");
      await collection("doctors").updateOne({ _id: "duty-c" } as never, { $set: { onDuty: false } } as never);
      const gone = await send(teen);
      assert.match(gone, /Dr\. Aaduty Teen is not taking bookings right now/);
      assert.match(gone, /Which doctor/);
    } finally {
      await collection("doctors").deleteMany({ _id: { $in: added } } as never);
    }
  });

  test("a chat left open on the doctor list from before this release still books", async () => {
    const phone = nextPhone();
    const send = say(phone);
    await send("BOOK city-clinic");
    await send("english");
    const row = ids(await lastReply(phone)).find((id) => /^1\. /.test(id))!;
    // Chats saved by the previous version carry no list of the doctors shown.
    const changed = await collection("conversations").updateMany({ "context.doctorOptions": { $exists: true } } as never, { $unset: { "context.doctorOptions": "" } } as never);
    assert.ok(changed.modifiedCount > 0, "the chat was on the doctor list");
    assert.ok((await send("1")).includes(`${row.replace(/^1\. /, "")} is available`));
  });

  test("a booking understands how patients write, shows the details before consent, and goes back", async () => {
    const phone = nextPhone();
    const send = say(phone);
    await send("BOOK city-clinic");
    await send("english");
    assert.match(await send("bukhar hai"), /could not understand[\s\S]*Which doctor/);
    assert.match(await send("Dr Mehta"), /Dr\. Mehta is available/);
    assert.match(await send("parso"), /full name/);
    assert.match(await send("fees kitni hai"), /Doctors & fees[\s\S]*full name/, "a question is answered, never saved as the name");
    assert.match(await send("Kahan Singh"), /gender/);
    assert.match(await send("mahila"), /age/);
    assert.match(await send("thirty"), /as a number/);
    assert.match(await send("6 saal"), /guardian/);
    assert.match(await send("Meena Singh"), /Patient: Kahan Singh, 6 years[\s\S]*Do you agree/);
    await send("back");
    assert.match(await send("back"), /age/);
    assert.match(await send("34 years"), /Kahan Singh, 34 years/);
    assert.match(await send("haan"), /Booking confirmed/);
    const visit = (await activeAppointmentsForPhone(phone))[0];
    assert.equal(visit?.visitDate, addDays(today, 2));
  });

  test("\"late ho jaunga\" and \"baat karni hai\" are acted on, and a hello to the desk stays with the desk", async () => {
    const phone = nextPhone();
    const send = say(phone);
    await book(addDays(today, 12), "Late Patient", phone);
    assert.match(await send("kal nahi aa paunga"), /Cancel this visit/);
    assert.ok(ids(await lastReply(phone))?.some((id) => id?.startsWith("do:change:")), "another day is offered before cancelling");
    assert.match(await send("late ho jaunga"), /running late/);
    assert.match(await send("doctor se baat karni hai"), /A person at the desk/);
    assert.match(await send("hello"), /the clinic has your message/);
    assert.match(await send("menu"), /How can we help/);
    assert.match(await say(nextPhone())("late"), /Send BOOK/);
  });

  test("a new number chooses its language once, with buttons; the menu has a language row", async () => {
    const phone = nextPhone();
    const send = say(phone);
    assert.match(await send("BOOK city-clinic"), /Choose your language/);
    assert.deepEqual(ids(await lastReply(phone)), ["kw:english", "kw:hindi"], "English and Hindi only");
    // A tapped button arrives as its id's keyword.
    const hindi = await send("hindi");
    assert.match(hindi, /डॉक्टर|दिन चुनें/, "the next step is in Hindi");
    assert.doesNotMatch(hindi, /HINDI लिखें/);
    assert.doesNotMatch(await send("menu"), /Choose your language/, "asked only once");
    // Anyone can change it later from the menu or by typing "language".
    assert.match(await send("language"), /Choose your language/);
    assert.match(await send("english"), /doctor|Choose a day/i);
    // A question while choosing a day is answered, and the day list stays open.
    await send("book");
    await send("1");
    assert.match(await send("where is the clinic"), /Location/);
    assert.match(await send("1"), /full name/, "the day choice still works after the question");
    // After "Talk to the clinic", the next message is acknowledged once, then the bot stays quiet.
    await send("menu");
    assert.match(await send("Talk to the clinic"), /A person at the desk will reply/);
    assert.match(await send("Is the doctor in today?"), /the clinic has your message/);
    assert.equal(await send("Please call me"), "", "no menu in reply to a question meant for a person");
    // A patient the desk already knows is never stopped by the question.
    const known = nextPhone();
    await book(addDays(today, 10), "Known Patient", known);
    assert.match(await say(known)("hi"), /How can we help you today/);
  });
});

describe("WhatsApp routing: the reply goes to the right clinic", () => {
  const provider: WhatsAppProvider = { async send() { return { id: `mock_${crypto.randomUUID()}` }; } };
  const notifications = createNotificationService(provider, "http://localhost:3000", { enqueue: async () => undefined });
  const booking = createBookingService(notifications);
  const bot = createBotService(booking, notifications);
  const today = kolkataToday();
  let cityId = "";
  let mehtaId = "";
  const newClinicId = crypto.randomUUID();
  const phone = "+919512345678";
  const say = (text: string) => bot.handle(phone.slice(1), text, `wamid.${crypto.randomUUID()}`);
  const lastInboundClinic = async () =>
    (await collection<{ clinicId: string; createdAt: string }>("messages").find({ to: phone, direction: "in" } as never).sort({ createdAt: -1 }).limit(1).next())?.clinicId;

  before(async () => {
    await openDatabase({ ephemeral: true });
    await seedIfEmpty();
    cityId = (await findClinicBySlug("city-clinic"))!.id;
    mehtaId = (await listDoctors(cityId)).find((doctor) => doctor.name.includes("Mehta"))!.id;
    await replaceSchedules(mehtaId, [0, 1, 2, 3, 4, 5, 6].map((weekday) => ({ weekday, startTime: "00:00", endTime: "23:59", maxTokens: 100 })));
    await insertClinic({ id: newClinicId, slug: "new-care", name: "New Care Clinic", address: null, phone: "+919800099999", plan: "pro" } as Parameters<typeof insertClinic>[0]);
  });
  after(async () => closeDatabase());

  test("after a visit at a new clinic, the patient's replies reach the new clinic, not the old one", async () => {
    await booking.book({ clinicId: cityId, doctorId: mehtaId, visitDate: addDays(today, 2), name: "Two Clinics", phone, age: 30, source: "whatsapp", consent: true });
    await say("hi");
    assert.equal(await lastInboundClinic(), cityId);
    // A chat left half-way at the old clinic, days ago.
    await collection<{ phoneE164: string; clinicId: string }>("conversations").updateOne(
      { phoneE164: phone, clinicId: cityId } as never,
      { $set: { state: "CHOOSE_DAY", updatedAt: "2026-01-01T00:00:00.000Z" } },
    );
    // The new clinic writes to the patient (their visit there).
    await enqueueOutbound({ clinicId: newClinicId, appointmentId: null, template: null, body: "Welcome to New Care", to: phone });
    const reply = await say("hi");
    assert.equal(await lastInboundClinic(), newClinicId);
    assert.doesNotMatch(reply, /City Clinic/);
  });

  test("a wrong clinic code is answered as such, never sent to another clinic", async () => {
    const reply = await say("BOOK no-such-clinic");
    assert.match(reply, /could not find a clinic with the code \*no-such-clinic\*/);
    assert.match(await say("BOOK city-clinic"), /Choose your language|City Clinic|Which doctor|Choose a day/);
    assert.equal(await lastInboundClinic(), cityId, "an explicit code always wins");
  });
});
