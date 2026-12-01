import assert from "node:assert/strict";
import { createHmac } from "node:crypto";
import { after, before, describe, test } from "node:test";
import { closeDatabase, openDatabase, seedIfEmpty } from "../db/database.ts";
import { addDays, kolkataToday } from "../lib/dates.ts";
import { findClinicBySlug, updateClinic } from "../repositories/clinic.repository.ts";
import { findAppointmentById } from "../repositories/appointment.repository.ts";
import { insertPayment } from "../repositories/payment.repository.ts";
import { listDoctors, replaceSchedules } from "../repositories/doctor.repository.ts";
import { findLabVisit, setLabVisit } from "../repositories/lab.repository.ts";
import { createBookingService } from "../services/clinic/booking.service.ts";
import {
  confirmVisitPaymentFromCallback,
  handleClinicVisitWebhook,
} from "../services/clinic/clinic-razorpay.service.ts";
import { createNotificationService } from "../services/whatsapp/notification.service.ts";
import type { WhatsAppProvider } from "../whatsapp/provider.ts";

describe("clinic-owned Razorpay visit advance", () => {
  const provider: WhatsAppProvider = { async send() { return { id: `mock_${crypto.randomUUID()}` }; } };
  const notifications = createNotificationService(provider, "https://clinicturn.com", { enqueue: async () => undefined });
  const booking = createBookingService(notifications);
  const today = kolkataToday();
  let clinicId = "";
  let mehtaId = "";
  let appointmentId = "";

  before(async () => {
    await openDatabase({ ephemeral: true });
    await seedIfEmpty();
    const clinic = (await findClinicBySlug("city-clinic"))!;
    clinicId = clinic.id;
    mehtaId = (await listDoctors(clinicId)).find((doctor) => doctor.name.includes("Mehta"))!.id;
    await replaceSchedules(mehtaId, [0, 1, 2, 3, 4, 5, 6].map((weekday) => ({ weekday, startTime: "00:00", endTime: "23:59", maxTokens: 50 })));
    await updateClinic(clinicId, {
      plan: "pro",
      razorpayKeyId: "rzp_test_clinic",
      razorpayKeySecret: "clinic_secret_key_xxxxxxxx",
      razorpayWebhookSecret: "clinic_whsec",
    });
    const visit = await booking.bookAndNotify({
      clinicId,
      doctorId: mehtaId,
      visitDate: addDays(today, 2),
      name: "Pay Patient",
      firstName: "Pay",
      lastName: "Patient",
      phone: "9876500111",
      age: 40,
      source: "web",
      selfBooked: true,
      consent: true,
      consultationFee: 300,
      paymentStatus: "pending",
    });
    appointmentId = visit.id;
    await insertPayment({
      id: "plink_visit_1",
      clinicId,
      kind: "visit",
      appointmentId,
      amountPaise: 30_000,
      plan: "pro",
      months: 1,
    });
  });
  after(async () => closeDatabase());

  test("webhook with the clinic secret marks the visit Paid", async () => {
    const body = JSON.stringify({
      event: "payment_link.paid",
      payload: {
        payment_link: { entity: { id: "plink_visit_1", amount_paid: 30_000 } },
        payment: { entity: { id: "pay_visit_1", method: "upi" } },
      },
    });
    const raw = Buffer.from(body);
    const signature = createHmac("sha256", "clinic_whsec").update(raw).digest("hex");
    const result = await handleClinicVisitWebhook(raw, signature, JSON.parse(body));
    assert.deepEqual(result, { ok: true });
    const visit = await findAppointmentById(appointmentId);
    assert.equal(visit?.paymentStatus, "paid");
    assert.equal(visit?.paymentMode, "upi");
    assert.equal(visit?.consultationFee, 300);
  });

  test("callback signature confirm is idempotent after webhook", async () => {
    await insertPayment({
      id: "plink_visit_2",
      clinicId,
      kind: "visit",
      appointmentId,
      amountPaise: 30_000,
      plan: "pro",
      months: 1,
    });
    const paymentId = "pay_visit_2";
    const referenceId = "ref_visit_2";
    const linkId = "plink_visit_2";
    const status = "paid";
    const payload = `${linkId}|${referenceId}|${status}|${paymentId}`;
    const signature = createHmac("sha256", "clinic_secret_key_xxxxxxxx").update(payload).digest("hex");
    const result = await confirmVisitPaymentFromCallback({
      razorpay_payment_link_id: linkId,
      razorpay_payment_id: paymentId,
      razorpay_payment_link_reference_id: referenceId,
      razorpay_payment_link_status: status,
      razorpay_signature: signature,
    });
    assert.equal(result.ok, true);
    assert.equal((await findAppointmentById(appointmentId))?.paymentStatus, "paid");
  });

  test("bad callback signature is rejected", async () => {
    await insertPayment({
      id: "plink_visit_bad",
      clinicId,
      kind: "visit",
      appointmentId,
      amountPaise: 30_000,
      plan: "pro",
      months: 1,
    });
    await assert.rejects(
      () =>
        confirmVisitPaymentFromCallback({
          razorpay_payment_link_id: "plink_visit_bad",
          razorpay_payment_id: "pay_bad",
          razorpay_payment_link_reference_id: "ref_bad",
          razorpay_payment_link_status: "paid",
          razorpay_signature: "0".repeat(64),
        }),
      (error: Error & { statusCode?: number }) => error.statusCode === 401,
    );
  });

  test("webhook without clinic secret acks and does not break (callback still works)", async () => {
    await updateClinic(clinicId, { razorpayWebhookSecret: null });
    const visit = await booking.bookAndNotify({
      clinicId,
      doctorId: mehtaId,
      visitDate: addDays(today, 3),
      name: "No Whsec",
      firstName: "No",
      lastName: "Whsec",
      phone: "9876500222",
      age: 33,
      source: "web",
      selfBooked: true,
      consent: true,
      consultationFee: 150,
      paymentStatus: "pending",
    });
    await insertPayment({
      id: "plink_no_whsec",
      clinicId,
      kind: "visit",
      appointmentId: visit.id,
      amountPaise: 15_000,
      plan: "pro",
      months: 1,
    });
    const body = JSON.stringify({
      event: "payment_link.paid",
      payload: {
        payment_link: { entity: { id: "plink_no_whsec", amount_paid: 15_000 } },
        payment: { entity: { id: "pay_no_whsec", method: "upi" } },
      },
    });
    const raw = Buffer.from(body);
    const result = await handleClinicVisitWebhook(raw, "anything", JSON.parse(body));
    assert.deepEqual(result, { ok: true });
    assert.equal((await findAppointmentById(visit.id))?.paymentStatus, "pending");

    const payload = `plink_no_whsec|ref_no|paid|pay_no_whsec`;
    const signature = createHmac("sha256", "clinic_secret_key_xxxxxxxx").update(payload).digest("hex");
    await confirmVisitPaymentFromCallback({
      razorpay_payment_link_id: "plink_no_whsec",
      razorpay_payment_id: "pay_no_whsec",
      razorpay_payment_link_reference_id: "ref_no",
      razorpay_payment_link_status: "paid",
      razorpay_signature: signature,
    });
    assert.equal((await findAppointmentById(visit.id))?.paymentStatus, "paid");
    await updateClinic(clinicId, { razorpayWebhookSecret: "clinic_whsec" });
  });

  test("lab advance smaller than bill stays Due and notes the advance", async () => {
    const visit = await booking.bookAndNotify({
      clinicId,
      doctorId: mehtaId,
      visitDate: addDays(today, 4),
      name: "Lab Partial",
      firstName: "Lab",
      lastName: "Partial",
      phone: "9876500333",
      age: 28,
      source: "web",
      selfBooked: true,
      consent: true,
      consultationFee: 800,
      paymentStatus: "pending",
    });
    await setLabVisit(visit.id, {
      tests: [{ id: "t1", name: "Full body", price: 800 }],
      total: 800,
      subtotal: 800,
      collection: "lab",
      address: null,
      fastingHours: 0,
      sampleStatus: "booked",
      collectedAt: null,
      reportReadyAt: null,
      reportId: null,
    });
    await insertPayment({
      id: "plink_lab_partial",
      clinicId,
      kind: "visit",
      appointmentId: visit.id,
      amountPaise: 20_000,
      plan: "pro",
      months: 1,
    });
    const payload = `plink_lab_partial|ref_lab|paid|pay_lab_partial`;
    const signature = createHmac("sha256", "clinic_secret_key_xxxxxxxx").update(payload).digest("hex");
    const result = await confirmVisitPaymentFromCallback({
      razorpay_payment_link_id: "plink_lab_partial",
      razorpay_payment_id: "pay_lab_partial",
      razorpay_payment_link_reference_id: "ref_lab",
      razorpay_payment_link_status: "paid",
      razorpay_signature: signature,
    });
    assert.equal(result.fullPaid, false);
    const appt = await findAppointmentById(visit.id);
    assert.equal(appt?.paymentStatus, "pending");
    assert.equal(appt?.advancePaidInr, 200);
    assert.equal(appt?.paymentSource, "razorpay");
    const lab = await findLabVisit(clinicId, visit.id);
    assert.match(lab?.paidTo?.name ?? "", /Advance ₹200/);
  });
});
