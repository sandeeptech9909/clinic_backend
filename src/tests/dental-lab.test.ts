import { signDentalInvoiceToken } from "../lib/dental-invoice-link.ts";
import { splitTeeth, teethText } from "../services/dental-lab/teeth.ts";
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
    // A clinic's address in parts prints as one line; a wrong PIN is refused, and an older app's one line still works.
    const place = { addressLine: "12 MG Road", city: "Ahmedabad", state: "Gujarat", pincode: "380009" };
    const placed = await service.addClient(labOwner, { name: "Address Clinic", location: place });
    assert.equal(placed.address, "12 MG Road, Ahmedabad, Gujarat 380009");
    assert.deepEqual(placed.location, place);
    await assert.rejects(service.addClient(labOwner, { name: "Wrong PIN", location: { ...place, pincode: "110001" } }), { statusCode: 400 });
    await service.updateClient(labOwner, placed.id, { name: "Address Clinic 2" });
    assert.equal((await service.client(labOwner, placed.id)).client.address, placed.address, "a change elsewhere keeps the address");
    await service.updateClient(labOwner, placed.id, { address: "Ring Road" });
    // The other details: saved together, checked, and left alone by a change elsewhere.
    await service.updateClient(labOwner, placed.id, { contactPerson: " Neha ", otherPhone: "079 2748 2947", gstin: "24abcde1234f1z5", paymentDays: 30, notes: "Pays on the 5th" });
    await service.updateClient(labOwner, placed.id, { doctorName: "Dr. Rao" });
    const detailed = (await service.client(labOwner, placed.id)).client;
    assert.deepEqual([detailed.contactPerson, detailed.otherPhone, detailed.gstin, detailed.paymentDays, detailed.notes], ["Neha", "079 2748 2947", "24ABCDE1234F1Z5", 30, "Pays on the 5th"]);
    await assert.rejects(service.updateClient(labOwner, placed.id, { gstin: "123" }), /GSTIN/);
    await assert.rejects(service.updateClient(labOwner, placed.id, { otherPhone: "call me" }), /other phone/);
    const moved = (await service.client(labOwner, placed.id)).client;
    assert.deepEqual([moved.address, moved.location], ["Ring Road", null]);
    await service.removeClient(labOwner, placed.id);
    // A new lab only makes bills. A lab from before this choice existed keeps its orders.
    assert.equal((await service.profile(labOwner)).trackOrders, false);
    await collection("dental_lab_profiles").updateOne({ _id: labId } as never, { $unset: { trackOrders: "" } } as never);
    const kept = await service.profile(labOwner);
    assert.equal(kept.trackOrders, true);
    assert.ok(kept.materials.length > 0, "the ready materials are there from the first day");
  });

  test("one plan: ₹1,500 a month or ₹15,000 a year", async () => {
    assert.equal(await planPrice("pro", 1, "dental_lab"), 1500);
    assert.equal(await planPrice("pro", 12, "dental_lab"), 15000);
    assert.equal(await planPrice("pro", 1, "clinic"), 4499, "clinic prices do not move");
    const settings = await auth.settings(labOwner);
    assert.equal(settings.clinic?.monthlyPrice, 1500);
    assert.equal(settings.clinic?.kind, "dental_lab");
  });

  test("teeth are stored as FDI and shown the Palmer way, 1 to 8 and A to E for milk teeth", () => {
    const all = [1, 2, 3, 4].flatMap((quadrant) => Array.from({ length: 8 }, (_, i) => quadrant * 10 + i + 1)).concat([5, 6, 7, 8].flatMap((quadrant) => Array.from({ length: 5 }, (_, i) => quadrant * 10 + i + 1)));
    assert.equal(teethText([21, 11, 36, 18, 47]), "UR8, UR1, UL1, LR7, LL6");
    assert.equal(teethText([55, 61, 74, 83]), "URE, ULA, LRC, LLD");
    // A bill keeps its teeth as text: every tooth reads back as itself.
    for (const tooth of all) assert.deepEqual(splitTeeth(`Tooth ${teethText([tooth])}`), { teeth: [tooth], rest: "", warranty: null });
    // Bills made before: 1 to 32 with "#", A to T for milk teeth, and plain FDI numbers.
    assert.deepEqual(splitTeeth("Zirconia · Teeth #1, #8, #9, #16, #17, #24, #25, #32 · Shade A2"), { teeth: [18, 11, 21, 28, 38, 31, 41, 48], rest: "Zirconia · Shade A2", warranty: null });
    assert.deepEqual(splitTeeth("Teeth #A, #E, #F, #J, #K, #O, #P, #T").teeth, [55, 51, 61, 65, 75, 71, 81, 85]);
    assert.deepEqual(splitTeeth("Tooth 46 · PFM"), { teeth: [46], rest: "PFM", warranty: null });
    assert.deepEqual(splitTeeth("Teeth front six · PFM"), { teeth: [], rest: "Teeth front six · PFM", warranty: null }, "what cannot be read stays");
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

    await assert.rejects(service.labAddCase(labOwner, { clientId, patientName: "Asha", rateId: zirconia.id, teeth: [19] }), /not on the chart/);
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
      extraItems: [{ service: "Acrylic retainer", details: "Upper arch", patientRef: "R. Shah", units: 1, rate: 800 }],
      gstRate: 0,
      dueDate: getClinicToday("Asia/Kolkata"),
    });
    invoiceId = draft.id;
    const { labCode } = await service.profile(labOwner);
    const { ensureDentalLabCode } = await import("../repositories/dental-lab.repository.ts");
    assert.match(labCode, /^[A-Z]{2,3}\d*$/, "made from the lab's name");
    assert.equal((await ensureDentalLabCode("code-three-words", "Quartz Yellow Xeno")), "QYX", "the first letter of each word");
    assert.equal((await ensureDentalLabCode("code-two-words", "Quartz Yellow")), "QY");
    assert.equal((await ensureDentalLabCode("code-same-letters", "Quick Yard")), "QY2", "two labs never share their letters");
    await collection<{ _id: string }>("dental_lab_profiles").deleteMany({ _id: { $in: ["code-three-words", "code-two-words", "code-same-letters"] } });
    assert.equal(draft.invoiceNo, `${labCode}-${draft.invoiceDate.slice(0, 4)}-001`, "the bill number starts with the lab's own letters");
    assert.equal(draft.subtotal, 3400 + 1200 + 800, "2 × ₹1,700 (clinic's rate) + PFM + retainer");
    assert.equal(draft.status, "draft");
    assert.equal(draft.items.at(-1)?.patientRef, "R. Shah");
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

  test("an invoice with no due date gets 15 days to pay from the day it is made; a due date before the invoice is refused", async () => {
    const client = (await service.clients(labOwner)).clients.find((row) => row.name === "Smile Care (offline)")!;
    const row = await service.createInvoice(labOwner, { clientId: client.id, caseIds: [], extraItems: [{ service: "Repair", units: 1, rate: 300 }], invoiceDate: "2026-12-01" });
    assert.equal(row.dueDate, new Date(Date.parse(getClinicToday("Asia/Kolkata")) + 15 * 86_400_000).toISOString().slice(0, 10));
    assert.equal(row.dueShown, false, "nobody chose it, so the clinic does not see it");
    const chosen = await service.createInvoice(labOwner, { clientId: client.id, caseIds: [], extraItems: [{ service: "Repair", units: 1, rate: 300 }], invoiceDate: "2026-12-01", dueDate: "2026-12-20" });
    assert.deepEqual([chosen.dueDate, chosen.dueShown], ["2026-12-20", true]);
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
    const paper = await service.labInvoicePdf(labOwner, row.id);
    assert.equal(paper.pdf.subarray(0, 5).toString(), "%PDF-");
    assert.match(paper.fileName, new RegExp(`^[A-Za-z0-9-]+-${row.invoiceNo}\\.pdf$`), "a download is named after the clinic");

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

  test("extra charges: with an order or on a bill, they are billed once and are not counted as work", async () => {
    const client = await service.addClient(labOwner, { name: "Charge Clinic", phone: "9800000061" });
    const order = await service.labAddCase(labOwner, {
      clientId: client.id, patientName: "C. Rao", workName: "Charge crown", teeth: [11], units: 1,
      moreItems: [{ workName: "Charge bridge", teeth: [21, 22], units: 2 }],
      charges: [{ label: " Extra  zirconia ", amount: 250.5 }],
    });
    const [first, second] = order.items;
    assert.deepEqual((await service.labCase(labOwner, first!.id)).charges, [{ label: "Extra zirconia", amount: 250.5 }]);
    assert.equal((await service.labCase(labOwner, second!.id)).charges, undefined, "an order's charge is not on each of its items");

    // Changed on the order, and left alone by an edit that does not mention it.
    const same = { patientName: "C. Rao", workName: "Charge crown", teeth: [11], units: 1 };
    await service.editCase(labOwner, first!.id, { ...same, charges: [{ label: "Extra zirconia", amount: 300 }] });
    await service.editCase(labOwner, first!.id, { ...same, notes: "Soon" });
    assert.equal((await service.labCase(labOwner, first!.id)).charges?.[0]?.amount, 300);
    await assert.rejects(service.editCase(labOwner, first!.id, { ...same, charges: [{ label: " ", amount: 10 }] }), /what the extra charge is for/);

    // Not billed yet, the month already shows it.
    const waiting = await service.clientAccount(labOwner, client.id, {});
    assert.deepEqual(waiting.work.filter((row) => row.charge).map((row) => [row.service, row.units, row.amount]), [["Extra zirconia", 0, 300]]);

    // The first item is cancelled: the charge goes on with the other one.
    await service.setCaseStatus(labOwner, first!.id, { status: "cancelled" });
    const bill = { clientId: client.id, caseIds: [second!.id], prices: { [second!.id]: 1000 }, charges: [{ label: "Courier", amount: 80 }] };
    const draft = await service.createInvoice(labOwner, bill);
    assert.deepEqual(draft.items.map((item) => [item.service, item.amount, item.kind, item.chargeOf]), [["Charge bridge", 2000, undefined, undefined], ["Extra zirconia", 300, "charge", second!.id], ["Courier", 80, "charge", undefined]]);
    assert.equal(draft.total, 2380);
    const sent = await service.createInvoice(labOwner, { ...bill, charges: [{ label: "Courier", amount: 100 }], send: true }, draft.id);
    assert.equal(sent.total, 2400, "saving the draft again does not add the order's charge twice");
    assert.ok((await service.labInvoicePdf(labOwner, sent.id)).pdf.length > 1000);

    const account = await service.clientAccount(labOwner, client.id, {});
    assert.equal(account.balance, 2400);
    assert.equal(account.work.reduce((sum, row) => sum + (row.amount ?? 0), 0), 2400);
    assert.equal(account.work.reduce((sum, row) => sum + row.units, 0), 2);

    // A bill can be charges alone, but not nothing.
    assert.equal((await service.createInvoice(labOwner, { clientId: client.id, caseIds: [], charges: [{ label: "Visit", amount: 150 }] })).total, 150);
    await assert.rejects(service.createInvoice(labOwner, { clientId: client.id, caseIds: [], charges: [] }), { statusCode: 400 });
  });

  test("a clinic's statement: brought forward, invoices, payments and the balance, as a PDF", async () => {
    const client = (await service.clients(labOwner)).clients.find((row) => row.name === "Smile Care (offline)")!;
    const statement = await service.clientStatement(labOwner, client.id, { from: "2026-11-01", to: "2026-12-31" });
    assert.equal(statement.pdf.subarray(0, 4).toString(), "%PDF");
    assert.match(statement.fileName, /^Smile-Care-offline-statement-2026-11-01-to-2026-12-31\.pdf$/);
    await assert.rejects(service.clientStatement(labOwner, client.id, { from: "2026-12-31", to: "2026-11-01" }), { statusCode: 400 });

    // The page shows the same account: what was owed before, each line's balance, and what is owed after.
    const account = await service.clientAccount(labOwner, client.id, { from: "2026-11-01", to: "2026-12-31" });
    assert.ok(account.rows.length, "bills and payments of the period");
    assert.equal(account.balance, Math.round((account.opening + account.invoiced - account.received) * 100) / 100);
    assert.equal(account.rows.at(-1)!.balance, account.balance);
    const later = await service.clientAccount(labOwner, client.id, { from: "2027-01-01", to: "2027-01-31" });
    assert.equal(later.opening, account.balance, "the next period starts where this one ended");
    await assert.rejects(service.clientAccount({ ...labOwner, id: "someone", role: "receptionist" }, client.id, {}), { statusCode: 403 });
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
    assert.match(slip.fileName, new RegExp(`^[A-Za-z0-9-]+-order-${free.orderId}\\.pdf$`), "named after the clinic");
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

  test("a draft is changed and keeps its number; each item has its own delivery day; a saved \"LAB\" is no prefix", async () => {
    const client = (await service.clients(labOwner)).clients.find((row) => row.name === "Smile Care (offline)")!;
    const line = (service_: string, units: number, rate: number, deliveryDate: string) => ({ service: service_, units, rate, deliveryDate });
    const input = { clientId: client.id, caseIds: [], invoiceDate: "2026-03-31" };
    const draft = await service.createInvoice(labOwner, { ...input, extraItems: [line("March crown", 1, 1000, "2026-03-05")] });
    assert.equal(draft.status, "draft");
    assert.ok(!draft.invoiceNo.startsWith("LAB-"), draft.invoiceNo);
    const changed = await service.createInvoice(labOwner, { ...input, extraItems: [line("March crown", 2, 1000, "2026-03-05"), line("March bridge", 3, 500, "2026-03-19")] }, draft.id);
    assert.equal(changed.id, draft.id);
    assert.equal(changed.invoiceNo, draft.invoiceNo);
    assert.equal(changed.total, 3500);
    assert.deepEqual(changed.items.map((item) => item.deliveryDate), ["2026-03-05", "2026-03-19"]);
    const month = await service.clientAccount(labOwner, client.id, { from: "2026-03-01", to: "2026-03-31" });
    assert.equal(month.work.some((row) => row.invoiceId === draft.id), false, "a draft is not on the statement");
    const sent = await service.createInvoice(labOwner, { ...input, extraItems: [line("March crown", 2, 1000, "2026-03-05")], send: true }, draft.id);
    assert.equal(sent.status, "sent");
    await assert.rejects(service.createInvoice(labOwner, { ...input, extraItems: [line("March crown", 1, 1, "2026-03-05")] }, draft.id), { statusCode: 409 });
    const after = await service.clientAccount(labOwner, client.id, { from: "2026-03-01", to: "2026-03-31" });
    assert.equal(after.work.find((row) => row.invoiceId === draft.id)!.date, "2026-03-05", "work sits on its delivery day, not the bill's");
    await service.removeInvoice(labOwner, draft.id);
    await assert.rejects(service.createInvoice(labOwner, { ...input, extraItems: [line("Late crown", 1, 1, "2199-01-01")] }), { statusCode: 400 });
  });

  test("reports: dues and revenue, as PDFs", async () => {
    for (const report of [
      await service.duesReport(labOwner),
      await service.revenueReport(labOwner, 12),
    ]) {
      assert.equal(report.pdf.subarray(0, 4).toString(), "%PDF");
      assert.match(report.fileName, /\.pdf$/);
    }
  });

  test("automations: off until turned on; last month's drafts on the 1st, Monday dues, morning digest, each once", async () => {
    // 12:00 India on the first Monday of next month, so the cases delivered by these tests are "last month".
    const india = new Date(Date.now() + 5.5 * 3600_000);
    const monday = new Date(Date.UTC(india.getUTCFullYear(), india.getUTCMonth() + 1, 1, 6, 30));
    monday.setUTCDate(1 + ((8 - monday.getUTCDay()) % 7));
    const hoursLater = (hours: number) => new Date(monday.getTime() + hours * 3600_000);
    assert.deepEqual(await service.runLabAutomations(monday), { digests: 0, duesReports: 0, drafts: 0 }, "nothing until the owner turns it on");
    const unbilledBefore = (await service.labCases(labOwner, { status: "delivered", uninvoiced: true })).cases.length;
    assert.ok(unbilledBefore > 0, "delivered cases wait to be billed");
    const client = (await service.clients(labOwner)).clients.find((row) => row.name === "Smile Care (offline)")!;
    await service.labAddCase(labOwner, { clientId: client.id, patientName: "Late Lata", workName: "Bridge", teeth: [14, 15, 16], dueDate: new Date(monday.getTime() - 5 * 86400_000).toISOString().slice(0, 10) });
    await service.saveAutomation(labOwner, { dailyDigest: true, weeklyDues: true, monthlyDrafts: true });
    assert.equal((await service.profile(labOwner)).automation.monthlyDrafts, true);
    assert.deepEqual(await service.runLabAutomations(hoursLater(14)), { digests: 0, duesReports: 0, drafts: 0 }, "not at night");

    const first = await service.runLabAutomations(monday);
    assert.ok(first.drafts > 0, "draft invoices for last month's delivered cases");
    assert.equal(first.digests, 1);
    assert.equal((await service.labCases(labOwner, { status: "delivered", uninvoiced: true })).cases.length, 0, "all of them billed as drafts");
    const drafts = (await service.labInvoices(labOwner, {})).invoices.filter((row) => row.status === "draft");
    assert.ok(drafts.length >= first.drafts);

    assert.deepEqual(await service.runLabAutomations(monday), { digests: 0, duesReports: 0, drafts: 0 }, "once a day, week and month");
    const tuesday = await service.runLabAutomations(hoursLater(24));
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

    // A lab that only makes bills takes no orders from its link; turning it on again brings them back.
    assert.equal((await service.profile(labOwner)).trackOrders, true, "on for this lab until its owner turns it off");
    await service.saveTrackOrders(labOwner, false);
    await assert.rejects(service.publicOrderForm(key), { statusCode: 409 });
    await assert.rejects(service.publicPlaceOrder(key, { patientName: "Kiran", rateId: workId, teeth: [11], phone: "9909228051" }), { statusCode: 409 });
    await service.saveTrackOrders(labOwner, true);
    assert.ok(await service.publicOrderForm(key));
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
    await assert.rejects(service.labAddCase(labOwner, { clientId, patientName: "Multi Ref", rateId: zirc.id, teeth: [11], moreItems: [{ rateId: pfm.id, teeth: [19] }] }), /Item 2: .*not on the chart/);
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
    assert.notEqual(bill.items[0]!.doctorName, undefined, "the bill keeps who ordered it");
    assert.match(bill.items[0]!.orderDate ?? "", /^\d{4}-\d{2}-\d{2}$/);
  });

  test("deletes a clinic, an item and a bill added by mistake, and keeps what is in use", async () => {
    const clinic = await service.addClient(labOwner, { name: "Typo Clinic" });
    const item = await service.saveRate(labOwner, null, { name: "Typo crown", unit: "tooth", rate: 500 });
    await service.updateClient(labOwner, clinic.id, { rateOverrides: { [item.id]: 450 } });
    const order = await service.labAddCase(labOwner, { clientId: clinic.id, patientName: "Del Ref", rateId: item.id, teeth: [11] });
    await assert.rejects(service.removeRate(labOwner, item.id), { statusCode: 409, code: "ITEM_IN_USE" });
    await assert.rejects(service.removeClient(labOwner, clinic.id), { statusCode: 409, code: "CLINIC_IN_USE" });

    // Deleting a live or a cancelled bill, or a draft, frees its order for a new bill.
    const bill = await service.createInvoice(labOwner, { clientId: clinic.id, caseIds: [order.id], send: true });
    await service.removeInvoice(labOwner, bill.id);
    const cancelled = await service.createInvoice(labOwner, { clientId: clinic.id, caseIds: [order.id], send: true });
    await service.cancelInvoice(labOwner, cancelled.id);
    await service.removeInvoice(labOwner, cancelled.id);
    const draft = await service.createInvoice(labOwner, { clientId: clinic.id, caseIds: [order.id] });
    assert.equal(draft.status, "draft");
    await service.removeInvoice(labOwner, draft.id);
    await assert.rejects(service.removeInvoice(labOwner, draft.id), { statusCode: 404 });
    const paid = await service.createInvoice(labOwner, { clientId: clinic.id, caseIds: [order.id], send: true });
    await service.labRecordPayment(labOwner, paid.id, { amount: 100, mode: "cash" });
    await assert.rejects(service.removeInvoice(labOwner, paid.id), { statusCode: 409 }, "money on it: not without saying so");
    await service.removeInvoice(labOwner, paid.id, true);
    await assert.rejects(service.labInvoice(labOwner, paid.id), { statusCode: 404 });
    await service.createInvoice(labOwner, { clientId: clinic.id, caseIds: [order.id], send: true });

    // Made at the end of the month for an earlier day, with the day its money came.
    const old = await service.createInvoice(labOwner, { clientId: clinic.id, caseIds: [], extraItems: [{ service: "Old crown", units: 1, rate: 900 }], invoiceDate: "2026-11-30", payment: { mode: "cash", date: "2026-12-02" }, send: true });
    assert.deepEqual([old.invoiceDate, old.payments[0]!.date, old.status], ["2026-11-30", "2026-12-02", "paid"]);
    assert.ok(old.dueDate! > getClinicToday("Asia/Kolkata"), "the days to pay start when it is made, so it is not late at once");
    await assert.rejects(service.createInvoice(labOwner, { clientId: clinic.id, caseIds: [], extraItems: [{ service: "Later", units: 1, rate: 900 }], payment: { mode: "cash", date: "2199-01-01" }, send: true }), { statusCode: 400 });

    // Bills only, then orders too, then back: every bill and order is still there.
    const all = async () => [(await service.labInvoice(labOwner, old.id)).total, (await service.labCase(labOwner, order.id)).status];
    const before = await all();
    for (const trackOrders of [false, true]) {
      await service.saveTrackOrders(labOwner, trackOrders);
      assert.deepEqual(await all(), before);
    }

    // A warranty of its own for one order; without one, the item's. An edit can change it.
    const own = await service.labAddCase(labOwner, { clientId: clinic.id, patientName: "Own Warranty", rateId: item.id, teeth: [11], warrantyMonths: 18, moreItems: [{ rateId: item.id, teeth: [21] }] });
    assert.equal(own.warrantyMonths, 18);
    assert.equal((await service.labCase(labOwner, own.items![1]!.id)).warrantyMonths, null, "each item has its own");
    assert.equal((await service.editCase(labOwner, own.id, { patientName: "Own Warranty", rateId: item.id, teeth: [11], warrantyMonths: 0 })).warrantyMonths, null);

    // The bill says the warranty before the work is delivered too.
    const early = await service.labAddCase(labOwner, { clientId: clinic.id, patientName: "Early Bill", rateId: item.id, teeth: [11], warrantyMonths: 18, moreItems: [{ rateId: item.id, teeth: [21], warrantyMonths: 12 }, { rateId: item.id, teeth: [22], warrantyMonths: 0 }] });
    const earlyBill = await service.createInvoice(labOwner, { clientId: clinic.id, caseIds: early.items!.map((row) => row.id) });
    assert.deepEqual(earlyBill.items.map((row) => splitTeeth(row.details).warranty), ["Warranty 18 months from delivery", "Warranty 1 year from delivery", null]);
    assert.deepEqual(splitTeeth("Warranty replacement of CDL-0001 (no charge) · Teeth UR1 · Warranty till 05 Dec 2031"), { teeth: [11], rest: "Warranty replacement of CDL-0001 (no charge)", warranty: "Warranty till 05 Dec 2031" });

    // Nothing uses these: they go, with the clinic's special price.
    const spare = await service.saveRate(labOwner, null, { name: "Spare crown", unit: "tooth", rate: 500 });
    await service.updateClient(labOwner, clientId, { rateOverrides: { ...((await service.clients(labOwner)).clients.find((row) => row.id === clientId)!.rateOverrides), [spare.id]: 400 } });
    await service.removeRate(labOwner, spare.id);
    assert.equal((await service.rates(labOwner)).rates.some((row) => row.id === spare.id), false);
    assert.equal(spare.id in (await service.clients(labOwner)).clients.find((row) => row.id === clientId)!.rateOverrides, false);
    const unused = await service.addClient(labOwner, { name: "Unused Clinic" });
    await service.removeClient(labOwner, unused.id);
    assert.equal((await service.clients(labOwner)).clients.some((row) => row.id === unused.id), false);
    await assert.rejects(service.removeClient(clinicOwner, clinic.id), { statusCode: 403 });
  });

  test("gives lists a page at a time, with the search and the totals worked out on the server", async () => {
    // Items: 20 a page, numbered in order, and a full name typed is that item on any page.
    for (let at = 1; at <= 8; at++) await service.saveRate(labOwner, null, { name: `Paged item ${at}`, material: "Pagedium", unit: "tooth", rate: 100 + at });
    const every = (await service.rates(labOwner)).rates.filter((row) => row.active);
    const first = await service.rates(labOwner, { page: 1, pageSize: 5, view: "active" });
    const second = await service.rates(labOwner, { page: 2, pageSize: 5, view: "active" });
    assert.equal(first.rates.length, 5);
    assert.equal("total" in first && first.total, every.length);
    assert.equal(new Set([...first.rates, ...second.rates].map((row) => row.id)).size, 10, "no item on two pages");
    const found = await service.rates(labOwner, { page: 1, pageSize: 5, q: "pagedium item" });
    assert.equal("total" in found && found.total, 8);
    const exact = await service.rates(labOwner, { page: 1, pageSize: 5, q: "paged ITEM 8" });
    assert.equal("exact" in exact && exact.exact?.name, "Paged item 8");
    assert.equal("materialUse" in exact && exact.materialUse.Pagedium, 8);
    assert.deepEqual((await service.rates(labOwner, { ids: [every[3]!.id] })).rates.map((row) => row.id), [every[3]!.id]);

    // Bills and clinics: the same figures as adding up every bill.
    const all = (await service.labInvoices(labOwner, {})).invoices;
    const live = all.filter((row) => row.status !== "draft" && row.status !== "cancelled");
    const sum = await service.invoiceSummary(labOwner);
    const money = (value: number) => Math.round(value * 100) / 100;
    assert.equal(sum.bills, all.length);
    assert.equal(sum.owes, money(live.reduce((total, row) => total + row.balance, 0)));
    const pages = [1, 2].map((page) => service.labInvoices(labOwner, { page, pageSize: 5 }));
    const [one, two] = await Promise.all(pages);
    assert.deepEqual([...one!.invoices, ...two!.invoices].map((row) => row.id), all.slice(0, 10).map((row) => row.id));
    const unpaid = await service.labInvoices(labOwner, { page: 1, pageSize: 50, view: "unpaid" });
    assert.equal("total" in unpaid && unpaid.total, live.filter((row) => row.balance > 0).length);
    const byNo = await service.labInvoices(labOwner, { page: 1, q: all[0]!.invoiceNo });
    assert.equal(byNo.invoices[0]!.id, all[0]!.id);

    const list = await service.clients(labOwner, { page: 1, pageSize: 50, view: "owing" });
    for (const row of list.clients) {
      const owes = money(live.filter((bill) => bill.clientId === row.id).reduce((total, bill) => total + bill.balance, 0));
      assert.equal("owes" in row && row.owes, owes);
      assert.equal((await service.client(labOwner, row.id)).money?.owes, owes);
    }
    assert.ok(list.clients.length > 0 && list.clients.every((row) => !("orderKey" in row)));

    // Orders and deliveries.
    const orders = await service.searchCases(labOwner, { view: "all", page: 1, pageSize: 10 });
    const next = await service.searchCases(labOwner, { view: "all", page: 2, pageSize: 10 });
    assert.ok(orders.total > 10);
    assert.equal(new Set([...orders.cases, ...next.cases].map((row) => row.id)).size, orders.cases.length + next.cases.length);
    const whole = await service.deliveries(labOwner);
    const send = await service.deliveries(labOwner, { page: 1, pageSize: 5, view: "send" });
    assert.equal("total" in send && send.total, whole.toSend.length);
    await assert.rejects(service.labInvoices(clinicOwner, { page: 1 }), { statusCode: 403 });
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
    assert.ok(challan.pdf.length > 1000 && /^[A-Za-z0-9-]+-challan-/.test(challan.fileName) && challan.fileName.endsWith(`${sent.challanId}.pdf`), "named after the clinic");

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
    assert.equal(board.setup.some((step) => step.key === "prices"), false, "a price can be typed on the bill, so a price list is not a first step");
    assert.equal(board.setup.find((step) => step.key === "qr")?.done, true);
    assert.equal(board.setup.some((step) => step.key === "whatsapp"), false, "a lab works without its own WhatsApp number");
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

  test("materials list and the lab's own invoice details (colour, tagline, bank, terms); the layout is the same for every lab", async () => {
    const owner = await signIn("riya@dentalart.test", "Lab@2026pass");
    const tech = await signIn("tech@dentalart.test", "Lab@2026pass");
    const start = await service.profile(owner);
    assert.ok(start.materials.includes("Zirconia"), "common materials to start with");
    const saved = await service.saveMaterials(owner, ["Zirconia", " zirconia ", "Lava  Plus", ""]);
    assert.deepEqual(saved.materials, ["Zirconia", "Lava Plus"], "trimmed, no repeats or blanks");
    assert.deepEqual((await service.profile(tech)).materials, ["Zirconia", "Lava Plus"], "staff see materials for cases");
    await assert.rejects(service.saveMaterials(tech, ["Wax"]), { statusCode: 403 });

    const styled = await service.saveInvoiceStyle(owner, { accent: "#7C3AED", layout: "center", tagline: "Crowns · Bridges", bankDetails: " HDFC \n A/c 123 ", terms: "Pay in 15 days", signatory: "Riya" });
    assert.equal(styled.invoice.accent, "#1d4d3f", "only `color` sets the colour");
    assert.equal(styled.invoice.layout, "left");
    await collection<{ _id: string }>("dental_lab_profiles").updateOne({ _id: labId }, { $set: { "invoice.accent": "#7c3aed", "invoice.layout": "center" } });
    const old = (await service.profile(owner)).invoice;
    assert.deepEqual([old.accent, old.layout, old.tagline], ["#1d4d3f", "left", "Crowns · Bridges"], "one saved before prints the same look, with its details");
    const coloured = await service.saveInvoiceStyle(owner, { color: " #1D4ED8 " });
    assert.deepEqual([coloured.invoice.color, coloured.invoice.accent], ["#1d4ed8", "#1d4ed8"], "the lab's own colour prints");
    assert.equal((await service.saveInvoiceStyle(owner, { signatory: "Riya" })).invoice.accent, "#1d4ed8", "saving something else keeps it");
    await assert.rejects(service.saveInvoiceStyle(owner, { color: "#ffee00" }), /darker/, "white words could not be read on it");
    await assert.rejects(service.saveInvoiceStyle(owner, { color: "blue" }), /colour/);
    assert.equal((await service.saveInvoiceStyle(owner, { color: null })).invoice.accent, "#1d4d3f", "back to the usual colour");
    assert.equal(styled.invoice.bankDetails, "HDFC\nA/c 123");
    await assert.rejects(service.saveInvoiceStyle(tech, { layout: "left" }), { statusCode: 403 });
    const lined = await service.saveInvoiceStyle(owner, { details: [{ label: " WhatsApp ", value: " 98765 43210 " }, { label: "", value: "Closed on Sunday" }, { label: "Website", value: " " }] });
    assert.deepEqual(lined.invoice.details, [{ label: "WhatsApp", value: "98765 43210" }, { label: "", value: "Closed on Sunday" }], "trimmed, and lines with nothing to print are left out");
    assert.equal(lined.invoice.signatory, "Riya", "the rest of the design stays");
    assert.equal((await service.saveInvoiceStyle(owner, { signatory: "Riya P" })).invoice.details.length, 2, "saving something else keeps the lines");

    const sample = await service.invoicePreview(owner, { signatory: "Someone else" });
    assert.equal(sample.pdf.subarray(0, 4).toString(), "%PDF");
    assert.equal((await service.profile(owner)).invoice.signatory, "Riya P", "a preview does not save");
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

  test("the home of a lab that only makes bills: who to ask, who is not billed yet, and what came in", async () => {
    const owner = await signIn("riya@dentalart.test", "Lab@2026pass");
    const today = getClinicToday("Asia/Kolkata");
    const lastMonth = new Date(Date.UTC(Number(today.slice(0, 4)), Number(today.slice(5, 7)) - 2, 10)).toISOString().slice(0, 10);
    const client = await service.addClient(owner, { name: "Home Bills Clinic", phone: "9800000055" });
    const start = (await service.dashboard(owner)).bills!;
    const bill = await service.createInvoice(owner, { clientId: client.id, caseIds: [], extraItems: [{ service: "Crown", units: 1, rate: 5000 }], invoiceDate: lastMonth, dueDate: lastMonth, send: true });
    const home = (await service.dashboard(owner)).bills!;
    assert.equal(home.unpaid.amount, start.unpaid.amount + 5000);
    assert.ok(home.toBill.clinics.some((row) => row.clientId === client.id), "billed last month, not yet this month");
    assert.equal(home.months.length, 6);
    assert.equal(home.months[4]!.billed, start.months[4]!.billed + 5000);
    assert.equal(home.owes.reduce((sum, row) => sum + row.amount, 0) <= home.unpaid.amount, true);
    assert.deepEqual([...home.collect].sort((a, b) => b.lateDays - a.lateDays).map((row) => row.lateDays), home.collect.map((row) => row.lateDays), "the latest first");

    await service.labRecordPayment(owner, bill.id, { key: "home-pay", amount: 2000, mode: "upi", ref: null, date: today });
    const paid = (await service.dashboard(owner)).bills!;
    assert.equal(paid.collectedToday, start.collectedToday + 2000);
    assert.equal(paid.unpaid.amount, start.unpaid.amount + 3000);

    // The morning email of such a lab is about money, once a day.
    await service.saveTrackOrders(owner, false);
    await service.saveAutomation(owner, { dailyDigest: true });
    const morning = new Date(`${today}T05:30:00Z`);
    assert.equal((await service.runLabAutomations(morning)).digests, 1);
    assert.equal((await service.runLabAutomations(morning)).digests, 0);
    await service.saveAutomation(owner, { dailyDigest: false });
    await service.saveTrackOrders(owner, true);

    // A deleted bill's waiting WhatsApp message does not go; another bill's does.
    const put = (id: string, no: string) => collection("messages").insertOne({ _id: id, clinicId: labId, appointmentId: null, direction: "out", status: "queued", template: "dental_lab_invoice", templateParams: ["x", no], attempts: 0, createdAt: new Date().toISOString() } as never);
    await put("bill-gone", bill.invoiceNo);
    await put("bill-stays", "LAB-OTHER-1");
    await service.removeInvoice(owner, bill.id, true);
    const status = async (id: string) => (await collection<{ status: string }>("messages").findOne({ _id: id } as never))?.status;
    assert.deepEqual([await status("bill-gone"), await status("bill-stays")], ["failed", "queued"]);
  });

  test("a suspended lab's order link stops at once, its bills stay readable; closed, those stop too; opened again, all work", async () => {
    const owner = await signIn("riya@dentalart.test", "Lab@2026pass");
    await service.saveTrackOrders(owner, true);
    const client = await service.addClient(owner, { name: "Link Clinic" });
    const key = (await service.orderLink(owner, client.id)).url.split("/order/")[1]!;
    const bill = await service.createInvoice(owner, { clientId: client.id, caseIds: [], extraItems: [{ service: "Crown", units: 1, rate: 500 }], send: true });
    const link = signDentalInvoiceToken(bill.id, SECRET);
    const set = (patch: Record<string, unknown>) => collection("clinics").updateOne({ _id: labId } as never, { $set: patch } as never);
    assert.ok(await service.publicOrderForm(key));
    assert.ok(await service.publicInvoicePdf(link));
    await set({ status: "suspended" });
    assert.equal(await service.publicOrderForm(key), null);
    assert.ok(await service.publicInvoicePdf(link));
    await set({ status: "inactive", deletedAt: new Date().toISOString() });
    assert.equal(await service.publicInvoicePdf(link), null);
    await set({ status: "active", deletedAt: null });
    assert.ok(await service.publicOrderForm(key));
    assert.ok(await service.publicInvoicePdf(link));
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
