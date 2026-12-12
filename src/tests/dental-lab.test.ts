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
      dueDate: "2026-12-23",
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
    const zirconia = (await service.rates(labOwner)).rates.find((row) => row.active)!;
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
    assert.deepEqual(free.remakeOf, { type: "remake", caseId: first.id, caseNo: first.caseNo, reason: "Shade mismatch", fault: "lab", chargeable: false });
    const original = await service.labCase(labOwner, first.id);
    assert.deepEqual(original.remadeAs, [free.caseNo]);
    assert.match(original.timeline.at(-1)!.note ?? "", /Remade as case/);

    const paid = await service.remakeCase(labOwner, first.id, { reason: "New impression", fault: "clinic" });
    assert.equal(paid.remakeOf?.chargeable, true, "the clinic's fault is charged by default");
    for (const row of [free, paid]) {
      await service.setCaseStatus(labOwner, row.id, { status: "dispatched" });
      await service.setCaseStatus(labOwner, row.id, { status: "delivered" });
    }
    const invoice = await service.createInvoice(labOwner, { clientId: client.id, caseIds: [free.id, paid.id] });
    const [freeLine, paidLine] = [free, paid].map((row) => invoice.items.find((item) => item.caseId === row.id)!);
    assert.equal(freeLine!.amount, 0);
    assert.match(freeLine!.details ?? "", /^Remake of case \d+ \(no charge\)/);
    assert.ok(paidLine!.amount > 0);

    const report = await service.revenue(labOwner, 6);
    assert.equal(report.remakes.total, 2);
    assert.deepEqual(report.remakes.byFault, { lab: 1, clinic: 1, other: 0 });
    assert.equal(report.remakes.freeValue, zirconia.rate * 2);
    assert.equal(report.remakes.reasons.length, 2);

    const slip = await service.caseSlip(labOwner, free.id);
    assert.equal(slip.pdf.subarray(0, 4).toString(), "%PDF");
    assert.equal(slip.fileName, `case-${free.caseNo}.pdf`);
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

    const temp = await deliver(await service.labAddCase(labOwner, { clientId: client.id, patientName: "Warranty Patel", rateId: noWarranty.id, teeth: [36] }));
    await assert.rejects(service.remakeCase(labOwner, temp.id, { type: "warranty", reason: "Broke" }), { statusCode: 409 }, "no warranty on this work");
    // Delivered six years ago: the warranty has ended.
    await collection("dental_lab_cases").updateOne({ _id: crown.id } as never, { $set: { deliveredAt: "2020-01-10T06:00:00.000Z" } });
    await assert.rejects(service.remakeCase(labOwner, crown.id, { type: "warranty", reason: "Cracked again" }), /warranty ended on 10 Jan 2025/i);

    const swap = await service.remakeCase(labOwner, temp.id, { type: "exchange", reason: "Patient wants E-max", rateId: emax.id });
    assert.deepEqual([swap.workName, swap.material, swap.warrantyMonths, swap.remakeOf?.chargeable], ["E-max crown", "E-max", 36, true]);
    assert.match((await service.labCase(labOwner, temp.id)).timeline.at(-1)!.note ?? "", /Returned and exchanged as case/);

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

  test("lab staff work cases but not bills or rates", async () => {
    await collection("staff").insertOne({ _id: "lab-staff-1", clinicId: labId, role: "receptionist", name: "Lab Tech", email: "tech@dentalart.test", emailKey: "tech@dentalart.test", passwordHash: (await findStaffByEmail("riya@dentalart.test"))!.passwordHash, passwordSet: true, tokenVersion: 0 } as never);
    const tech = await signIn("tech@dentalart.test", "Lab@2026pass");
    assert.ok((await service.labCases(tech, {})).cases.length >= 2);
    await assert.rejects(service.labInvoices(tech, {}), { statusCode: 403 });
    await assert.rejects(service.saveRate(tech, null, { name: "Bridge", unit: "tooth", rate: 1 }), { statusCode: 403 });
    assert.equal((await service.labOverview(tech)).outstanding, 0, "staff do not see money");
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
