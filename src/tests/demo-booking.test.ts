import assert from "node:assert/strict";
import { after, before, describe, test } from "node:test";
import { closeDatabase, collection, openDatabase } from "../db/database.ts";
import type { StaffRecord } from "../domain.ts";
import { demoDates, demoSlotLabel, isDemoSlot } from "../lib/demo-slots.ts";
import { listInboxItems } from "../repositories/inbox.repository.ts";
import { createDemoService } from "../services/demo/demo.service.ts";

/** India time on a given day. */
const ist = (value: string) => new Date(`${value}+05:30`);
const WEDNESDAY = ist("2026-12-23T10:00:00");

describe("demo slots", () => {
  test("only Saturdays and Sundays, five hours from noon, with two hours' notice", () => {
    assert.deepEqual(demoDates(WEDNESDAY), ["2026-12-26", "2026-12-27", "2027-01-02", "2027-01-03", "2027-01-09", "2027-01-10", "2027-01-16", "2027-01-17"]);
    for (const time of ["12:00", "13:00", "14:00", "15:00", "16:00"]) assert.ok(isDemoSlot("2026-12-26", time, WEDNESDAY), time);
    for (const [date, time] of [
      ["2026-12-26", "17:00"],
      ["2026-12-26", "00:00"],
      ["2026-12-26", "12:30"],
      ["2026-12-25", "12:00"],
      ["2026-12-20", "12:00"],
      ["2027-06-05", "12:00"],
      ["not-a-date", "12:00"],
    ] as const) {
      assert.equal(isDemoSlot(date, time, WEDNESDAY), false, `${date} ${time}`);
    }
    // Saturday 12:30 pm: 2 pm is too close, 3 pm is fine.
    const saturday = ist("2026-12-26T12:30:00");
    assert.equal(isDemoSlot("2026-12-26", "14:00", saturday), false);
    assert.equal(isDemoSlot("2026-12-26", "15:00", saturday), true);
    // Early Saturday in India is still Friday in UTC.
    assert.equal(demoDates(ist("2026-12-26T00:30:00"))[0], "2026-12-26");
    // Saturday afternoon, nothing left: Sunday comes first.
    assert.equal(demoDates(ist("2026-12-26T14:30:00"))[0], "2026-12-27");
    assert.match(demoSlotLabel("2026-12-26", "12:00"), /^Saturday.*26 December, 12:00 pm to 1:00 pm$/);
    assert.match(demoSlotLabel("2026-12-27", "16:00"), /^Sunday.*27 December, 4:00 pm to 5:00 pm$/);
  });
});

describe("demo booking", () => {
  const service = createDemoService({ production: false });
  /** Asks for the code and books with it, the way the page does. */
  const demo = {
    ...service,
    async book(input: Parameters<typeof service.sendCode>[0], now: Date) {
      const { devCode } = await service.sendCode(input, now);
      return service.book({ ...input, code: devCode }, now);
    },
  };
  const admin = { id: "admin", role: "superadmin", clinicId: null } as unknown as StaffRecord;
  const person = (n: number) => ({ name: `Dr. Asha Mehta`, clinicName: "Greenfield Clinic", phone: `98250111${String(n).padStart(2, "0")}`, email: `asha${n}@greenfield.in` });
  const mails = async (to: string, count: number) => {
    for (let i = 0; i < 100; i += 1) {
      const rows = await collection<{ _id: string; to: string; subject: string; contentText: string }>("mail_outbox").find({ to }).toArray();
      if (rows.length >= count) return rows;
      await new Promise((done) => setTimeout(done, 20));
    }
    throw new Error(`no mail for ${to}`);
  };

  before(async () => {
    for (const key of ["SMTP_HOST", "SMTP_USER", "SMTP_PASSWORD"]) delete process.env[key];
    delete process.env.DEMO_BOOKING_EMAIL;
    await openDatabase({ ephemeral: true });
  });
  after(closeDatabase);

  test("a booking takes the slot, mails ClinicTurn and the clinic, and shows in admin", async () => {
    const booked = await demo.book({ ...person(1), date: "2026-12-26", time: "13:00", city: "Surat", plan: "pro", note: "Two <b>doctors</b>" }, WEDNESDAY);
    assert.match(booked.label, /1:00 pm to 2:00 pm/);
    const saturday = (await demo.slots(WEDNESDAY)).days[0]!;
    assert.deepEqual(saturday.slots.map((slot) => slot.free), [true, false, true, true, true]);

    // The code mail comes first, then the confirmation.
    for (const inbox of ["info@clinicturn.com", "info@buildbysandeep.dev"]) {
      const [ops] = await mails(inbox, 1);
      for (const part of ["Greenfield Clinic", "Dr. Asha Mehta", "+919825011101", "asha1@greenfield.in", "Surat", "1:00 pm"]) assert.ok(ops!.contentText.includes(part), part);
    }
    assert.ok((await mails("asha1@greenfield.in", 2)).some((mail) => mail.contentText.includes("1:00 pm to 2:00 pm")));
    assert.ok((await listInboxItems({ audience: "admin" })).some((item) => item.href === "/demos" && item.title.includes("Greenfield Clinic")));
    assert.equal((await demo.list(admin)).demos[0]!.status, "booked");
    await assert.rejects(demo.list({ ...admin, role: "owner" } as StaffRecord));
  });

  test("ten people pressing Book at once: one gets the slot", async () => {
    const codes: string[] = [];
    for (let i = 0; i < 10; i += 1) codes.push((await service.sendCode({ ...person(20 + i), date: "2026-12-26", time: "14:00" }, WEDNESDAY)).devCode!);
    const results = await Promise.allSettled(codes.map((code, i) => service.book({ ...person(20 + i), date: "2026-12-26", time: "14:00", code }, WEDNESDAY)));
    assert.equal(results.filter((row) => row.status === "fulfilled").length, 1);
    for (const row of results) if (row.status === "rejected") assert.match(String(row.reason.message), /just took that time/);
    // The one who lost keeps the code and picks another time with it, once.
    const lost = results.findIndex((row) => row.status === "rejected");
    const other = { ...person(20 + lost), date: "2026-12-26", time: "15:00", code: codes[lost] };
    assert.equal((await service.book(other, WEDNESDAY)).time, "15:00");
    await assert.rejects(service.book({ ...other, time: "16:00" }, WEDNESDAY), /no longer works/);
  });

  test("no booking without the code from the email; guessing stops after five tries", async () => {
    const input = { ...person(60), date: "2027-01-02", time: "12:00" };
    const taken = async () => (await service.slots(WEDNESDAY)).days.find((day) => day.date === "2027-01-02")!.slots.filter((slot) => !slot.free).length;
    await assert.rejects(service.book(input, WEDNESDAY), { statusCode: 400, code: "code_required" });
    await assert.rejects(service.book({ ...input, code: "123456" }, WEDNESDAY), /no longer works/);
    const { devCode } = await service.sendCode(input, WEDNESDAY);
    assert.match(devCode!, /^\d{6}$/);
    assert.equal(await taken(), 0, "asking for a code holds nothing");
    await assert.rejects(service.sendCode(input, WEDNESDAY), { statusCode: 429 });
    // A code belongs to one email.
    await assert.rejects(service.book({ ...person(61), date: "2027-01-02", time: "12:00", code: devCode }, WEDNESDAY), /no longer works/);
    const wrong = devCode === "111111" ? "222222" : "111111";
    const guesses = await Promise.allSettled(Array.from({ length: 12 }, () => service.book({ ...input, code: wrong }, WEDNESDAY)));
    assert.equal(guesses.filter((row) => row.status === "rejected" && /not right|Too many/.test(String(row.reason.message))).length, 5);
    await assert.rejects(service.book({ ...input, code: devCode }, WEDNESDAY), /no longer works/);
    assert.equal(await taken(), 0);
  });

  test("on the live site the code is never shown, and an address the mail cannot reach is refused", async () => {
    const input = { ...person(70), date: "2027-01-03", time: "12:00" };
    const sent: string[] = [];
    const live = createDemoService({ production: true, sendCode: async ({ code }) => Boolean(sent.push(code)) });
    assert.deepEqual(await live.sendCode(input, WEDNESDAY), { sent: true });
    assert.equal((await live.book({ ...input, code: ` ${sent[0]} ` }, WEDNESDAY)).time, "12:00");
    const broken = createDemoService({ production: true, sendCode: async () => false });
    await assert.rejects(broken.sendCode({ ...person(71), date: "2027-01-03", time: "13:00" }, WEDNESDAY), { statusCode: 502 });
    // Nothing is left behind: they can correct the address and ask at once.
    assert.ok((await service.sendCode({ ...person(71), date: "2027-01-03", time: "13:00" }, WEDNESDAY)).devCode);
  });

  test("weekdays, other hours, made-up details and a second booking are refused", async () => {
    await assert.rejects(demo.book({ ...person(40), date: "2026-12-24", time: "13:00" }, WEDNESDAY), /can no longer be booked/);
    await assert.rejects(demo.book({ ...person(40), date: "2026-12-27", time: "18:00" }, WEDNESDAY), /can no longer be booked/);
    await assert.rejects(demo.book({ ...person(40), phone: "12345", date: "2026-12-27", time: "13:00" }, WEDNESDAY));
    await assert.rejects(demo.book({ ...person(40), clinicName: "Test Clinic", date: "2026-12-27", time: "13:00" }, WEDNESDAY), /real name/);
    // The same mobile, or the same email with another mobile.
    await assert.rejects(demo.book({ ...person(1), date: "2026-12-27", time: "13:00" }, WEDNESDAY), /already have a demo/);
    await assert.rejects(demo.book({ ...person(1), phone: "9825099999", date: "2026-12-27", time: "13:00" }, WEDNESDAY), /already have a demo/);
  });

  test("cancelling opens the slot again and tells the clinic; done keeps it closed", async () => {
    const mine = (await demo.list(admin)).demos.find((row) => row.email === "asha1@greenfield.in")!;
    await demo.close(admin, mine.id, "cancelled");
    assert.ok((await mails("asha1@greenfield.in", 3)).some((mail) => mail.subject.includes("cancelled")));
    await assert.rejects(demo.close(admin, mine.id, "done"), /already closed/);
    // Half a minute later a new code may be asked for.
    await collection<{ _id: string; sentAt: string }>("booking_otps").updateOne({ _id: "demo:asha1@greenfield.in" }, { $set: { sentAt: new Date(Date.now() - 60_000).toISOString() } });
    const again = await demo.book({ ...person(1), date: "2026-12-26", time: "13:00" }, WEDNESDAY);
    assert.equal(again.time, "13:00");
    const row = (await demo.list(admin)).demos.find((item) => item.status === "booked" && item.time === "13:00")!;
    await demo.close(admin, row.id, "done");
    assert.equal((await demo.slots(WEDNESDAY)).days[0]!.slots[1]!.free, false);
  });
});
