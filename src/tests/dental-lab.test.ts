import assert from "node:assert/strict";
import { after, before, describe, test } from "node:test";
import type { StaffRecord } from "../domain.ts";
import { closeDatabase, collection, openDatabase, seedIfEmpty } from "../db/database.ts";
import { dentalLabMayOpen, permissionsForRoute } from "../lib/permissions.ts";
import { isTrialExpired } from "../lib/subscription.ts";
import { findClinicById } from "../repositories/clinic.repository.ts";
import { registerClinicBodySchema } from "../schemas/clinic/auth.schema.ts";
import { findStaffByEmail } from "../repositories/staff.repository.ts";
import { createAdminClinicService } from "../services/admin/admin-clinic.service.ts";
import { createAdminDentalLabService } from "../services/admin/admin-dental-lab.service.ts";
import { createAuthService } from "../services/clinic/auth.service.ts";
import { createDentalLabService } from "../services/dental-lab/dental-lab.service.ts";
import { planPrice } from "../services/pricing/pricing.service.ts";
import { createNotificationService } from "../services/whatsapp/notification.service.ts";
import { templatesForKind } from "../whatsapp/template-catalog.ts";
import { getClinicToday } from "../lib/dates.ts";

const SECRET = "test-secret-test-secret-test-secret";
const auth = createAuthService(SECRET);
const admin = createAdminClinicService();
const adminLabs = createAdminDentalLabService();
const queued: Array<{ template: string; to: string }> = [];
const notifications = createNotificationService({ async send() { return { id: "mock" }; } }, "http://localhost:3000", { enqueue: async () => undefined });
const realQueue = notifications.queueTemplate.bind(notifications);
notifications.queueTemplate = async (input) => {
  queued.push({ template: input.template, to: input.to });
  return realQueue(input);
};
const service = createDentalLabService(notifications, SECRET, "http://localhost:4000");

async function signIn(email: string, password: string) {
  return auth.requireStaff(`Bearer ${(await auth.login(email, password)).token}`);
}

describe("dental lab", () => {
  let superadmin: StaffRecord;
  let labOwner: StaffRecord;
  let clinicOwner: StaffRecord;
  let doctor: StaffRecord;
  let labId = "";

  before(async () => {
    await openDatabase({ ephemeral: true });
    await seedIfEmpty();
    superadmin = (await findStaffByEmail("admin@clinicqueue.test"))!;
    clinicOwner = await signIn("owner@cityclinic.test", "owner12345");
    doctor = await signIn("doctor@cityclinic.test", "doctor12345");
  });
  after(async () => closeDatabase());

  test("admin creates a dental lab on a 10-day trial; the owner chooses a password", async () => {
    const created = await admin.createClinic(superadmin, {
      kind: "dental_lab",
      labAccess: "trial",
      clinicName: "Riya Dental Art",
      slug: "riya-dental-art",
      address: "Chandkheda, Ahmedabad",
      phone: "9712568907",
      ownerName: "Riya Shah",
      ownerEmail: "riya@dentalart.test",
      gstin: "24ABCDE1234F1Z5",
      upiId: "riyadental@okicici",
    });
    labId = created.clinicId;
    const lab = (await findClinicById(labId))!;
    assert.equal(lab.kind, "dental_lab");
    assert.equal(lab.plan, "pro");
    assert.equal(lab.subscriptionStatus, "trialing");
    assert.equal(lab.trialDays, 10);
    assert.equal(lab.gstin, "24ABCDE1234F1Z5");
    assert.equal(lab.deskUpiVpa, "riyadental@okicici");
    const days = Math.round((new Date(lab.trialEndsAt!).getTime() - Date.now()) / 86_400_000);
    assert.equal(days, 10);
    const token = decodeURIComponent((created.devInviteUrl ?? "").split("token=")[1] ?? "");
    await auth.verifyEmail(token, "Lab@2026pass");
    labOwner = await signIn("riya@dentalart.test", "Lab@2026pass");
    assert.equal(labOwner.accountKind, "dental_lab");
    // ClinicTurn admin made it, so it needs no approval: the desk opens at once.
    assert.equal(lab.requiresAdminApproval, false);
    await service.labOverview(labOwner);
  });

  test("one plan: ₹1,500 a month or ₹15,000 a year", async () => {
    assert.equal(await planPrice("pro", 1, "dental_lab"), 1500);
    assert.equal(await planPrice("pro", 12, "dental_lab"), 15000);
    assert.equal(await planPrice("pro", 1, "clinic"), 4499, "clinic prices do not move");
    const settings = await auth.settings(labOwner);
    assert.equal(settings.clinic?.monthlyPrice, 1500);
    assert.equal(settings.clinic?.kind, "dental_lab");
  });

  test("a dental lab login reaches only the lab desk and account pages", () => {
    assert.equal(dentalLabMayOpen("/dental-lab/cases"), true);
    assert.equal(dentalLabMayOpen("/dental-lab/revenue"), true);
    assert.equal(dentalLabMayOpen("/auth/me"), true);
    assert.equal(dentalLabMayOpen("/settings"), true);
    assert.equal(dentalLabMayOpen("/queue"), false);
    assert.equal(dentalLabMayOpen("/patients/:patientId"), false);
    assert.equal(permissionsForRoute("/dental-orders/cases"), null, "clinics have no lab order pages");
  });

  test("dental lab WhatsApp templates are only the lab's; clinics never need them approved", () => {
    const labRows = templatesForKind("dental_lab", "clinic").map((row) => row.name);
    assert.deepEqual(labRows.sort(), ["dental_lab_case_update", "dental_lab_invoice"]);
    assert.equal(templatesForKind("clinic", "clinic").some((row) => row.name.startsWith("dental_lab_")), false);
    assert.equal(templatesForKind("lab", "clinic").some((row) => row.name.startsWith("dental_lab_")), false);
  });

  test("a clinic and a diagnostic lab never open the dental lab desk", async () => {
    await assert.rejects(service.labOverview(clinicOwner), { statusCode: 403 });
    await assert.rejects(service.labCases(doctor, {}), { statusCode: 403 });
    await assert.rejects(service.revenue(clinicOwner), { statusCode: 403 });
    const settings = await auth.settings(clinicOwner);
    assert.equal(settings.clinic?.kind, "clinic");
    assert.equal("hasDentalLab" in (settings.clinic ?? {}), false, "nothing of a dental lab in a clinic account");
  });

  test("only ClinicTurn admin makes a dental lab: signup offers a clinic or a diagnostic lab", () => {
    assert.equal(registerClinicBodySchema.safeParse({ kind: "dental_lab", clinicName: "Smile Lab", ownerName: "Asha", ownerEmail: "a@b.test", password: "Strong@2026x" }).success, false);
    assert.equal(registerClinicBodySchema.shape.kind.unwrap().options.includes("dental_lab" as never), false);
  });

  let caseId = "";
  let clientId = "";

  test("lab price list, a clinic's own rate, and a case with teeth and shade", async () => {
    const zirconia = await service.saveRate(labOwner, null, { name: "Zirconia crown", material: "Zirconia", unit: "tooth", rate: 1800 });
    await service.saveRate(labOwner, null, { name: "PFM crown", material: "PFM", unit: "tooth", rate: 1200 });
    const client = await service.addClient(labOwner, { name: "City Dental", doctorName: "Dr Mehta", email: "city@dental.test", phone: "9909228051" });
    clientId = client.id;
    await service.updateClient(labOwner, client.id, { rateOverrides: { [zirconia.id]: 1700 } });

    await assert.rejects(service.labAddCase(labOwner, { clientId, patientName: "Asha", rateId: zirconia.id, teeth: [19] }), /FDI/);
    const row = await service.labAddCase(labOwner, { clientId, patientName: "Asha Patel", rateId: zirconia.id, teeth: [17, 16], shade: "A2", dueDate: "2026-12-20", urgent: true });
    caseId = row.id;
    assert.equal(row.status, "received", "the lab enters a case when the work reaches it");
    assert.deepEqual(row.teeth, [16, 17]);
    assert.equal(row.units, 2);
    assert.equal(row.caseNo, 1);
    assert.equal(row.doctorName, "Dr Mehta");
    assert.equal((await service.labOverview(labOwner)).openCases, 1);
  });

  test("lab moves the case; the clinic is told by email while the lab's own WhatsApp is not live", async () => {
    await assert.rejects(service.setCaseStatus(labOwner, caseId, { status: "delivered" }), { statusCode: 409 });
    await service.setCaseStatus(labOwner, caseId, { status: "in_progress" });
    const dispatched = await service.setCaseStatus(labOwner, caseId, { status: "dispatched", note: "Sent with courier" });
    assert.equal(dispatched.notified, "email");
    assert.equal(queued.length, 0, "never the shared ClinicTurn number");
    const delivered = await service.setCaseStatus(labOwner, caseId, { status: "delivered" });
    assert.equal(delivered.status, "delivered");
    assert.equal(delivered.timeline.length, 4);
    // With its own number live, the lab's WhatsApp carries the news.
    await collection("clinics").updateOne({ _id: labId } as never, { $set: { whatsappChannelType: "dedicated", whatsappPhoneNumberId: "11112222", whatsappOwnLineLiveAt: new Date().toISOString() } } as never);
    try {
      const reworked = await service.setCaseStatus(labOwner, caseId, { status: "rework" });
      assert.equal(reworked.notified, "whatsapp");
      assert.equal(queued.at(-1)?.template, "dental_lab_case_update");
      await service.setCaseStatus(labOwner, caseId, { status: "dispatched" });
      await service.setCaseStatus(labOwner, caseId, { status: "delivered" });
    } finally {
      await collection("clinics").updateOne({ _id: labId } as never, { $set: { whatsappChannelType: "shared", whatsappPhoneNumberId: null, whatsappOwnLineLiveAt: null } } as never);
    }
  });

  let invoiceId = "";

  test("lab bills the cases, sends the invoice with its PDF, and records payments", async () => {
    const pfm = (await service.rates(labOwner)).rates.find((row) => row.name === "PFM crown")!;
    const other = await service.labAddCase(labOwner, { clientId, patientName: "Ravi", rateId: pfm.id, teeth: [24], shade: "A3" });
    await service.setCaseStatus(labOwner, other.id, { status: "dispatched" });
    const draft = await service.createInvoice(labOwner, {
      clientId,
      caseIds: [caseId, other.id],
      extraItems: [{ service: "Acrylic retainer", details: "Upper arch", units: 1, rate: 800 }],
      gstRate: 0,
      dueDate: getClinicToday("Asia/Kolkata"),
    });
    invoiceId = draft.id;
    assert.match(draft.invoiceNo, /^LAB-\d{4}-001$/);
    assert.equal(draft.subtotal, 3400 + 1200 + 800, "2 × ₹1,700 (clinic's rate) + PFM + retainer");
    assert.equal(draft.status, "draft");
    await assert.rejects(service.createInvoice(labOwner, { clientId, caseIds: [caseId] }), { statusCode: 409 }, "a case is billed once");

    const sent = await service.sendInvoice(labOwner, invoiceId);
    assert.equal(sent.status, "sent");
    assert.equal(sent.notified, "email");
    const { pdf } = await service.labInvoicePdf(labOwner, invoiceId);
    assert.equal(pdf.subarray(0, 4).toString(), "%PDF");

    const part = await service.labRecordPayment(labOwner, invoiceId, { amount: 2000, mode: "upi", ref: "UPI123" });
    assert.equal(part.status, "partially_paid");
    assert.equal(part.balance, 3400);
    const done = await service.labRecordPayment(labOwner, invoiceId, { amount: 3400, mode: "cash" });
    assert.equal(done.status, "paid");
    assert.equal(done.balance, 0);
  });

  test("revenue: billed and collected by month, who owes, best work, and delivery speed", async () => {
    const report = await service.revenue(labOwner, 6);
    const month = getClinicToday("Asia/Kolkata").slice(0, 7);
    assert.equal(report.monthly.length, 6);
    assert.equal(report.monthly.at(-1)!.month, month);
    assert.equal(report.totals.billed, 5400);
    assert.equal(report.totals.collected, 5400);
    assert.equal(report.totals.outstanding, 0);
    assert.equal(report.totals.thisMonthCollected, 5400);
    assert.equal(report.clients[0]!.name, "City Dental");
    assert.equal(report.works[0]!.work, "Zirconia crown");
    assert.equal(report.works[0]!.units, 2);
    assert.ok(report.delivery.delivered >= 1);
    assert.ok(report.delivery.averageDays !== null);
  });

  test("GST needs the lab's GSTIN and splits CGST/SGST or IGST", async () => {
    const client = await service.addClient(labOwner, { name: "Smile Care (offline)", email: "smile@example.test" });
    const intra = await service.createInvoice(labOwner, { clientId: client.id, caseIds: [], extraItems: [{ service: "Denture", units: 1, rate: 1000 }], gstRate: 18, gstMode: "intra" });
    assert.deepEqual([intra.cgst, intra.sgst, intra.igst, intra.total], [90, 90, 0, 1180]);
    const inter = await service.createInvoice(labOwner, { clientId: client.id, caseIds: [], extraItems: [{ service: "Denture", units: 1, rate: 1000 }], gstRate: 18, gstMode: "inter" });
    assert.deepEqual([inter.cgst, inter.sgst, inter.igst, inter.total], [0, 0, 180, 1180]);
  });

  test("an invoice with no due date gets 15 days to pay; a due date before the invoice is refused", async () => {
    const client = (await service.clients(labOwner)).clients.find((row) => row.name === "Smile Care (offline)")!;
    const row = await service.createInvoice(labOwner, { clientId: client.id, caseIds: [], extraItems: [{ service: "Repair", units: 1, rate: 300 }], invoiceDate: "2026-12-01" });
    assert.equal(row.dueDate, "2026-12-16");
    await assert.rejects(
      service.createInvoice(labOwner, { clientId: client.id, caseIds: [], extraItems: [{ service: "Repair", units: 1, rate: 300 }], invoiceDate: "2026-12-10", dueDate: "2026-12-01" }),
      { statusCode: 400 },
    );
  });

  test("paid while billing, then any amount on any day until it is cleared", async () => {
    const client = await service.addClient(labOwner, { name: "Parts Clinic" });
    const body = { clientId: client.id, caseIds: [], extraItems: [{ service: "Denture", units: 1, rate: 10000 }], send: true };
    const bad = async (change: object) => assert.rejects(service.createInvoice(labOwner, { ...body, ...change }), { statusCode: 400 });
    await bad({ payment: { amount: 10001, mode: "cash" } });
    await bad({ payment: { amount: 0, mode: "cash" } });
    await bad({ send: false, payment: { mode: "cash" } });

    const row = await service.createInvoice(labOwner, { ...body, payment: { amount: 3000, mode: "cash" } });
    assert.deepEqual([row.status, row.paid, row.balance, row.payments.length], ["partially_paid", 3000, 7000, 1]);
    const second = await service.labRecordPayment(labOwner, row.id, { amount: 3000, mode: "upi" });
    assert.deepEqual([second.status, second.balance], ["partially_paid", 4000]);
    await assert.rejects(service.labRecordPayment(labOwner, row.id, { amount: 4001, mode: "upi" }), { statusCode: 400 });
    const last = await service.labRecordPayment(labOwner, row.id, { amount: 4000, mode: "bank" });
    assert.deepEqual([last.status, last.balance, last.payments.length], ["paid", 0, 3]);
    assert.equal((await service.labInvoicePdf(labOwner, row.id)).pdf.subarray(0, 5).toString(), "%PDF-");

    // Paid in full with the bill: no amount needed.
    const paid = await service.createInvoice(labOwner, { ...body, payment: { mode: "upi" } });
    assert.deepEqual([paid.status, paid.balance], ["paid", 0]);
  });

  test("payment reminders: by hand, and by themselves 1, 7, 15, 30 days after the due date", async () => {
    const client = (await service.clients(labOwner)).clients.find((row) => row.name === "Smile Care (offline)")!;
    const draft = await service.createInvoice(labOwner, { clientId: client.id, caseIds: [], extraItems: [{ service: "Night guard", units: 1, rate: 1500 }], invoiceDate: "2026-11-01", dueDate: "2026-11-10" });
    await assert.rejects(service.remindInvoice(labOwner, draft.id), { statusCode: 400 }, "a draft is not reminded");
    await service.sendInvoice(labOwner, draft.id);
    const byHand = await service.remindInvoice(labOwner, draft.id);
    assert.equal(byHand.notified, "email");
    assert.ok(byHand.lastRemindedAt);
    assert.equal(byHand.reminderCount ?? 0, 0, "a reminder by hand is not one of the steps");

    const noon = (date: string) => new Date(`${date}T06:30:00Z`); // 12:00 in India
    assert.equal((await service.sendOverdueReminders(noon("2026-11-18"))).sent, 0, "off until the lab turns it on");
    await service.saveInvoiceStyle(labOwner, { autoReminders: true });
    assert.equal((await service.sendOverdueReminders(new Date("2026-11-18T17:30:00Z"))).sent, 0, "never at night");
    await service.sendOverdueReminders(noon("2026-11-18"));
    let row = (await service.labInvoice(labOwner, draft.id)) as { reminderCount?: number };
    assert.equal(row.reminderCount, 1, "8 days late: the 1-day reminder");
    await service.sendOverdueReminders(noon("2026-11-18"));
    row = (await service.labInvoice(labOwner, draft.id)) as { reminderCount?: number };
    assert.equal(row.reminderCount, 1, "not twice in a day");
    await service.sendOverdueReminders(noon("2026-11-19"));
    await service.sendOverdueReminders(noon("2026-11-26"));
    await service.sendOverdueReminders(noon("2026-12-11"));
    await service.sendOverdueReminders(noon("2026-12-20"));
    row = (await service.labInvoice(labOwner, draft.id)) as { reminderCount?: number };
    assert.equal(row.reminderCount, 4, "1, 7, 15 and 30 days, then no more");
    await service.labRecordPayment(labOwner, draft.id, { amount: 1500, mode: "cash" });
    await assert.rejects(service.remindInvoice(labOwner, draft.id), { statusCode: 400 }, "a paid invoice is not reminded");
    await service.saveInvoiceStyle(labOwner, { autoReminders: false });
  });

  test("a clinic's statement: brought forward, invoices, payments and the balance, as a PDF", async () => {
    const client = (await service.clients(labOwner)).clients.find((row) => row.name === "Smile Care (offline)")!;
    const statement = await service.clientStatement(labOwner, client.id, { from: "2026-11-01", to: "2026-12-31" });
    assert.equal(statement.pdf.subarray(0, 4).toString(), "%PDF");
    assert.match(statement.fileName, /^statement-Smile-Care-offline-2026-11-01-to-2026-12-31\.pdf$/);
    await assert.rejects(service.clientStatement(labOwner, client.id, { from: "2026-12-31", to: "2026-11-01" }), { statusCode: 400 });
  });

  test("remakes: a linked new case with the reason; the lab's own mistakes are free on the invoice; counted in revenue", async () => {
    const client = (await service.clients(labOwner)).clients.find((row) => row.name === "Smile Care (offline)")!;
    const zirconia = (await service.rates(labOwner)).rates.find((row) => row.active && !row.needsPrice)!;
    const first = await service.labAddCase(labOwner, { clientId: client.id, patientName: "Meena", rateId: zirconia.id, teeth: [11, 21], shade: "A2", notes: "Match the shade photo" });
    await assert.rejects(service.remakeCase(labOwner, first.id, { reason: "Shade mismatch", fault: "lab" }), { statusCode: 409 }, "not before it went to the clinic");
    await service.setCaseStatus(labOwner, first.id, { status: "dispatched" });
    await service.setCaseStatus(labOwner, first.id, { status: "delivered" });
    await assert.rejects(service.remakeCase(labOwner, first.id, { reason: " ", fault: "lab" }), { statusCode: 400 }, "a reason is needed");

    const free = await service.remakeCase(labOwner, first.id, { reason: "Shade mismatch", fault: "lab" });
    assert.equal(free.status, "received");
    assert.deepEqual(free.teeth, [11, 21]);
    assert.equal(free.shade, "A2");
    assert.equal(free.urgent, true, "a remake is urgent by default");
    assert.deepEqual(free.remakeOf, { type: "remake", caseId: first.id, caseNo: first.caseNo, orderLabel: first.orderId, reason: "Shade mismatch", fault: "lab", chargeable: false });
    const original = await service.labCase(labOwner, first.id);
    assert.deepEqual(original.remadeAs, [free.caseNo]);
    assert.match(original.timeline.at(-1)!.note ?? "", /Remade as [A-Z0-9]+-\d{4}/);

    const paid = await service.remakeCase(labOwner, first.id, { reason: "New impression", fault: "clinic" });
    assert.equal(paid.remakeOf?.chargeable, true, "the clinic's fault is charged by default");
    for (const row of [free, paid]) {
      await service.setCaseStatus(labOwner, row.id, { status: "dispatched" });
      await service.setCaseStatus(labOwner, row.id, { status: "delivered" });
    }
    const invoice = await service.createInvoice(labOwner, { clientId: client.id, caseIds: [free.id, paid.id] });
    const [freeLine, paidLine] = [free, paid].map((row) => invoice.items.find((item) => item.caseId === row.id)!);
    assert.equal(freeLine!.amount, 0);
    assert.match(freeLine!.details ?? "", /^Remake of [A-Z0-9]+-\d{4} \(no charge\)/);
    assert.ok(paidLine!.amount > 0);

    const report = await service.revenue(labOwner, 6);
    assert.equal(report.remakes.total, 2);
    assert.deepEqual(report.remakes.byFault, { lab: 1, clinic: 1, other: 0 });
    assert.equal(report.remakes.freeValue, zirconia.rate * 2);
    assert.equal(report.remakes.reasons.length, 2);

    const slip = await service.caseSlip(labOwner, free.id);
    assert.equal(slip.pdf.subarray(0, 4).toString(), "%PDF");
    assert.equal(slip.fileName, `order-${free.orderId}.pdf`);
  });

  test("warranty: free replacement only while it runs; exchange for different work; search finds any work", async () => {
    const client = (await service.clients(labOwner)).clients.find((row) => row.name === "Smile Care (offline)")!;
    const zirconia = await service.saveRate(labOwner, null, { name: "Zirconia crown (5 yr)", material: "Zirconia", unit: "tooth", rate: 4000, warrantyMonths: 60 });
    const emax = await service.saveRate(labOwner, null, { name: "E-max crown", material: "E-max", unit: "tooth", rate: 5000, warrantyMonths: 36 });
    const noWarranty = await service.saveRate(labOwner, null, { name: "Temporary crown", material: "PMMA", unit: "tooth", rate: 300 });
    const deliver = async (row: { id: string }) => {
      await service.setCaseStatus(labOwner, row.id, { status: "dispatched" });
      return service.setCaseStatus(labOwner, row.id, { status: "delivered" });
    };
    const crown = await deliver(await service.labAddCase(labOwner, { clientId: client.id, patientName: "Warranty Patel", rateId: zirconia.id, teeth: [46], shade: "A3" }));
    assert.equal(crown.warranty.months, 60);
    assert.equal(crown.warranty.active, true);
    assert.ok(crown.warranty.until! > getClinicToday("Asia/Kolkata"));

    const claim = await service.remakeCase(labOwner, crown.id, { type: "warranty", reason: "Crown cracked", fault: "clinic", chargeable: true });
    assert.deepEqual([claim.remakeOf?.type, claim.remakeOf?.fault, claim.remakeOf?.chargeable], ["warranty", "lab", false], "a warranty claim is always free");
    // The replacement carries the first work's last day, not a new 5 years; days left are counted.
    assert.equal(claim.warranty.until, crown.warranty.until, "replacement covered only till the first warranty ends");
    assert.equal(claim.warranty.carried, true);
    assert.ok((claim.warranty.daysLeft ?? 0) > 1700, "about 5 years of days left");
    const first = await service.labCase(labOwner, crown.id);
    assert.deepEqual(first.claims.map((row) => [row.id, row.type]), [[claim.id, "warranty"]], "the first order lists its claims");
    assert.equal((await service.labCase(labOwner, claim.id)).firstOrderId, first.orderId, "the claim links back to the first order");

    const temp = await deliver(await service.labAddCase(labOwner, { clientId: client.id, patientName: "Warranty Patel", rateId: noWarranty.id, teeth: [36] }));
    await assert.rejects(service.remakeCase(labOwner, temp.id, { type: "warranty", reason: "Broke" }), { statusCode: 409 }, "no warranty on this work");
    // Delivered six years ago: the warranty has ended.
    await collection("dental_lab_cases").updateOne({ _id: crown.id } as never, { $set: { deliveredAt: "2020-01-10T06:00:00.000Z" } });
    await assert.rejects(service.remakeCase(labOwner, crown.id, { type: "warranty", reason: "Cracked again" }), /warranty ended on 10 Jan 2025/i);

    const swap = await service.remakeCase(labOwner, temp.id, { type: "exchange", reason: "Patient wants E-max", rateId: emax.id });
    assert.deepEqual([swap.workName, swap.material, swap.warrantyMonths, swap.remakeOf?.chargeable], ["E-max crown", "E-max", 36, true]);
    assert.match((await service.labCase(labOwner, temp.id)).timeline.at(-1)!.note ?? "", /Returned and exchanged as [A-Z0-9]+-\d{4}/);

    const byPatient = await service.searchCases(labOwner, { q: "warranty patel" });
    assert.equal(byPatient.total, 4);
    assert.deepEqual((await service.searchCases(labOwner, { tooth: 46 })).cases.map((row) => row.caseNo).sort(), [crown.caseNo, claim.caseNo].sort());
    assert.ok((await service.searchCases(labOwner, { material: "e-max" })).cases.every((row) => /e-max/i.test(`${row.material} ${row.workName}`)));
    assert.equal((await service.searchCases(labOwner, { q: `#${claim.caseNo}` })).cases[0]?.id, claim.id);
    const claims = await service.searchCases(labOwner, { claims: true, q: "warranty patel" });
    assert.equal(claims.total, 2);
    const delivered = await service.searchCases(labOwner, { on: "delivered", from: "2020-01-01", to: "2020-12-31" });
    assert.deepEqual(delivered.cases.map((row) => row.id), [crown.id]);
    assert.equal(delivered.cases[0]!.deliveredOn, "2020-01-10");
    assert.equal((await service.searchCases(labOwner, { warranty: "ended" })).cases.some((row) => row.id === crown.id), true);
  });

  test("reports: a clinic's full report, dues and revenue, as PDFs", async () => {
    const client = (await service.clients(labOwner)).clients.find((row) => row.name === "Smile Care (offline)")!;
    for (const report of [
      await service.clientReport(labOwner, client.id, { from: "2026-01-01", to: "2026-12-31" }),
      await service.duesReport(labOwner),
      await service.revenueReport(labOwner, 12),
    ]) {
      assert.equal(report.pdf.subarray(0, 4).toString(), "%PDF");
      assert.match(report.fileName, /\.pdf$/);
    }
    await assert.rejects(service.clientReport(labOwner, client.id, { from: "2026-12-31", to: "2026-01-01" }), { statusCode: 400 });
  });

  test("automations: off until turned on; last month's drafts on the 1st, Monday dues, morning digest, each once", async () => {
    const monday = new Date("2027-01-04T06:30:00Z"); // 12:00 India, the first Monday of January
    assert.deepEqual(await service.runLabAutomations(monday), { digests: 0, duesReports: 0, drafts: 0 }, "nothing until the owner turns it on");
    const unbilledBefore = (await service.labCases(labOwner, { status: "delivered", uninvoiced: true })).cases.length;
    assert.ok(unbilledBefore > 0, "delivered cases wait to be billed");
    const client = (await service.clients(labOwner)).clients.find((row) => row.name === "Smile Care (offline)")!;
    await service.labAddCase(labOwner, { clientId: client.id, patientName: "Late Lata", workName: "Bridge", teeth: [14, 15, 16], dueDate: "2026-12-30" });
    await service.saveAutomation(labOwner, { dailyDigest: true, weeklyDues: true, monthlyDrafts: true });
    assert.equal((await service.profile(labOwner)).automation.monthlyDrafts, true);
    assert.deepEqual(await service.runLabAutomations(new Date("2027-01-04T20:30:00Z")), { digests: 0, duesReports: 0, drafts: 0 }, "not at night");

    const first = await service.runLabAutomations(monday);
    assert.ok(first.drafts > 0, "draft invoices for last month's delivered cases");
    assert.equal(first.digests, 1);
    assert.equal((await service.labCases(labOwner, { status: "delivered", uninvoiced: true })).cases.length, 0, "all of them billed as drafts");
    const drafts = (await service.labInvoices(labOwner, {})).invoices.filter((row) => row.status === "draft");
    assert.ok(drafts.length >= first.drafts);

    assert.deepEqual(await service.runLabAutomations(monday), { digests: 0, duesReports: 0, drafts: 0 }, "once a day, week and month");
    const tuesday = await service.runLabAutomations(new Date("2027-01-05T06:30:00Z"));
    assert.equal(tuesday.duesReports, 0, "the dues report goes on Mondays only");
    assert.equal(tuesday.drafts, 0);
    await service.saveAutomation(labOwner, { dailyDigest: false, weeklyDues: false, monthlyDrafts: false });
  });

  test("QR order link: the clinic confirms its mobile, sends an order with no payment, and the lab accepts or rejects it", async () => {
    const link = await service.orderLink(labOwner, clientId);
    assert.match(link.url, /\/order\/[\w-]{20,}$/);
    assert.equal(link.needsPhone, true);
    const key = link.url.split("/order/")[1]!;
    assert.equal((await service.orderLink(labOwner, clientId)).url, link.url, "the same link until the owner makes a new one");
    assert.equal((await service.clients(labOwner)).clients.some((row) => "orderKey" in row), false, "the key never shows in lists");

    const form = (await service.publicOrderForm(key))!;
    assert.equal(form.clinic.name, "City Dental");
    assert.equal(form.clinic.phoneHint, "051");
    assert.ok(form.works.length >= 1);
    assert.equal("rate" in form.works[0]!, false, "no prices on the public form");
    assert.equal(await service.publicOrderForm("not-a-real-key-0000000"), null);

    const workId = form.works[0]!.id;
    await assert.rejects(service.publicPlaceOrder(key, { patientName: "Kiran", rateId: workId, teeth: [11], phone: "9000000000" }), { statusCode: 403 });
    const placed = await service.publicPlaceOrder(key, { patientName: "Kiran Shah", rateId: workId, teeth: [11, 21], shade: "A1", phone: "+91 99092 28051", orderedBy: "Dr Mehta" });
    const row = await service.labCase(labOwner, placed.caseId);
    assert.equal(row.status, "placed", "waits for the lab to check it");
    assert.equal(row.timeline[0]!.byName, "Dr Mehta (City Dental)");
    assert.equal(row.invoiceId, null);
    const file = await service.publicOrderFile(key, placed.caseId, { fileName: "scan.png", data: "data:image/png;base64,iVBORw0KGgo=" });
    assert.equal(file.fileName, "scan.png");

    const accepted = await service.setCaseStatus(labOwner, placed.caseId, { status: "received" });
    assert.equal(accepted.status, "received");
    await assert.rejects(service.publicOrderFile(key, placed.caseId, { fileName: "late.png", data: "data:image/png;base64,iVBORw0KGgo=" }), { statusCode: 404 }, "no more files once accepted");

    const second = await service.publicPlaceOrder(key, { patientName: "Wrong Order", workName: "Night guard", teeth: [], phone: "9909228051" });
    assert.equal((await service.dashboard(labOwner)).now.newOrders, 1);
    const rejected = await service.setCaseStatus(labOwner, second.caseId, { status: "cancelled", note: "Send the impression first" });
    assert.equal(rejected.status, "cancelled");

    const renewed = await service.orderLink(labOwner, clientId, true);
    assert.notEqual(renewed.url, link.url);
    assert.equal(await service.publicOrderForm(key), null, "the old QR stops working");
  });

  test("WhatsApp orders: only on the lab's own live WhatsApp; a saved clinic gets its order link and its open orders; no OTP", async () => {
    const { dentalLabWhatsAppReply } = await import("../services/dental-lab/dental-lab-bot.ts");
    let lab = (await findClinicById(labId))!;
    assert.equal(await dentalLabWhatsAppReply(lab, "+919909228051", "order", "text"), null, "nothing without the lab's own WhatsApp");

    await collection("clinics").updateOne({ _id: labId } as never, { $set: { whatsappChannelType: "dedicated", whatsappPhoneNumberId: "123456789012", whatsappOwnLineLiveAt: new Date().toISOString() } } as never);
    lab = (await findClinicById(labId))!;
    const stranger = await dentalLabWhatsAppReply(lab, "+919000000001", "order", "text");
    assert.match(String(stranger), /not saved with/);

    const order = String(await dentalLabWhatsAppReply(lab, "+91 99092 28051", "order", "text"));
    const key = (await service.orderLink(labOwner, clientId)).url.split("/order/")[1]!;
    assert.ok(order.includes(`/order/${key}`), "the same link as the clinic's QR");
    assert.match(order, /No payment/);

    const photo = String(await dentalLabWhatsAppReply(lab, "+919909228051", "", "image"));
    assert.match(photo, /add them on the order page/);

    const status = await dentalLabWhatsAppReply(lab, "+919909228051", "lab-status", "text");
    assert.ok(status && typeof status === "object");
    assert.match(status.prompt, /Open orders with/);

    const menu = await dentalLabWhatsAppReply(lab, "+919909228051", "hello", "text");
    assert.ok(menu && typeof menu === "object" && menu.options.length === 3);

    await collection("clinics").updateOne({ _id: labId } as never, { $unset: { whatsappChannelType: "", whatsappPhoneNumberId: "", whatsappOwnLineLiveAt: "" } } as never);
  });

  test("edit a case until it is billed; the timeline says what changed", async () => {
    const zirconia = (await service.rates(labOwner)).rates.find((rate) => rate.name === "Zirconia crown")!;
    const row = await service.labAddCase(labOwner, { clientId, patientName: "Typo Patnt", rateId: zirconia.id, teeth: [11] });
    const edited = await service.editCase(labOwner, row.id, { patientName: "Typo Patient", rateId: zirconia.id, teeth: [11, 12], shade: "B1" });
    assert.equal(edited.patientName, "Typo Patient");
    assert.deepEqual(edited.teeth, [11, 12]);
    assert.equal(edited.units, 2);
    assert.match(edited.timeline.at(-1)!.note ?? "", /Changed: patient, teeth, shade, units/);
    const same = await service.editCase(labOwner, row.id, { patientName: "Typo Patient", rateId: zirconia.id, teeth: [11, 12], shade: "B1" });
    assert.equal(same.timeline.length, edited.timeline.length, "no change, no line");
    await assert.rejects(service.editCase(labOwner, row.id, { patientName: "X", teeth: [] }), /patient/);
    await service.setCaseStatus(labOwner, row.id, { status: "cancelled", note: "test" });
    await assert.rejects(service.editCase(labOwner, row.id, { patientName: "Again", rateId: zirconia.id, teeth: [11] }), { statusCode: 409 });
  });

  test("a lab whose plan has ended takes no QR or WhatsApp orders", async () => {
    const key = (await service.orderLink(labOwner, clientId)).url.split("/order/")[1]!;
    assert.ok(await service.publicOrderForm(key));
    const before = (await findClinicById(labId))!;
    await collection("clinics").updateOne({ _id: labId } as never, { $set: { subscriptionStatus: "trialing", trialEndsAt: new Date(Date.now() - 1000).toISOString(), planExpiresAt: null } } as never);
    assert.equal(await service.publicOrderForm(key), null);
    await assert.rejects(service.publicPlaceOrder(key, { patientName: "Late Order", workName: "Crown", teeth: [], phone: "9909228051" }), { statusCode: 404 });
    await collection("clinics").updateOne({ _id: labId } as never, { $set: { subscriptionStatus: before.subscriptionStatus, trialEndsAt: before.trialEndsAt ?? null, planExpiresAt: before.planExpiresAt ?? null } } as never);
    assert.ok(await service.publicOrderForm(key));
  });

  test("one order, many items: own ids, own warranty, accepted together, searchable by order or item", async () => {
    const { rates } = await service.rates(labOwner);
    const zirc = rates.find((rate) => rate.name === "Zirconia crown")!;
    const pfm = rates.find((rate) => rate.name === "PFM crown")!;
    // A bad item stops the whole order: nothing is half saved.
    const before = (await service.labCases(labOwner, {})).cases.length;
    await assert.rejects(service.labAddCase(labOwner, { clientId, patientName: "Multi Ref", rateId: zirc.id, teeth: [11], moreItems: [{ rateId: pfm.id, teeth: [19] }] }), /Item 2: .*FDI/);
    assert.equal((await service.labCases(labOwner, {})).cases.length, before);

    const made = await service.labAddCase(labOwner, { clientId, patientName: "Multi Ref", rateId: zirc.id, teeth: [11, 21], shade: "A2", moreItems: [{ rateId: pfm.id, teeth: [36], shade: "A3" }] });
    assert.equal(made.items.length, 2);
    const [one, two] = made.items;
    assert.match(one!.orderId, /^[A-Z0-9]+-\d{4}-1$/);
    assert.equal(two!.orderId, one!.orderId.replace(/-1$/, "-2"));
    const second = await service.labCase(labOwner, two!.id);
    assert.deepEqual([second.workName, second.teeth, second.shade, second.patientName], ["PFM crown", [36], "A3", "Multi Ref"], "own work, teeth, shade; shared patient ref");
    assert.equal(second.groupId, one!.orderId.replace(/-1$/, ""));
    assert.deepEqual(second.items.map((item) => item.orderId), [one!.orderId, two!.orderId], "the order page lists every item");

    // Search: the order id finds both items, the item id only that one.
    assert.equal((await service.searchCases(labOwner, { q: second.groupId! })).cases.length, 2);
    assert.deepEqual((await service.searchCases(labOwner, { q: two!.orderId })).cases.map((row) => row.id), [two!.id]);

    // A clinic's QR order with two items: placed together, accepted together.
    const link = await service.orderLink(labOwner, clientId);
    const key = link.url.split("/order/")[1]!;
    const sent = await service.publicPlaceOrder(key, { patientName: "QR Multi", rateId: zirc.id, teeth: [14], phone: "9909228051", moreItems: [{ rateId: pfm.id, teeth: [46] }] });
    assert.equal(sent.items.length, 2);
    assert.match(sent.orderId, /^[A-Z0-9]+-\d{4}$/, "the clinic gets the order id");
    await service.setCaseStatus(labOwner, sent.items[0]!.id, { status: "received" });
    assert.equal((await service.labCase(labOwner, sent.items[1]!.id)).status, "received", "accepting one item accepts the whole order");

    // A remake of one item is an order of its own, naming that item.
    await service.setCaseStatus(labOwner, two!.id, { status: "in_progress" });
    await service.setCaseStatus(labOwner, two!.id, { status: "dispatched" });
    const redo = await service.remakeCase(labOwner, two!.id, { type: "remake", reason: "Loose fit", fault: "lab" });
    assert.equal(redo.groupId, null);
    assert.equal(redo.remakeOf?.orderLabel, two!.orderId);

    // On the bill: the QR order's two items sit together under the order, each with its item id.
    for (const item of sent.items) {
      await service.setCaseStatus(labOwner, item.id, { status: "in_progress" });
      await service.setCaseStatus(labOwner, item.id, { status: "dispatched" });
      await service.setCaseStatus(labOwner, item.id, { status: "delivered" });
    }
    const bill = await service.createInvoice(labOwner, { clientId, caseIds: [sent.items[1]!.id, sent.items[0]!.id] });
    assert.deepEqual(bill.items.map((line) => [line.orderId, line.groupId, line.patientRef]), [
      [sent.items[0]!.orderId, sent.orderId, "QR Multi"],
      [sent.items[1]!.orderId, sent.orderId, "QR Multi"],
    ], "item 1 then item 2, both under the order");
  });

  test("sends a clinic's work in one trip with a challan, and delivers it with who took it", async () => {
    const lab = await service.labAddCase(labOwner, { clientId, patientName: "Trip Ref", workName: "Zirconia crown", teeth: [11], moreItems: [{ workName: "PFM bridge", teeth: [36] }] });
    const single = await service.labAddCase(labOwner, { clientId, patientName: "Other Ref", workName: "Night guard", teeth: [] });
    const desk = await service.deliveries(labOwner);
    const mine = desk.toSend.find((group) => group.clientId === clientId)!;
    assert.ok(mine.items.some((item) => item.id === lab.items[1]!.id), "the clinic's items wait to be sent");

    await assert.rejects(service.dispatchItems(labOwner, { caseIds: [lab.items[0]!.id], mode: "courier" }), { statusCode: 400 }, "a courier needs its name");
    const ids = [...lab.items.map((item) => item.id), single.id];
    const sent = await service.dispatchItems(labOwner, { caseIds: ids, mode: "courier", carrier: "DTDC", trackingNo: "D123" });
    assert.match(sent.challanId, /^[A-Z0-9]+-DC-\d{4}$/);
    assert.equal(sent.count, 3);
    const after = await service.deliveries(labOwner);
    const trip = after.onTheWay.find((row) => row.dispatchId === sent.dispatchId)!;
    assert.equal(trip.items.length, 3, "one trip, three items of two orders");
    assert.equal(trip.carrier, "DTDC");
    const challan = await service.dispatchChallan(labOwner, sent.dispatchId);
    assert.ok(challan.pdf.length > 1000 && challan.fileName.includes(sent.challanId));

    await assert.rejects(service.dispatchItems(labOwner, { caseIds: [single.id], mode: "own" }), { statusCode: 409 }, "already on the way");
    const done = await service.deliverItems(labOwner, { caseIds: ids, receivedBy: "Reception" });
    assert.equal(done.count, 3);
    const row = await service.labCase(labOwner, single.id);
    assert.equal(row.status, "delivered");
    assert.equal(row.receivedBy, "Reception");
    assert.equal(row.challanId, sent.challanId);

    // A pickup is handed over and delivered at once.
    const pick = await service.labAddCase(labOwner, { clientId, patientName: "Pick Ref", workName: "Night guard", teeth: [] });
    const picked = await service.dispatchItems(labOwner, { caseIds: [pick.id], mode: "pickup", handedTo: "Ramesh" });
    assert.equal(picked.status, "delivered");
    assert.equal((await service.labCase(labOwner, pick.id)).receivedBy, "Ramesh");
  });

  test("order id: the lab's own code + case number, unique across labs, and searchable", async () => {
    const { cases } = await service.labCases(labOwner, {});
    const first = cases[0]!;
    assert.match(first.orderId, /^[A-Z0-9]{2,5}-\d{4,}$/);
    assert.equal(first.orderId.endsWith(`-${String(first.caseNo).padStart(4, "0")}`), true);
    const code = first.orderId.split("-")[0]!;
    // A second lab with the same initials gets its own code, so ids never clash.
    const { ensureDentalLabCode } = await import("../repositories/dental-lab.repository.ts");
    const other = await ensureDentalLabCode(`other-lab-${Date.now()}`, "Same Name Lab");
    const again = await ensureDentalLabCode(`other-lab-b-${Date.now()}`, "Same Name Lab");
    assert.notEqual(other, again);
    assert.equal(await ensureDentalLabCode(labOwner.clinicId!, "Anything"), code, "a lab keeps its code");
    for (const q of [first.orderId, first.orderId.toLowerCase(), `${code}-${first.caseNo}`]) {
      const found = await service.searchCases(labOwner, { q });
      assert.deepEqual(found.cases.map((row) => row.id), [first.id], q);
    }
  });

  test("dashboard: what needs doing now, the bench, this month, 8 weeks, clinics and recent steps", async () => {
    const board = await service.dashboard(labOwner);
    assert.equal(board.owner, true);
    assert.equal(board.weeks.length, 8);
    assert.ok(board.month.received >= 1);
    assert.equal(board.bench.map((stage) => stage.status).join(","), "placed,received,in_progress,trial,rework,dispatched");
    assert.ok(board.clinics.some((row) => row.name === "City Dental"));
    assert.ok(board.activity.length > 0 && board.activity.length <= 10);
    assert.ok(typeof board.month.billed === "number");
    assert.equal(board.setup.find((step) => step.key === "prices")?.done, true);
    assert.equal(board.setup.find((step) => step.key === "qr")?.done, true);
    assert.equal(board.setup.find((step) => step.key === "whatsapp")?.done, false);
  });

  test("lab staff work cases but not bills or rates", async () => {
    await collection("staff").insertOne({ _id: "lab-staff-1", clinicId: labId, role: "receptionist", name: "Lab Tech", email: "tech@dentalart.test", emailKey: "tech@dentalart.test", passwordHash: (await findStaffByEmail("riya@dentalart.test"))!.passwordHash, passwordSet: true, tokenVersion: 0 } as never);
    const tech = await signIn("tech@dentalart.test", "Lab@2026pass");
    assert.ok((await service.labCases(tech, {})).cases.length >= 2);
    await assert.rejects(service.labInvoices(tech, {}), { statusCode: 403 });
    await assert.rejects(service.saveRate(tech, null, { name: "Bridge", unit: "tooth", rate: 1 }), { statusCode: 403 });
    assert.equal((await service.labOverview(tech)).outstanding, 0, "staff do not see money");
    const board = await service.dashboard(tech);
    assert.equal(board.owner, false);
    assert.equal(board.month.billed, null, "staff dashboard has no money");
    assert.equal(board.now.overdueAmount, 0);
    await assert.rejects(service.orderLink(tech, clientId, true), { statusCode: 403 }, "only the owner makes a new QR");
  });

  test("materials list and the lab's own invoice design (colour, layout, bank, terms)", async () => {
    const owner = await signIn("riya@dentalart.test", "Lab@2026pass");
    const tech = await signIn("tech@dentalart.test", "Lab@2026pass");
    const start = await service.profile(owner);
    assert.ok(start.materials.includes("Zirconia"), "common materials to start with");
    const saved = await service.saveMaterials(owner, ["Zirconia", " zirconia ", "Lava  Plus", ""]);
    assert.deepEqual(saved.materials, ["Zirconia", "Lava Plus"], "trimmed, no repeats or blanks");
    assert.deepEqual((await service.profile(tech)).materials, ["Zirconia", "Lava Plus"], "staff see materials for cases");
    await assert.rejects(service.saveMaterials(tech, ["Wax"]), { statusCode: 403 });

    await assert.rejects(service.saveInvoiceStyle(owner, { accent: "red" }), { statusCode: 400 });
    const styled = await service.saveInvoiceStyle(owner, { accent: "#7C3AED", layout: "center", tagline: "Crowns · Bridges", bankDetails: " HDFC \n A/c 123 ", terms: "Pay in 15 days", signatory: "Riya" });
    assert.equal(styled.invoice.accent, "#7c3aed");
    assert.equal(styled.invoice.layout, "center");
    assert.equal(styled.invoice.bankDetails, "HDFC\nA/c 123");
    await assert.rejects(service.saveInvoiceStyle(tech, { layout: "left" }), { statusCode: 403 });

    const sample = await service.invoicePreview(owner, { accent: "#0e7490" });
    assert.equal(sample.pdf.subarray(0, 4).toString(), "%PDF");
    assert.equal((await service.profile(owner)).invoice.accent, "#7c3aed", "a preview does not save");
    await assert.rejects(service.invoicePreview(tech), { statusCode: 403 });
  });

  test("admin opens one lab's own page: work, clinics and money, no patient names, and only for a dental lab", async () => {
    const page = await adminLabs.lab(superadmin, labId);
    const row = (await adminLabs.labs(superadmin)).labs.find((item) => item.id === labId)!;
    assert.deepEqual(page.lab, row, "the page and the list say the same");
    assert.equal(page.money.outstanding, row.outstanding);
    const cases = await collection<{ patientName: string; status: string }>("dental_lab_cases").find({ labId } as never).toArray();
    assert.ok(cases.length > 0);
    assert.equal(page.work.byStatus.reduce((sum, item) => sum + item.count, 0), cases.length);
    assert.equal(page.lab.openCases, cases.filter((item) => !["delivered", "cancelled"].includes(item.status)).length);
    assert.equal(page.clinics.reduce((sum, item) => sum + item.totalCases, 0), cases.filter((item) => item.status !== "cancelled").length);
    assert.ok(page.recentCases.every((item) => !("patientName" in item) && item.orderId));
    assert.equal(page.staffLogins.limit, 5);

    const clinicId = clinicOwner.clinicId!;
    await assert.rejects(adminLabs.lab(superadmin, clinicId), { statusCode: 404 });
    await assert.rejects(adminLabs.lab(clinicOwner, labId), { statusCode: 403 });

    // The people directory files a dental lab's team under dental labs, not clinics.
    const people = (await admin.staffDirectory(superadmin)).staff.filter((item) => item.clinicId === labId);
    assert.ok(people.length > 0 && people.every((item) => item.clinicKind === "dental_lab"));
  });

  test("free months from admin, and the trial's end asks the lab to pay", async () => {
    await adminLabs.grantFreeMonths(superadmin, labId, 2, "launch offer");
    let lab = (await findClinicById(labId))!;
    assert.equal(lab.subscriptionStatus, "active");
    assert.equal(lab.lastPaymentAmount, 0);
    const days = Math.round((new Date(lab.planExpiresAt!).getTime() - Date.now()) / 86_400_000);
    assert.ok(days >= 68 && days <= 72, `trial's 10 days + 2 months, got ${days}`);

    await collection("clinics").updateOne({ _id: labId } as never, { $set: { subscriptionStatus: "trialing", trialEndsAt: new Date(Date.now() - 1000).toISOString(), planExpiresAt: null } } as never);
    lab = (await findClinicById(labId))!;
    assert.equal(isTrialExpired(lab), true);
    await assert.rejects(auth.login("riya@dentalart.test", "Lab@2026pass"), (error: Error & { statusCode?: number }) => {
      assert.equal(error.statusCode, 403);
      assert.match(error.message, /10-day Dental Lab trial has ended/);
      return true;
    });
  });
});
