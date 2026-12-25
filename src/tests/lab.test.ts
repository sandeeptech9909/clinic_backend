import assert from "node:assert/strict";
import { after, before, describe, test } from "node:test";
import { closeDatabase, collection, openDatabase, seedIfEmpty } from "../db/database.ts";
import { addDays, kolkataToday } from "../lib/dates.ts";
import { findClinicBySlug, updateClinic } from "../repositories/clinic.repository.ts";
import { findAppointment } from "../repositories/appointment.repository.ts";
import { createAuthService } from "../services/clinic/auth.service.ts";
import { createBookingService } from "../services/clinic/booking.service.ts";
import { createAdminLabService } from "../services/admin/admin-lab.service.ts";
import { createLabService } from "../services/lab/lab.service.ts";
import { findStaffByEmail } from "../repositories/staff.repository.ts";
import { createStaffService } from "../services/clinic/staff.service.ts";
import { createPublicBookingService } from "../services/public/public-booking.service.ts";
import { createNotificationService } from "../services/whatsapp/notification.service.ts";
import type { WhatsAppProvider } from "../whatsapp/provider.ts";
import { templatesForKind } from "../whatsapp/template-catalog.ts";

describe("labs: tests, home collection, samples and private reports", () => {
  const provider: WhatsAppProvider = { async send() { return { id: `mock_${crypto.randomUUID()}` }; } };
  const notifications = createNotificationService(provider, "https://clinicturn.com", { enqueue: async () => undefined });
  const booking = createBookingService(notifications);
  const lab = createLabService(notifications, "test-secret-test-secret-test-secret", "https://api.test");
  const page = createPublicBookingService(booking, notifications, lab);
  const auth = createAuthService("test-secret-test-secret-test-secret");
  const today = kolkataToday();
  let clinicId = "";
  let owner: Awaited<ReturnType<typeof auth.requireStaff>>;
  const messages = (to: string, template: string) => collection<{ templateParams: string[] }>("messages").find({ to, template } as never).toArray();

  before(async () => {
    await openDatabase({ ephemeral: true });
    await seedIfEmpty();
    clinicId = (await findClinicBySlug("city-clinic"))!.id;
    // Turn the demo clinic into a lab open 7 am to 8 pm every day, with no doctors.
    await collection("clinics").updateOne({ _id: clinicId } as never, { $set: { kind: "lab" } } as never);
    await collection("doctors").updateMany({ clinicId } as never, { $set: { isActive: false } } as never);
    await updateClinic(clinicId, {
      clinicHoursConfigured: true,
      clinicWeeklyHours: [0, 1, 2, 3, 4, 5, 6].map((weekday) => ({ weekday, closed: false, open24Hours: false, shifts: [{ openTime: "07:00", closeTime: "20:00" }] })),
    });
    await lab.ensureCounters(clinicId);
    owner = await auth.requireStaff(`Bearer ${(await auth.login("owner@cityclinic.test", "owner12345")).token}`);
  });
  after(async () => closeDatabase());

  test("a lab gets a lab-visit and a home-collection counter, once", async () => {
    await lab.ensureCounters(clinicId);
    const counters = await collection<{ labCounter?: string }>("doctors").find({ clinicId, labCounter: { $ne: null } } as never).toArray();
    assert.deepEqual(counters.map((row) => row.labCounter).sort(), ["home", "visit"]);
    assert.equal((await auth.settings(owner)).clinic?.kind, "lab");
  });

  test("tests, a home booking with fasting, the sample, and a report only the patient can open", async () => {
    const cbc = await lab.addTest(owner, { name: "CBC", price: 300, sampleType: "blood", fastingHours: 0, reportTime: "Same day 6 pm", homeCollection: true });
    const sugar = await lab.addTest(owner, { name: "Fasting sugar", price: 150, sampleType: "blood", fastingHours: 10, reportTime: "Same day", homeCollection: true });
    const mri = await lab.addTest(owner, { name: "MRI brain", price: 6000, sampleType: "other", fastingHours: 0, reportTime: "Next day", homeCollection: false });
    await assert.rejects(lab.addTest(owner, { name: "cbc", price: 300, sampleType: "blood", fastingHours: 0, reportTime: "", homeCollection: true }), { statusCode: 409 });

    const info = await page.info("city-clinic");
    assert.equal(info.kind, "lab");
    assert.equal(info.tests.length, 3);
    const home = info.doctors.find((row) => row.labCounter === "home")!;
    const visit = info.doctors.find((row) => row.labCounter === "visit")!;
    assert.ok(home && visit, "only the two counters are offered");

    const day = addDays(today, 1);
    const { slots } = await page.slots("city-clinic", home.id, day);
    assert.ok(slots.length >= 10, "hour-long home collection windows");
    const base = { visitDate: day, firstName: "Lab", lastName: "Patient", phone: "9876512345", age: 45, consent: true as const };
    const address = { line: "12 MG Road, Navrangpura", pincode: "380009", landmark: "Near the bank" };

    await assert.rejects(page.book("city-clinic", { ...base, doctorId: home.id, collection: "home", tests: [mri.id], address }), /must be done at the lab/);
    await assert.rejects(page.book("city-clinic", { ...base, doctorId: home.id, collection: "home", tests: [cbc.id], address: null }), /home address/);
    await assert.rejects(page.book("city-clinic", { ...base, doctorId: visit.id, collection: "home", tests: [cbc.id], address }), /home collection time/);
    await assert.rejects(page.book("city-clinic", { ...base, doctorId: home.id, collection: "home", tests: [], address }), /at least one test/);

    const booked = await page.book("city-clinic", { ...base, doctorId: home.id, collection: "home", tests: [cbc.id, sugar.id], address, timeSlot: slots.find((row) => row.free)!.slot });
    assert.deepEqual(booked.lab, { total: 450, homeCharge: 0, tests: ["CBC", "Fasting sugar"], collection: "home", fastingHours: 10 });
    const confirmation = (await messages("+919876512345", "lab_booked"))[0];
    assert.ok(confirmation, "the lab confirmation goes out on WhatsApp");
    assert.match(confirmation!.templateParams.join(" | "), /Home collection · 12 MG Road[\s\S]*₹450[\s\S]*Fast for 10 hours/);
    assert.equal((await messages("+919876512345", "visit_booked")).length, 0, "no doctor-style confirmation as well");

    const list = await lab.visits(owner, day);
    const row = list.find((item) => item.patientName === "Lab Patient")!;
    assert.equal(row.lab.collection, "home");
    assert.equal(row.total, 450);
    assert.equal(row.lab.sampleStatus, "booked");

    await lab.setSampleStatus(owner, row.id, "collected");
    assert.equal((await findAppointment(clinicId, row.id))?.status, "done");
    assert.equal((await messages("+919876512345", "lab_sample_collected")).length, 1);

    await assert.rejects(lab.uploadReport(owner, row.id, { fileName: "x.pdf", data: Buffer.from("not a pdf").toString("base64") }), /PDF/);
    const pdf = Buffer.from("%PDF-1.4\n% test report\n");
    await lab.uploadReport(owner, row.id, { fileName: "Lab Patient CBC.pdf", data: pdf.toString("base64") });
    const ready = (await messages("+919876512345", "lab_report_ready"))[0]!;
    const link = ready.templateParams[3]!;
    assert.match(link, /^https:\/\/api\.test\/public\/lab-report\?t=/);
    const token = new URL(link).searchParams.get("t")!;
    const report = await lab.reportByToken(token);
    assert.equal(report?.status, "ok");
    assert.equal(report?.status === "ok" ? report.report.data.toString() : "", pdf.toString());
    assert.equal(await lab.reportByToken(`${token.slice(0, -2)}xx`), null, "a changed link opens nothing");
    assert.equal((await lab.visits(owner, day)).find((item) => item.id === row.id)?.lab.sampleStatus, "ready");

    await lab.saveSettings(owner, { homeCharge: 0, freeAbove: null, blockReportUntilPaid: true });
    const gated = await lab.reportByToken(token);
    assert.equal(gated?.status, "unpaid");
    assert.ok(gated?.status === "unpaid" && gated.amountDue > 0);
    await lab.markPaid(owner, row.id, "cash");
    const unlocked = await lab.reportByToken(token);
    assert.equal(unlocked?.status, "ok");
    await lab.saveSettings(owner, { homeCharge: 0, freeAbove: null, blockReportUntilPaid: false });
  });

  test("results are typed into a ready format, checked once, sent, and corrected behind the same link", async () => {
    const cbc = (await lab.tests(owner)).find((row) => row.name === "CBC")!;
    const odd = await lab.addTest(owner, { name: "Zinc special", price: 100, sampleType: "blood", fastingHours: 0, reportTime: "Same day", homeCollection: true });
    const pack = await lab.addTest(owner, { name: "Mini checkup", price: 350, sampleType: "blood", fastingHours: 0, reportTime: "Same day", homeCollection: true, includes: [cbc.id, odd.id] });
    const counter = (await page.info("city-clinic")).doctors.find((row) => row.labCounter === "visit")!;
    const day = addDays(today, 3);
    const { slots } = await page.slots("city-clinic", counter.id, day);
    await page.book("city-clinic", { doctorId: counter.id, visitDate: day, firstName: "Result", lastName: "Lady", phone: "9876512377", age: 34, gender: "female", collection: "lab", tests: [pack.id], timeSlot: slots[0]!.slot, consent: true });
    const visit = async () => (await lab.visits(owner, day)).find((row) => row.patientName === "Result Lady")!;
    const { id } = await visit();

    const sheet = await lab.results(owner, id);
    assert.deepEqual(sheet.sections.map((row) => row.title), ["CBC", "Zinc special"], "a package opens into its tests");
    const hb = sheet.sections[0]!.lines[0]!;
    assert.deepEqual([hb.name, hb.low, hb.high], ["Haemoglobin", 12, 15], "the women's range");
    assert.deepEqual(sheet.sections[1]!.lines.map((row) => row.name), ["Zinc special"], "an unknown test still has a row");

    await assert.rejects(lab.previewResults(owner, id), /at least one result/);
    hb.value = "11.2";
    const sections = sheet.sections.map(({ rangesChecked: _checked, ...rest }) => rest);
    await assert.rejects(lab.saveResults(owner, id, { sections: [{ ...sections[0]!, lines: [{ ...hb, low: 15, high: 12 }] }] }), /lower limit/);
    await lab.saveResults(owner, id, { sections });
    assert.equal((await lab.previewResults(owner, id)).pdf.subarray(0, 5).toString(), "%PDF-");
    assert.equal((await visit()).lab.sampleStatus, "booked", "a draft or a preview sends nothing");
    assert.equal((await messages("+919876512377", "lab_report_ready")).length, 0);
    await assert.rejects(lab.sendResults(owner, id, { rangesChecked: true }), /sample as taken/);
    await lab.setSampleStatus(owner, id, "collected");
    await assert.rejects(lab.sendResults(owner, id, { rangesChecked: false }), /ranges of CBC/);
    await lab.sendResults(owner, id, { rangesChecked: true });
    assert.equal((await visit()).lab.sampleStatus, "ready");
    const link = (await messages("+919876512377", "lab_report_ready"))[0]!.templateParams[3]!;
    const token = new URL(link).searchParams.get("t")!;
    const first = await lab.reportByToken(token);

    // Correcting: the typed values are still there, nothing is asked again, and the old link shows the new report.
    const again = await lab.results(owner, id);
    assert.equal(again.sections[0]!.lines[0]!.value, "11.2");
    assert.equal(again.sections[0]!.rangesChecked, true);
    again.sections[0]!.lines[0]!.value = "12.2";
    await lab.saveResults(owner, id, { sections: again.sections });
    await lab.sendResults(owner, id, { rangesChecked: false });
    assert.equal((await messages("+919876512377", "lab_report_ready")).length, 2);
    const second = await lab.reportByToken(token);
    assert.ok(first?.status === "ok" && second?.status === "ok" && first.report.id !== second.report.id);
  });

  test("a lab changes a test's format and its report design; reception cannot change the design", async () => {
    const cbc = (await lab.tests(owner)).find((row) => row.name === "CBC")!;
    const format = await lab.reportFormat(owner, cbc.id);
    await lab.saveReportFormat(owner, cbc.id, [{ ...format.lines[0]!, low: 12.5 }]);
    await lab.updateTest(owner, cbc.id, { ...cbc, reportTime: "Same day, 7 pm" });
    assert.deepEqual((await lab.reportFormat(owner, cbc.id)).lines.map((row) => [row.name, row.low]), [["Haemoglobin", 12.5]], "editing the test keeps its format");
    await assert.rejects(lab.saveReportFormat(owner, cbc.id, []), /at least one row/);

    const design = { accent: "#1d4ed8", tagline: "Pathology", rangeBar: false, showMethod: true, headerLines: ["Reg. 123"], footerNote: null, signatories: [{ name: "Dr. A", role: "MD Pathology" }] };
    await lab.saveReportDesign(owner, design);
    assert.deepEqual(await lab.reportDesign(owner), design);
    assert.equal((await lab.previewDesign(owner, design)).subarray(0, 5).toString(), "%PDF-");
    await assert.rejects(lab.saveReportDesign(owner, { ...design, accent: "#ffee00" }), /darker/);
    await assert.rejects(lab.saveReportDesign({ ...owner, role: "receptionist" }, design), { statusCode: 403 });
  });

  test("a collector is sent for a home visit and the patient is told; Starter labs collect at home too", async () => {
    await updateClinic(clinicId, { plan: "pro" });
    const tests = await lab.tests(owner);
    const cbc = tests.find((row) => row.name === "CBC")!;
    const info = await page.info("city-clinic");
    const home = info.doctors.find((row) => row.labCounter === "home")!;
    const day = addDays(today, 2);
    const { slots } = await page.slots("city-clinic", home.id, day);
    await page.book("city-clinic", { doctorId: home.id, visitDate: day, firstName: "Home", lastName: "Visit", phone: "9876512399", age: 50, collection: "home", tests: [cbc.id], address: { line: "4 Ashram Road, Usmanpura", pincode: "380013" }, timeSlot: slots[0]!.slot, consent: true });
    const visit = (await lab.visits(owner, day)).find((row) => row.patientName === "Home Visit")!;

    await assert.rejects(lab.onTheWay(owner, visit.id), /who is going/);
    const team = await lab.team(owner);
    assert.ok(team.some((row) => row.id === owner.id));
    await assert.rejects(lab.assign(owner, visit.id, "someone-else"), { statusCode: 404 });
    const assigned = await lab.assign(owner, visit.id, owner.id);
    assert.equal(assigned.assignedTo?.staffId, owner.id);
    await lab.onTheWay(owner, visit.id);
    assert.equal((await lab.onTheWay(owner, visit.id)).alreadySent, true, "a second tap does not message again");
    const sent = await collection<{ templateParams: string[] }>("messages").find({ to: "+919876512399", template: "lab_collector_on_way" } as never).toArray();
    assert.equal(sent.length, 1);
    assert.equal((await lab.visits(owner, day)).find((row) => row.id === visit.id)?.lab.assignedTo?.staffId, owner.id);

    // Starter: a small lab collects at home too (one collector seat).
    await updateClinic(clinicId, { plan: "starter" });
    try {
      const starter = await page.info("city-clinic");
      assert.equal(starter.doctors.some((row) => row.labCounter === "home"), true);
    } finally {
      await updateClinic(clinicId, { plan: "pro" });
    }
  });

  test("admin sees one lab's samples, tests and logins, only for a pathology lab", async () => {
    const adminLab = createAdminLabService();
    const superadmin = (await findStaffByEmail("admin@clinicqueue.test"))!;
    const before = await adminLab.overview(superadmin, clinicId);
    const row = await collection<{ _id: string; visitDate: string; lab: unknown }>("appointments").findOne({ clinicId, "lab.collection": "home" } as never);
    assert.ok(row);
    // Today's copy of a home visit: collected, its report not sent, not paid.
    await collection("appointments").insertOne({
      ...row, _id: "admin-overview-visit", caseId: "C-ADMIN-OVERVIEW", visitDate: today, tokenNo: 9901, status: "done", deletedAt: null, rescheduledToDate: null, paymentStatus: "pending",
      lab: { ...(row.lab as object), sampleStatus: "collected", total: 450 },
    } as never);
    const now = await adminLab.overview(superadmin, clinicId);
    assert.equal(now.today.visits, before.today.visits + 1);
    assert.equal(now.today.home, before.today.home + 1);
    assert.equal(now.today.collected, before.today.collected + 1);
    assert.equal(now.reportsPending, before.reportsPending + 1);
    assert.equal(now.month.unpaid, before.month.unpaid + 450);
    assert.equal(now.tests.single, (await lab.tests(owner)).filter((item) => item.active && item.includes.length === 0).length);
    assert.doesNotMatch(JSON.stringify(now), /patient/i);
    await collection("appointments").deleteOne({ _id: "admin-overview-visit" } as never);

    await assert.rejects(adminLab.overview(owner, clinicId), { statusCode: 403 });
    await assert.rejects(adminLab.overview(superadmin, "no-such-lab"), { statusCode: 404 });
  });

  test("packages, the home charge, a discount and the referring doctor", async () => {
    await updateClinic(clinicId, { plan: "pro" });
    const all = await lab.tests(owner);
    const cbc = all.find((row) => row.name === "CBC")!;
    const sugar = all.find((row) => row.name === "Fasting sugar")!;
    const mri = all.find((row) => row.name === "MRI brain")!;
    await assert.rejects(lab.addTest(owner, { name: "Tiny", price: 100, sampleType: "blood", fastingHours: 0, reportTime: "", homeCollection: true, includes: [cbc.id] }), /at least 2/);
    const pack = await lab.addTest(owner, { name: "Basic checkup", price: 399, sampleType: "other", fastingHours: 0, reportTime: "Same day", homeCollection: true, includes: [cbc.id, sugar.id] });
    assert.equal(pack.fastingHours, 10, "the longest fast inside");
    assert.equal(pack.sampleType, "blood");
    await assert.rejects(lab.addTest(owner, { name: "Big", price: 900, sampleType: "other", fastingHours: 0, reportTime: "", homeCollection: true, includes: [pack.id, mri.id] }), /another package/);
    const withMri = await lab.addTest(owner, { name: "Scan pack", price: 6100, sampleType: "other", fastingHours: 0, reportTime: "", homeCollection: true, includes: [cbc.id, mri.id] });
    assert.equal(withMri.homeCollection, false, "an MRI cannot be done at home");

    const info = await page.info("city-clinic");
    const shown = info.tests.find((row) => row.id === pack.id)!;
    assert.equal(info.tests[0]!.includes.length > 0, true, "packages come first");
    assert.equal(shown.saves, 51);
    assert.deepEqual(shown.includes.map((row) => row.name), ["CBC", "Fasting sugar"]);

    await lab.saveSettings(owner, { homeCharge: 100, freeAbove: 1000 });
    assert.deepEqual(info.homeCollection, { homeCharge: 0, freeAbove: null });
    const home = info.doctors.find((row) => row.labCounter === "home")!;
    const day = addDays(today, 3);
    const { slots } = await page.slots("city-clinic", home.id, day);
    const base = { doctorId: home.id, visitDate: day, age: 40, collection: "home" as const, address: { line: "7 Law Garden, Ellisbridge", pincode: "380006" }, consent: true as const };
    await assert.rejects(page.book("city-clinic", { ...base, firstName: "Twice", lastName: "Paid", phone: "9876512301", tests: [pack.id, cbc.id] }), /CBC is already in Basic checkup/);
    const booked = await page.book("city-clinic", { ...base, firstName: "Pack", lastName: "Patient", phone: "9876512302", tests: [pack.id], timeSlot: slots[1]!.slot, referredBy: "Dr. Mehta" });
    assert.equal(booked.lab?.total, 499, "399 + the ₹100 home charge");
    const visit = (await lab.visits(owner, day)).find((row) => row.patientName === "Pack Patient")!;
    assert.deepEqual(visit.lab.tests[0]!.includes, ["CBC", "Fasting sugar"]);
    assert.equal(visit.lab.homeCharge, 100);
    assert.equal(visit.lab.referredBy?.name, "Dr. Mehta");

    await assert.rejects(lab.discount(owner, visit.id, { amount: 50, reason: "" }), /why/);
    await assert.rejects(lab.discount(owner, visit.id, { amount: 600, reason: "Too much" }), /₹0 to ₹499/);
    assert.equal((await lab.discount(owner, visit.id, { amount: 49, reason: "Senior citizen" })).total, 450);
    assert.equal((await findAppointment(clinicId, visit.id))?.consultationFee, 450, "the fee follows the total");

    // A second patient from the same doctor, written another way.
    const big = await page.book("city-clinic", { ...base, firstName: "Big", lastName: "Order", phone: "9876512303", tests: [pack.id, all.find((row) => row.name === "Thyroid")?.id ?? sugar.id].filter((id) => id !== sugar.id), timeSlot: slots[2]!.slot, referredBy: "dr mehta" });
    assert.ok(big.lab);
    await lab.setReferral(owner, (await lab.visits(owner, day)).find((row) => row.patientName === "Big Order")!.id, { name: "Dr. Mehta", phone: "98765 43210" });
    const refs = await lab.referrals(owner, day.slice(0, 7));
    const mehta = refs.doctors.find((row) => /mehta/i.test(row.name))!;
    assert.equal(mehta.patients, 2, "Dr. Mehta and dr mehta are one doctor");
    assert.equal(mehta.phone, "+919876543210");

    await lab.markPaid(owner, visit.id, "cash");
    await assert.rejects(lab.discount(owner, visit.id, { amount: 10, reason: "Late" }), /already paid/);
    await lab.saveSettings(owner, { homeCharge: 0, freeAbove: null });
  });

  test("a collector login sees only its own home visits; the desk sees where everyone is", async () => {
    await updateClinic(clinicId, { plan: "pro" });
    const staffService = createStaffService();
    const made = await staffService.createReceptionist(owner, { name: "Ravi Kumar", email: "ravi.collector@example.com", password: "Collect@2026x", role: "collector" });
    assert.equal(made.role, "collector");
    const ravi = await auth.requireStaff(`Bearer ${(await auth.login("ravi.collector@example.com", "Collect@2026x")).token}`);
    assert.equal(ravi.role, "collector");
    for (const [index, email] of ["c2@example.com", "c3@example.com"].entries()) {
      await staffService.createReceptionist(owner, { name: `Collector ${index + 2}`, email, password: "Collect@2026x", role: "collector" });
    }
    await assert.rejects(staffService.createReceptionist(owner, { name: "Fourth", email: "c4@example.com", password: "Collect@2026x", role: "collector" }), /3 collector logins/);

    const cbc = (await lab.tests(owner)).find((row) => row.name === "CBC")!;
    const home = (await page.info("city-clinic")).doctors.find((row) => row.labCounter === "home")!;
    const day = addDays(today, 4);
    const { slots } = await page.slots("city-clinic", home.id, day);
    const base = { doctorId: home.id, visitDate: day, age: 33, collection: "home" as const, tests: [cbc.id], address: { line: "21 Satellite Road, Jodhpur", pincode: "380015" }, consent: true as const };
    await page.book("city-clinic", { ...base, firstName: "Mine", lastName: "Visit", phone: "9876512311", timeSlot: slots[3]!.slot });
    await page.book("city-clinic", { ...base, firstName: "Other", lastName: "Visit", phone: "9876512312", timeSlot: slots[4]!.slot });
    const visits = await lab.visits(owner, day);
    const mine = visits.find((row) => row.patientName === "Mine Visit")!;
    const other = visits.find((row) => row.patientName === "Other Visit")!;
    assert.ok((await lab.team(owner)).some((row) => row.id === ravi.id), "collectors can be sent");
    await lab.assign(owner, mine.id, ravi.id);

    // The collector reaches its own visit only, and never the lab desk.
    await assert.rejects(lab.visits(ravi, day), { statusCode: 403 });
    await assert.rejects(lab.tests(ravi), { statusCode: 403 });
    await assert.rejects(lab.assign(ravi, other.id, ravi.id), { statusCode: 403 });
    const own = await lab.myVisits(ravi, day);
    assert.deepEqual(own.map((row) => row.patientName), ["Mine Visit"]);
    assert.equal(own[0]!.phone, "+919876512311", "the full number to call");
    await assert.rejects(lab.onTheWay(ravi, other.id), { statusCode: 404 });
    await assert.rejects(lab.markPaid(ravi, other.id, "cash"), { statusCode: 404 });
    await assert.rejects(lab.markPaid(ravi, mine.id, "card"), /cash or UPI/);
    await assert.rejects(lab.setSampleStatus(ravi, mine.id, "processing"), { statusCode: 403 });

    let field = await lab.field(owner, day);
    const status = () => field.people.find((row) => row.staffId === ravi.id)!;
    assert.equal(status().state, "at_lab");
    assert.equal(field.unassigned, 1);
    await lab.onTheWay(ravi, mine.id);
    field = await lab.field(owner, day);
    assert.equal(status().state, "on_the_way");
    assert.equal(status().current?.patientName, "Mine Visit");
    await lab.reached(ravi, mine.id);
    field = await lab.field(owner, day);
    assert.equal(status().state, "at_patient");
    await lab.markPaid(ravi, mine.id, "cash");
    await lab.setSampleStatus(ravi, mine.id, "collected");
    field = await lab.field(owner, day);
    assert.equal(status().state, "returning");
    assert.equal(status().samplesWithThem, 1);
    assert.equal(status().cashWithThem, 300);

    // Reception (or the collector) takes the samples and cash in at the lab.
    assert.deepEqual(await lab.handover(owner, day, ravi.id), { ok: true, samples: 1, cash: 300 });
    field = await lab.field(owner, day);
    assert.equal(status().state, "at_lab");
    assert.equal(status().cashWithThem, 0);
    assert.equal(status().collected, 1);

    // On Starter (1 collector seat) with three collector logins, collectors cannot sign in until fixed.
    await updateClinic(clinicId, { plan: "starter" });
    try {
      await assert.rejects(auth.login("ravi.collector@example.com", "Collect@2026x"), /includes 1 collector login/);
    } finally {
      await updateClinic(clinicId, { plan: "pro" });
    }
  });

  test("a lab visit moved to another day keeps its tests, address and price", async () => {
    await updateClinic(clinicId, { plan: "pro" });
    const cbc = (await lab.tests(owner)).find((row) => row.name === "CBC")!;
    const home = (await page.info("city-clinic")).doctors.find((row) => row.labCounter === "home")!;
    const day = addDays(today, 6);
    const { slots } = await page.slots("city-clinic", home.id, day);
    await page.book("city-clinic", { doctorId: home.id, visitDate: day, firstName: "Move", lastName: "Lab", phone: "9876512377", age: 52, collection: "home", tests: [cbc.id], address: { line: "9 Vastrapur Lake Road", pincode: "380015" }, timeSlot: slots[0]!.slot, consent: true });
    const visit = (await lab.visits(owner, day)).find((row) => row.patientName === "Move Lab")!;
    await lab.assign(owner, visit.id, owner.id);
    const newId = await booking.reschedule(clinicId, visit.id, addDays(day, 1));
    const moved = (await lab.visits(owner, addDays(day, 1))).find((row) => row.id === newId)!;
    assert.deepEqual(moved.lab.tests.map((row) => row.name), ["CBC"]);
    assert.equal(moved.lab.address?.pincode, "380015");
    assert.equal(moved.total, 300);
    assert.equal(moved.lab.assignedTo, null, "the collector is chosen again for the new day");
  });

  test("a lab's patient hears the lab: cancel in the lab's words, and a review request after the report", async () => {
    await updateClinic(clinicId, { plan: "pro", googleReviewUrl: "https://g.page/r/city-lab/review" });
    const cbc = (await lab.tests(owner)).find((row) => row.name === "CBC")!;
    const visitCounter = (await page.info("city-clinic")).doctors.find((row) => row.labCounter === "visit")!;
    const day = addDays(today, 7);
    const book = (first: string, phone: string) =>
      page.book("city-clinic", { doctorId: visitCounter.id, visitDate: day, firstName: first, lastName: "Lab", phone, age: 30, collection: "lab", tests: [cbc.id], consent: true });
    await book("Cancel", "9876512501");
    await book("Review", "9876512502");
    const visits = await lab.visits(owner, day);
    const cancelled = visits.find((row) => row.patientName === "Cancel Lab")!;
    await booking.cancel(clinicId, cancelled.id, undefined, { notifyPatient: true });
    const cancelMessage = (await messages("+919876512501", "lab_cancelled"))[0];
    assert.ok(cancelMessage, "lab_cancelled went out");
    assert.equal(cancelMessage!.templateParams[1], (await findClinicBySlug("city-clinic"))!.name, "the lab's name, not a counter");
    assert.equal((await messages("+919876512501", "booking_cancelled")).length, 0);

    const reviewed = visits.find((row) => row.patientName === "Review Lab")!;
    await lab.uploadReport(owner, reviewed.id, { fileName: "r.pdf", data: Buffer.from("%PDF-1.4 report").toString("base64") });
    const review = (await messages("+919876512502", "lab_review"))[0];
    assert.ok(review, "a review request after the report");
    assert.match(review!.templateParams.join(" | "), /Review \| .* \| https:\/\/g\.page/);
    assert.equal((await messages("+919876512502", "nps_feedback")).length, 0);
  });

  test("a lab's own WhatsApp gets the lab templates, a clinic's never does", () => {
    const labNames = templatesForKind("lab").map((row) => row.name);
    const clinicNames = templatesForKind("clinic").map((row) => row.name);
    for (const name of ["lab_booked", "lab_collector_on_way", "lab_sample_collected", "lab_report_ready", "lab_reminder_today", "lab_reminder_tomorrow", "lab_cancelled", "lab_missed", "lab_review", "booking_otp"]) {
      assert.ok(labNames.includes(name), name);
    }
    // A lab sends its own versions: never "your visit with Dr. Lab visit".
    for (const name of ["prescription_summary", "doctor_brief", "chamber_refer", "refill_reminder", "your_turn", "reminder_today", "reminder_tomorrow", "booking_cancelled", "no_show_rebook", "nps_feedback"]) {
      assert.ok(!labNames.includes(name), name);
      assert.ok(clinicNames.includes(name), name);
    }
    assert.ok(!clinicNames.some((name) => name.startsWith("lab_")));
  });

  test("only the lab's owner and reception run the lab desk, and only on a lab", async () => {
    await assert.rejects(lab.tests({ ...owner, role: "doctor" }), { statusCode: 403 });
    await lab.tests({ ...owner, role: "receptionist" });
    await collection("clinics").updateOne({ _id: clinicId } as never, { $set: { kind: "clinic" } } as never);
    try {
      await assert.rejects(lab.tests(owner), /labs on ClinicTurn/);
    } finally {
      await collection("clinics").updateOne({ _id: clinicId } as never, { $set: { kind: "lab" } } as never);
    }
  });

  test("a lab sends its own templates: receipt, payment due, booking and closed day, in a lab's words", async () => {
    const { templatesForKind, templateAudience } = await import("../whatsapp/template-catalog.ts");
    const labNames = templatesForKind("lab").map((row) => row.name);
    for (const clinicOnly of ["visit_booked", "visit_payment_due", "payment_receipt", "leave_notice", "delay_update"]) {
      assert.ok(!labNames.includes(clinicOnly), `${clinicOnly} is a clinic template`);
    }
    for (const twin of ["lab_visit_booked", "lab_payment_due", "lab_payment_receipt", "lab_closed_notice"]) {
      assert.ok(labNames.includes(twin), `${twin} is in the lab set`);
      assert.equal(templateAudience(twin), "lab");
    }
    assert.ok(!templatesForKind("clinic").some((row) => row.name.startsWith("lab_")), "a clinic never sees lab templates");

    const counter = (await collection<{ _id: string; labCounter?: string }>("doctors").find({ clinicId, labCounter: "visit" } as never).toArray())[0]!;
    const phone = "+919811177001";
    const visit = await booking.book({ clinicId, doctorId: counter._id, visitDate: addDays(today, 2), name: "Twin Patient", phone, age: 30, source: "whatsapp", consent: true });
    const clinic = (await findClinicBySlug("city-clinic"))!;
    // Senders name the clinic template; a lab's twin goes out instead.
    const sent = await notifications.queueTemplate({ clinicId, appointmentId: visit, template: "payment_receipt", to: phone, params: ["Twin", "₹300", clinic.name, "4", "https://x.test/r"] });
    assert.ok(sent.id);
    assert.equal((await messages(phone, "lab_payment_receipt")).length, 1);
    assert.equal((await messages(phone, "payment_receipt")).length, 0);
    // The once-only lock covers both names: sending again adds nothing.
    await notifications.queueTemplate({ clinicId, appointmentId: visit, template: "payment_receipt", to: phone, params: ["Twin", "₹300", clinic.name, "4", "https://x.test/r"] });
    assert.equal((await messages(phone, "lab_payment_receipt")).length, 1);
    // A closed day names the lab, not a counter.
    await notifications.queueTemplate({ clinicId, appointmentId: visit, template: "leave_notice", to: phone, params: ["Sample collected at the lab", "23 Nov 2026"] });
    assert.deepEqual((await messages(phone, "lab_closed_notice"))[0]?.templateParams, [clinic.name, "23 Nov 2026"]);
    // A desk booking confirms as a lab booking, with the lab's name where a doctor's would be.
    const booked = await messages(phone, "lab_visit_booked");
    assert.equal(booked.length, 1, "the booking above sent the lab confirmation");
    assert.equal(booked[0]?.templateParams[1], clinic.name);
    assert.equal((await messages(phone, "visit_booked")).length, 0);
  });
});
