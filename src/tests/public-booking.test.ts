import assert from "node:assert/strict";
import { after, before, describe, test } from "node:test";
import { closeDatabase, collection, openDatabase, seedIfEmpty } from "../db/database.ts";
import { addDays, kolkataToday } from "../lib/dates.ts";
import { findClinicBySlug, updateClinic } from "../repositories/clinic.repository.ts";
import { listDoctors, replaceSchedules, setDoctorDuty } from "../repositories/doctor.repository.ts";
import { createBookingService } from "../services/clinic/booking.service.ts";
import { createPublicBookingService } from "../services/public/public-booking.service.ts";
import { createNotificationService } from "../services/whatsapp/notification.service.ts";
import type { WhatsAppProvider } from "../whatsapp/provider.ts";
import { signRebookToken } from "../lib/rebook-link.ts";

describe("booking page behind the clinic QR", () => {
  const provider: WhatsAppProvider = { async send() { return { id: `mock_${crypto.randomUUID()}` }; } };
  const notifications = createNotificationService(provider, "https://clinicturn.com", { enqueue: async () => undefined });
  const booking = createBookingService(notifications);
  const page = createPublicBookingService(booking, notifications);
  const today = kolkataToday();
  let clinicId = "";
  let mehtaId = "";
  let counter = 0;
  const phone = () => `98${String(70000000 + ++counter)}`;

  before(async () => {
    await openDatabase({ ephemeral: true });
    await seedIfEmpty();
    clinicId = (await findClinicBySlug("city-clinic"))!.id;
    mehtaId = (await listDoctors(clinicId)).find((doctor) => doctor.name.includes("Mehta"))!.id;
    await replaceSchedules(mehtaId, [0, 1, 2, 3, 4, 5, 6].map((weekday) => ({ weekday, startTime: "00:00", endTime: "23:59", maxTokens: 50 })));
  });
  after(async () => closeDatabase());

  test("the page shows the clinic, its doctors, and their open days", async () => {
    const info = await page.info("city-clinic");
    assert.equal(info.open, true);
    assert.equal(info.clinic.name, "City Clinic");
    const mehta = info.doctors.find((doctor) => doctor.id === mehtaId);
    assert.ok(mehta && mehta.days.length > 0);
    assert.match(info.pageUrl, /\/book\/city-clinic$/);
    await assert.rejects(page.info("no-such-clinic"), { statusCode: 404 });
  });

  test("a patient picks a time slot on the page; a taken time is shown taken and cannot be booked twice", async () => {
    const day = addDays(today, 3);
    const { slots } = await page.slots("city-clinic", mehtaId, day);
    assert.ok(slots.length > 10, "the doctor's day is cut into slots");
    assert.match(slots[0]!.slot, /^\d{1,2}:\d{2} (AM|PM) - \d{1,2}:\d{2} (AM|PM)$/);
    const pick = slots.find((row) => row.free)!;
    const first = await page.book("city-clinic", { doctorId: mehtaId, visitDate: day, firstName: "Slot", lastName: "One", phone: phone(), age: 40, timeSlot: pick.slot, consent: true });
    assert.equal(first.timeSlot, pick.slot);
    const after = (await page.slots("city-clinic", mehtaId, day)).slots.find((row) => row.slot === pick.slot);
    assert.equal(after?.free, false, "the booked time now shows as taken");
    await assert.rejects(
      page.book("city-clinic", { doctorId: mehtaId, visitDate: day, firstName: "Slot", lastName: "Two", phone: phone(), age: 41, timeSlot: pick.slot, consent: true }),
      (error: Error & { statusCode?: number }) => error.statusCode === 409 && /just taken/.test(error.message) && !/Slot One/.test(error.message),
    );
    // A made-up time is refused too.
    await assert.rejects(
      page.book("city-clinic", { doctorId: mehtaId, visitDate: day, firstName: "Slot", lastName: "Three", phone: phone(), age: 41, timeSlot: "3:07 AM - 3:11 AM", consent: true }),
      { statusCode: 409 },
    );
    // Booking without a time still joins the day's queue.
    const queued = await page.book("city-clinic", { doctorId: mehtaId, visitDate: day, firstName: "No", lastName: "Slot", phone: phone(), age: 30, consent: true });
    assert.equal(queued.timeSlot, null);
  });

  test("a new patient books and the WhatsApp confirmation is queued to their number", async () => {
    const number = phone();
    const result = await page.book("city-clinic", {
      doctorId: mehtaId,
      visitDate: addDays(today, 1),
      firstName: "Qr",
      lastName: "Patient",
      phone: number,
      age: 31,
      gender: "female",
      consent: true,
    });
    assert.ok(result.tokenNo >= 1);
    assert.equal(result.patientName, "Qr Patient");
    assert.match(result.queueUrl, new RegExp(`/q/city-clinic/${mehtaId}\\?token=${result.tokenNo}$`));
    const confirmation = await collection("messages").findOne({ to: `+91${number}`, template: { $in: ["visit_booked", "visit_booked_pro"] } } as never);
    assert.ok(confirmation, "the booking confirmation goes out on WhatsApp");
    const consent = await collection("consent_log").findOne({ clinicId, event: "given", channel: "web", actor: "patient" } as never);
    assert.ok(consent, "the patient's own consent is recorded");
  });

  test("next month's days are offered, not only the next two weeks", async () => {
    const info = await page.info("city-clinic");
    const mehta = info.doctors.find((row) => row.id === mehtaId)!;
    assert.ok(mehta.days.some((row) => row.date >= addDays(today, 30)), "a day a month out is on the page");
    assert.ok(mehta.days.every((row) => row.date <= addDays(today, 61)));
    const later = mehta.days.find((row) => row.date >= addDays(today, 35))!;
    const made = await page.book("city-clinic", { doctorId: mehtaId, visitDate: later.date, firstName: "Next", lastName: "Month", phone: phone(), age: 33, consent: true });
    assert.ok(made.tokenNo >= 1, "and booked");
  });

  test("the booking rules hold: no closed day, no second visit, a guardian for a child, consent", async () => {
    const number = phone();
    const base = { doctorId: mehtaId, visitDate: addDays(today, 2), firstName: "Rule", lastName: "Patient", phone: number, age: 40, consent: true as const };
    await page.book("city-clinic", base);
    await assert.rejects(page.book("city-clinic", base), { statusCode: 409 });
    // This month and next are open; past that, not yet.
    await assert.rejects(page.book("city-clinic", { ...base, visitDate: addDays(today, 62) }), { statusCode: 409 });
    await assert.rejects(page.book("city-clinic", { ...base, firstName: "Little", age: 6, visitDate: addDays(today, 3) }), { statusCode: 400, message: /guardian/i });
    await assert.rejects(page.book("city-clinic", { ...base, consent: false as unknown as true, visitDate: addDays(today, 4) }), { statusCode: 400 });
  });

  test("optional advance: UPI only works, Razorpay optional, neither means no hold", async () => {
    const day = addDays(today, 6);
    await updateClinic(clinicId, {
      plan: "pro",
      deskUpiVpa: null,
      webBookingHoldEnabled: true,
      webBookingHoldAmountInr: 200,
      razorpayKeyId: null,
      razorpayKeySecret: null,
    });
    const none = await page.book("city-clinic", {
      doctorId: mehtaId,
      visitDate: day,
      firstName: "No",
      lastName: "Hold",
      phone: phone(),
      age: 30,
      consent: true,
    });
    assert.equal(none.hold, null);

    await updateClinic(clinicId, { deskUpiVpa: "clinic@oksbi" });
    const upi = await page.book("city-clinic", {
      doctorId: mehtaId,
      visitDate: addDays(today, 7),
      firstName: "Upi",
      lastName: "Hold",
      phone: phone(),
      age: 30,
      consent: true,
    });
    assert.ok(upi.hold);
    assert.equal(upi.hold!.amount, 200);
    assert.ok(upi.hold!.upiPayUrl?.startsWith("upi://"));
    assert.equal(upi.hold!.razorpayPayUrl, null);

    await updateClinic(clinicId, {
      deskUpiVpa: null,
      webBookingHoldEnabled: false,
      webBookingHoldAmountInr: null,
    });
  });

  test("a paused clinic shows why and takes no bookings", async () => {
    await updateClinic(clinicId, { status: "suspended", statusReason: "Billing overdue" });
    try {
      const info = await page.info("city-clinic");
      assert.equal(info.open, false);
      assert.equal(info.doctors.length, 0);
      assert.doesNotMatch(info.closedReason ?? "", /Billing/, "the clinic's internal reason stays private");
      await assert.rejects(page.book("city-clinic", { doctorId: mehtaId, visitDate: addDays(today, 1), firstName: "Late", phone: phone(), age: 30, consent: true }), { statusCode: 403 });
    } finally {
      await updateClinic(clinicId, { status: "active", statusReason: null });
    }
  });

  test("off duty: the doctor leaves the booking page and patients cannot book, the desk still can", async () => {
    await setDoctorDuty(clinicId, mehtaId, false);
    try {
      const info = await page.info("city-clinic");
      assert.equal(info.doctors.some((doctor) => doctor.id === mehtaId), false);
      await assert.rejects(
        page.book("city-clinic", { doctorId: mehtaId, visitDate: addDays(today, 5), firstName: "Off", phone: phone(), age: 30, consent: true }),
        { statusCode: 409 },
      );
      const walkIn = await booking.book({ clinicId, doctorId: mehtaId, visitDate: addDays(today, 5), name: "Desk Walkin", phone: phone(), age: 30, source: "walkin", consent: true });
      assert.ok(walkIn);
    } finally {
      await setDoctorDuty(clinicId, mehtaId, true);
    }
    assert.ok((await page.info("city-clinic")).doctors.some((doctor) => doctor.id === mehtaId), "back on duty, back on the page");
  });

  test("a link from WhatsApp knows the family on that number, books without the details again, and shows nothing when forged", async () => {
    const previous = process.env.SESSION_SECRET;
    process.env.SESSION_SECRET = "test-secret-test-secret-test-secret";
    try {
      const open = (await page.info("city-clinic")).doctors.find((row) => row.id === mehtaId)!.days.map((row) => row.date);
      assert.ok(open.length >= 4, "four open days to book on");
      const [d0, d1, d2, d3] = open.slice(-4) as [string, string, string, string];
      const phone = "+919812345601";
      const first = await page.book("city-clinic", { doctorId: mehtaId, visitDate: d0, firstName: "Tanya", lastName: "Shah", phone: "9812345601", age: 34, gender: "female", consent: true });
      await page.book("city-clinic", { doctorId: mehtaId, visitDate: d1, firstName: "Arjun", lastName: "Shah", phone: "9812345601", age: 9, gender: "male", guardianName: "Tanya Shah", consent: true });
      const tanya = (await collection<{ _id: string; name: string }>("patients").findOne({ clinicId, phoneE164: phone, name: "Tanya Shah" } as never))!;
      const token = signRebookToken({ clinicId, phone, patientId: tanya._id })!;

      const known = await page.knownPatients("city-clinic", token);
      assert.equal(known.preferredId, tanya._id, "the patient whose visit moved is chosen");
      assert.deepEqual(known.patients.map((row) => row.firstName).sort(), ["Arjun", "Tanya"]);
      assert.ok(known.phoneMasked && !known.phoneMasked.includes("12345601"), "the number stays masked");

      // A known patient: no phone, and the saved name, age and gender are used whatever the form says.
      const again = await page.book("city-clinic", { doctorId: mehtaId, visitDate: d2, firstName: "x", lastName: null, age: 0, rebookToken: token, patientId: tanya._id, consent: true });
      assert.equal(again.patientName, "Tanya Shah");
      const visits = await collection<{ patientId: string }>("appointments").find({ clinicId, visitDate: d2, patientId: tanya._id } as never).toArray();
      assert.equal(visits.length, 1, "the same patient record, not a new one");
      assert.equal((await collection("patients").countDocuments({ clinicId, phoneE164: phone, name: "Tanya Shah" } as never)), 1);
      assert.equal(first.patientName, "Tanya Shah");

      // Someone else in the family: new details, the number from the link.
      const sister = await page.book("city-clinic", { doctorId: mehtaId, visitDate: d2, firstName: "Riya", lastName: "Shah", age: 28, gender: "female", rebookToken: token, consent: true });
      assert.equal(sister.patientName, "Riya Shah");
      assert.equal((await collection("patients").countDocuments({ clinicId, phoneE164: phone } as never)), 3, "Tanya, Arjun and now Riya on one number");

      // A patient of another number, a changed link, or another clinic's link get nothing.
      await assert.rejects(page.book("city-clinic", { doctorId: mehtaId, visitDate: d3, firstName: "x", age: 0, rebookToken: token, patientId: "someone-else", consent: true }), /choose who/i);
      assert.deepEqual((await page.knownPatients("city-clinic", `${token.slice(0, -3)}abc`)).patients, []);
      await assert.rejects(page.book("city-clinic", { doctorId: mehtaId, visitDate: d3, firstName: "x", age: 0, rebookToken: `${token.slice(0, -3)}abc`, patientId: tanya._id, consent: true }), /link has expired/);
      const otherClinic = signRebookToken({ clinicId: "another-clinic", phone, patientId: tanya._id })!;
      assert.deepEqual((await page.knownPatients("city-clinic", otherClinic)).patients, []);
    } finally {
      if (previous === undefined) delete process.env.SESSION_SECRET;
      else process.env.SESSION_SECRET = previous;
    }
  });
});

describe("owner resets a doctor's forgotten password", () => {
  before(async () => {
    await openDatabase({ ephemeral: true });
    await seedIfEmpty();
  });
  after(async () => closeDatabase());

  test("a new password works, the old one and old sessions stop, and only the owner can do it", async () => {
    const { createAuthService } = await import("../services/clinic/auth.service.ts");
    const { createStaffService } = await import("../services/clinic/staff.service.ts");
    const auth = createAuthService("test-secret-test-secret-test-secret");
    const staffService = createStaffService();
    const owner = await auth.requireStaff(`Bearer ${(await auth.login("owner@cityclinic.test", "owner12345")).token}`);
    const doctorSession = await auth.login("doctor@cityclinic.test", "doctor12345");
    const doctor = await auth.requireStaff(`Bearer ${doctorSession.token}`);

    await assert.rejects(staffService.resetLogin(doctor, doctor.id), { statusCode: 403 });
    const reset = await staffService.resetLogin(owner, doctor.id);
    assert.equal(reset.email, "doctor@cityclinic.test");
    await assert.rejects(auth.login("doctor@cityclinic.test", "doctor12345"));
    await assert.rejects(auth.requireStaff(`Bearer ${doctorSession.token}`), "the old session is signed out");
    assert.ok((await auth.login("doctor@cityclinic.test", reset.temporaryPassword)).token);
    await assert.rejects(staffService.resetLogin(owner, owner.id), { statusCode: 404 }, "not the owner's own login");
  });

  test("doctors may email-reset; reception cannot and must ask the owner", async () => {
    const { createAuthService } = await import("../services/clinic/auth.service.ts");
    const { createStaffService } = await import("../services/clinic/staff.service.ts");
    const auth = createAuthService("test-secret-test-secret-test-secret");
    const staffService = createStaffService();
    const owner = await auth.requireStaff(`Bearer ${(await auth.login("owner@cityclinic.test", "owner12345")).token}`);

    assert.deepEqual(await auth.requestPasswordReset("doctor@cityclinic.test"), { ok: true });
    assert.deepEqual(await auth.requestPasswordReset("owner@cityclinic.test"), { ok: true });

    const reception = await staffService.createReceptionist(owner, {
      name: "Desk Reception",
      email: `reception-reset-${Date.now()}@cityclinic.test`,
      password: "Reception9!",
      profile: { mobile: "9876543210", joinedOn: "2026-01-01" },
    });
    await assert.rejects(auth.requestPasswordReset(reception.email), { statusCode: 403 });
    await assert.rejects(
      auth.changePassword(
        await auth.requireStaff(`Bearer ${(await auth.login(reception.email, "Reception9!")).token}`),
        "Reception9!",
        "Reception10!",
      ),
      { statusCode: 403 },
    );
    const reset = await staffService.resetLogin(owner, reception.id);
    assert.ok((await auth.login(reception.email, reset.temporaryPassword)).token);
  });
});

describe("a doctor without reception runs their own front desk", () => {
  before(async () => {
    await openDatabase({ ephemeral: true });
    await seedIfEmpty();
  });
  after(async () => closeDatabase());

  test("walk-ins and bookings for their own queue only, and only their own visits listed", async () => {
    const { createAuthService } = await import("../services/clinic/auth.service.ts");
    const { createQueueService } = await import("../services/clinic/queue.service.ts");
    const provider = { async send() { return { id: `mock_${crypto.randomUUID()}` }; } };
    const notifications = createNotificationService(provider, "https://clinicturn.com", { enqueue: async () => undefined });
    const booking = createBookingService(notifications);
    const queue = createQueueService(booking, notifications);
    const auth = createAuthService("test-secret-test-secret-test-secret");
    const doctor = await auth.requireStaff(`Bearer ${(await auth.login("doctor@cityclinic.test", "doctor12345")).token}`);
    const clinicId = (await findClinicBySlug("city-clinic"))!.id;
    const own = doctor.doctorId!;
    const other = (await listDoctors(clinicId)).find((row) => row.id !== own)!.id;
    for (const id of [own, other]) {
      await replaceSchedules(id, [0, 1, 2, 3, 4, 5, 6].map((weekday) => ({ weekday, startTime: "00:00", endTime: "23:59", maxTokens: 50 })));
    }

    const walkIn = await queue.walkIn(doctor, { doctorId: own, firstName: "Self", lastName: "Desk", phone: "9876512345", age: 30, consent: true, paymentStatus: "pending" });
    assert.ok(walkIn.tokenNo >= 1);
    await assert.rejects(
      queue.walkIn(doctor, { doctorId: other, firstName: "Not", lastName: "Mine", phone: "9876512346", age: 30, consent: true }),
      { statusCode: 403 },
    );
    const owner = await auth.requireStaff(`Bearer ${(await auth.login("owner@cityclinic.test", "owner12345")).token}`);
    await queue.walkIn(owner, { doctorId: other, firstName: "Other", lastName: "Doctor", phone: "9876512347", age: 30, consent: true });
    const visible = await queue.listAppointments(doctor, { visitDate: kolkataToday() });
    assert.ok(visible.length >= 1);
    assert.ok(visible.every((row) => row.doctorId === own), "a doctor sees only their own visits");
  });

});
