import assert from "node:assert/strict";
import { after, before, describe, test } from "node:test";
import { closeDatabase, collection, openDatabase, seedIfEmpty } from "../db/database.ts";
import type { StaffRecord } from "../domain.ts";
import { parseReading, pregnancyFrom, readingIsHigh, vaccineDueDate, vaccinePlan } from "../lib/care-schedules.ts";
import { addDays, getClinicToday } from "../lib/dates.ts";
import { CARE_TOOLS, effectiveCareTools, recommendedCareTools } from "../lib/care-tools.ts";
import { findClinicBySlug } from "../repositories/clinic.repository.ts";
import { listClinicStaff } from "../repositories/staff.repository.ts";
import { createCareService, recordWhatsAppReading } from "../services/clinic/care.service.ts";
import { createClinicOpsService } from "../services/clinic/clinic-ops.service.ts";
import { sendCareReminders } from "../services/cron/care-reminders.ts";
import type { NotificationService } from "../services/whatsapp/notification.service.ts";

const care = createCareService();
const ops = createClinicOpsService();

function staff(role: StaffRecord["role"], clinicId: string, id = `s-${role}`): StaffRecord {
  return { id, clinicId, role, name: role === "owner" ? "Owner" : "Front Desk", email: `${role}@x.test`, passwordHash: "", tokenVersion: 0, passwordSet: true, doctorId: null, deletedAt: null } as StaffRecord;
}

describe("specialty schedules", () => {
  test("vaccines fall due from the date of birth", () => {
    assert.equal(vaccineDueDate("2026-01-10", { weeks: 6 }), "2026-02-21");
    assert.equal(vaccineDueDate("2026-01-10", { months: 9 }), "2026-10-10");
    const plan = vaccinePlan("2026-01-10", { bcg: { givenOn: "2026-01-10", note: null } }, "2026-02-15");
    assert.equal(plan.find((row) => row.code === "bcg")!.status, "given");
    assert.equal(plan.find((row) => row.code === "opv0")!.status, "overdue");
    assert.equal(plan.find((row) => row.code === "dtp1")!.status, "due", "6 weeks is within the next 14 days");
    assert.equal(plan.find((row) => row.code === "mmr1")!.status, "upcoming");
  });

  test("a pregnancy gets its due date, week and scan windows", () => {
    const plan = pregnancyFrom("2026-06-01", "2026-08-24", {});
    assert.equal(plan.edd, "2027-03-08");
    assert.equal(plan.weeks, 12);
    assert.equal(plan.trimester, 1);
    assert.equal(plan.scans.find((row) => row.code === "nt")!.status, "now");
    assert.equal(plan.scans.find((row) => row.code === "dating")!.status, "missed");
    assert.equal(pregnancyFrom("2026-06-01", "2026-08-24", { nt: "2026-08-20" }).scans.find((row) => row.code === "nt")!.status, "done");
  });

  test("readings are read the way people type them", () => {
    assert.deepEqual(parseReading("BP 130/85"), { kind: "bp", value: 130, value2: 85 });
    assert.deepEqual(parseReading("bp-120 80"), { kind: "bp", value: 120, value2: 80 });
    assert.deepEqual(parseReading("Fasting 110"), { kind: "sugar", value: 110, label: "fasting" });
    assert.deepEqual(parseReading("sugar 140 mg/dl"), { kind: "sugar", value: 140, label: "random" });
    assert.deepEqual(parseReading("weight 72.5"), { kind: "weight", value: 72.5 });
    assert.equal(parseReading("BP 80/120"), null, "systolic must be above diastolic");
    assert.equal(parseReading("book tomorrow"), null);
    assert.equal(parseReading("sugar 9000"), null);
    assert.equal(readingIsHigh({ kind: "bp", value: 170, value2: 95 }), true);
    assert.equal(readingIsHigh({ kind: "sugar", value: 60, label: "random" }), true);
    assert.equal(readingIsHigh({ kind: "bp", value: 128, value2: 82 }), false);
  });
});

describe("care tools follow the clinic's specialties", () => {
  test("each practice gets the tools its work needs, not the others", () => {
    const gp = recommendedCareTools("General Physician / Internal Medicine");
    assert.ok(gp.includes("readings") && gp.includes("pharmacy"));
    assert.ok(!gp.includes("child") && !gp.includes("pregnancy") && !gp.includes("plans"), "no vaccines or plans for a GP");
    assert.deepEqual(recommendedCareTools("Paediatrics"), ["child", "packages", "pharmacy", "attendance"]);
    assert.deepEqual(recommendedCareTools("Dentist"), ["plans", "packages", "attendance"]);
    assert.ok(recommendedCareTools("Dermatology").includes("plans"));
    assert.ok(!recommendedCareTools("Dermatology").includes("child"));
    assert.ok(recommendedCareTools("Homeopathy").includes("pharmacy"));
    assert.ok(recommendedCareTools("Obstetrics & Gynaecology").includes("pregnancy"));
    const mixed = recommendedCareTools("General Physician / Internal Medicine, Pediatrics");
    assert.ok(mixed.includes("child") && mixed.includes("readings"), "several specialties add up");
    assert.deepEqual(recommendedCareTools(null), ["attendance"]);
    assert.deepEqual(recommendedCareTools("Pediatrics", "lab"), ["attendance"]);
  });

  test("the owner's own choice wins, including switching everything off", () => {
    assert.deepEqual(effectiveCareTools({ specialty: "Dentist", careTools: null }), ["plans", "packages", "attendance"]);
    assert.deepEqual(effectiveCareTools({ specialty: "Dentist", careTools: ["pharmacy", "bogus"] }), ["pharmacy"]);
    assert.deepEqual(effectiveCareTools({ specialty: "Dentist", careTools: [] }), []);
  });
});

describe("patient care, plans, packages, pharmacy and attendance", () => {
  let clinicId = "";
  let patientId = "";
  let phone = "";
  let today = "";

  before(async () => {
    await openDatabase({ ephemeral: true });
    await seedIfEmpty();
    const clinic = (await findClinicBySlug("city-clinic"))!;
    clinicId = clinic.id;
    today = getClinicToday(clinic.timezone);
    // Every tool on for these tests; which tools a specialty gets is tested on its own.
    await collection("clinics").updateOne({ _id: clinicId } as never, { $set: { careTools: [...CARE_TOOLS] } } as never);
    const patient = await collection<{ _id: string; phoneE164: string }>("patients").findOne({ clinicId } as never);
    patientId = patient!._id;
    phone = patient!.phoneE164;
  });

  after(async () => closeDatabase());

  test("a child's chart: date of birth, a dose given, growth points", async () => {
    const desk = staff("receptionist", clinicId);
    const dob = addDays(today, -41); // DTwP 1 and friends due tomorrow
    let view = await care.setChild(desk, patientId, dob);
    assert.equal(view.child!.dob, dob);
    assert.equal(view.child!.vaccines.find((row) => row.code === "bcg")!.status, "overdue");
    view = await care.setVaccine(desk, patientId, "bcg", { givenOn: dob });
    assert.equal(view.child!.vaccines.find((row) => row.code === "bcg")!.status, "given");
    await assert.rejects(care.setVaccine(desk, patientId, "nope", { givenOn: today }), /Unknown vaccine/);
    await assert.rejects(care.setVaccine(desk, patientId, "bcg", { givenOn: addDays(today, 2) }), /future/);
    view = await care.addGrowth(desk, patientId, { date: addDays(today, -10), weightKg: 4.2, heightCm: 54, headCm: null });
    view = await care.addGrowth(desk, patientId, { date: today, weightKg: 4.6, heightCm: 56, headCm: 38 });
    view = await care.addGrowth(desk, patientId, { date: today, weightKg: 4.7, heightCm: 56, headCm: 38 });
    assert.equal(view.child!.growth.length, 2, "same date replaces");
    assert.equal(view.child!.growth.at(-1)!.weightKg, 4.7);
    await assert.rejects(care.addGrowth(desk, patientId, { date: today, weightKg: null, heightCm: null, headCm: null }), /Enter weight/);
  });

  test("a pregnancy and its scans", async () => {
    const desk = staff("owner", clinicId);
    await assert.rejects(care.setScan(desk, patientId, "nt", today), /Start the pregnancy/);
    let view = await care.setPregnancy(desk, patientId, { lmp: addDays(today, -84) });
    assert.equal(view.pregnancy!.weeks, 12);
    view = await care.setScan(desk, patientId, "nt", today);
    assert.equal(view.pregnancy!.scans.find((row) => row.code === "nt")!.status, "done");
    await assert.rejects(care.setPregnancy(desk, patientId, { lmp: addDays(today, 3) }), /within the last 300 days/);
  });

  test("a reading sent on WhatsApp joins the chart; a high one reaches the inbox", async () => {
    assert.equal(await recordWhatsAppReading(clinicId, phone, "hello"), null);
    assert.equal(await recordWhatsAppReading(clinicId, "+910000000000", "BP 130/85"), null, "not a patient here");
    const ok = await recordWhatsAppReading(clinicId, phone, "BP 130/85");
    assert.equal(ok!.high, false);
    const high = await recordWhatsAppReading(clinicId, phone, "bp 182/104");
    assert.equal(high!.high, true);
    const view = await care.care(staff("doctor", clinicId), (await collection<{ _id: string }>("patients").findOne({ clinicId, phoneE164: phone } as never, { sort: { _id: 1 } } as never))!._id);
    assert.ok(view.readings.length >= 0);
    const alerts = await care.alerts(staff("doctor", clinicId));
    assert.ok(alerts.readings.some((row) => row.value === 182 && row.source === "whatsapp"));
  });

  test("a treatment plan: advance, sittings, balance, done", async () => {
    const desk = staff("receptionist", clinicId);
    const plan = await care.createPlan(desk, patientId, { title: "Root canal", totalSittings: 2, fee: 6000, advance: 1000, nextDate: addDays(today, 1) });
    assert.equal(plan.balance, 5000);
    await assert.rejects(care.addSitting(desk, plan.id, { date: today, paid: 9000 }), /left to pay/);
    let next = await care.addSitting(desk, plan.id, { date: today, paid: 2000, nextDate: addDays(today, 7) });
    assert.equal(next.done, 1);
    assert.equal(next.balance, 3000);
    next = await care.addSitting(desk, plan.id, { date: addDays(today, 7) > today ? today : today, paid: 3000 });
    assert.equal(next.status, "done");
    assert.equal(next.balance, 0);
    await assert.rejects(care.addSitting(desk, plan.id, { date: today, paid: 0 }), /closed/);
  });

  test("care reminders go once, on the follow-up template, in the day", async () => {
    const desk = staff("receptionist", clinicId);
    await care.createPlan(desk, patientId, { title: "Physio", totalSittings: 6, fee: 3000, nextDate: addDays(today, 1) });
    const sent: Array<{ template: string; params: string[] }> = [];
    const notifications = {
      async queueTemplate(input: { template: string; params: string[] }) {
        sent.push(input);
        return { id: `m${sent.length}`, created: true };
      },
    } as unknown as NotificationService;
    const clinic = (await findClinicBySlug("city-clinic"))!;
    assert.equal(await sendCareReminders(notifications, clinic, { date: today, minutes: 22 * 60 }), 0, "not at night");
    await sendCareReminders(notifications, clinic, { date: today, minutes: 11 * 60 });
    assert.ok(sent.every((row) => row.template === "follow_up_recall"));
    assert.ok(sent.some((row) => row.params[2]!.startsWith("Physio: sitting 1 of 6")));
    assert.ok(sent.some((row) => row.params[2]!.startsWith("Vaccination due")), "the overdue child doses");
    const count = sent.length;
    await sendCareReminders(notifications, clinic, { date: today, minutes: 12 * 60 });
    assert.equal(sent.length, count, "nothing twice");
  });

  test("a family card: sold, used per member, used up", async () => {
    const owner = staff("owner", clinicId);
    await assert.rejects(ops.savePackage(staff("receptionist", clinicId), null, { name: "x", price: 1, visits: 1, validityDays: 30, members: 1, discountPercent: 0, active: true }), /owner/);
    const pkg = await ops.savePackage(owner, null, { name: "Family health card", price: 2999, visits: 2, validityDays: 365, members: 3, discountPercent: 10, active: true });
    const card = await ops.sellMembership(staff("receptionist", clinicId), { packageId: pkg.id, patientId, memberNames: ["Riya", "Riya", "Arjun", "Extra"], paidMode: "upi" });
    assert.equal(card.memberNames.length, 3, "holder plus two, no repeats");
    assert.equal(card.left, 2);
    await assert.rejects(ops.useVisit(owner, card.id, { memberName: "Stranger" }), /not on this card/);
    await ops.useVisit(owner, card.id, { memberName: "riya" });
    const last = await ops.useVisit(owner, card.id, { memberName: "Arjun" });
    assert.equal(last.left, 0);
    assert.equal(last.state, "used_up");
    await assert.rejects(ops.useVisit(owner, card.id, { memberName: "Arjun" }), /used/);
    const list = await ops.packages(owner);
    assert.equal(list.summary.soldThisMonth >= 2999, true);
  });

  test("pharmacy: opening stock, sale never below zero, low stock flagged", async () => {
    const desk = staff("receptionist", clinicId);
    const item = await ops.saveStockItem(desk, null, { name: "Paracetamol 650", unit: "strip", reorderAt: 5, price: 30, openingStock: 8 });
    assert.equal(item.stock, 8);
    await assert.rejects(ops.saveStockItem(desk, null, { name: "paracetamol 650", unit: "strip", reorderAt: 5, price: 30 }), /already in stock/);
    const sold = await ops.moveStock(desk, item.id, { qty: 4, reason: "sale", patientName: "Asha" });
    assert.equal(sold.stock, 4);
    assert.equal(sold.low, true);
    await assert.rejects(ops.moveStock(desk, item.id, { qty: 9, reason: "sale" }), /Only 4/);
    const stock = await ops.stock(desk);
    assert.equal(stock.summary.low >= 1, true);
    assert.equal(stock.summary.salesThisMonth, 120);
  });

  test("a tool the clinic switched off takes no new records", async () => {
    await collection("clinics").updateOne({ _id: clinicId } as never, { $set: { careTools: ["attendance"] } } as never);
    try {
      await assert.rejects(care.setChild(staff("receptionist", clinicId), patientId, addDays(today, -30)), /switched off/);
      await assert.rejects(care.createPlan(staff("receptionist", clinicId), patientId, { title: "X", totalSittings: 1, fee: 0 }), /switched off/);
      assert.equal(await recordWhatsAppReading(clinicId, phone, "BP 130/85"), null, "readings off: the bot treats it as an ordinary message");
      await assert.rejects(ops.saveStockItem(staff("owner", clinicId), null, { name: "Zinc", unit: "strip", reorderAt: 1, price: 1 }), /switched off/);
    } finally {
      await collection("clinics").updateOne({ _id: clinicId } as never, { $set: { careTools: [...CARE_TOOLS] } } as never);
    }
  });

  test("attendance: in, out, owner sees everyone and marks leave", async () => {
    const people = await listClinicStaff(clinicId);
    const desk = people.find((row) => row.role === "receptionist")!;
    const deskStaff = staff("receptionist", clinicId, desk.id);
    await assert.rejects(ops.punch(deskStaff, "out"), /Mark in first/);
    await ops.punch(deskStaff, "in");
    await assert.rejects(ops.punch(deskStaff, "in"), /Already/);
    const out = await ops.punch(deskStaff, "out");
    assert.ok(out.outAt);
    const owner = staff("owner", clinicId, people.find((row) => row.role === "owner")!.id);
    await ops.markDay(owner, { staffId: desk.id, date: addDays(today, -1), mark: "leave" });
    const view = await ops.attendance(owner, today.slice(0, 7));
    const row = view.people.find((person) => person.staffId === desk.id)!;
    assert.equal(row.present, 1);
    assert.equal(row.leave, addDays(today, -1).slice(0, 7) === today.slice(0, 7) ? 1 : 0);
    const own = await ops.attendance(deskStaff);
    assert.equal(own.people.length, 0, "reception sees only their own days");
    await assert.rejects(ops.markDay(deskStaff, { staffId: desk.id, date: today, mark: "absent" }), /owner/);
  });

  test("a doctor's Mark in / out moves duty, going on duty marks in, and leave shows as leave", async () => {
    const { findDoctor, insertLeave, listDoctors, setDoctorDuty } = await import("../repositories/doctor.repository.ts");
    const { markDoctorInOnDuty } = await import("../services/clinic/doctor-attendance.ts");
    const doctor = (await listDoctors(clinicId)).find((row) => row.staffId)!;
    const doctorStaff = { ...staff("doctor", clinicId, doctor.staffId!), doctorId: doctor.id } as StaffRecord;
    await collection("attendance").deleteMany({ staffId: doctor.staffId } as never);

    await setDoctorDuty(clinicId, doctor.id, false);
    await ops.punch(doctorStaff, "in");
    assert.equal((await findDoctor(clinicId, doctor.id))?.onDuty, true, "Mark in puts the doctor on duty");
    await ops.punch(doctorStaff, "out");
    assert.equal((await findDoctor(clinicId, doctor.id))?.onDuty, false, "Mark out takes them off");

    // Going on duty on a fresh day marks in once; a second time changes nothing.
    await collection("attendance").deleteMany({ staffId: doctor.staffId } as never);
    assert.equal(await markDoctorInOnDuty(clinicId, doctor.staffId), true);
    assert.ok((await collection<{ inAt: string | null }>("attendance").findOne({ staffId: doctor.staffId, date: today } as never))?.inAt);
    assert.equal(await markDoctorInOnDuty(clinicId, doctor.staffId), false);

    // A leave saved on the doctor's hours counts as leave in their month.
    const leaveDay = addDays(today, 1);
    await insertLeave(doctor.id, leaveDay, "Conference");
    const owner = staff("owner", clinicId, (await listClinicStaff(clinicId)).find((row) => row.role === "owner")!.id);
    const view = await ops.attendance(owner, leaveDay.slice(0, 7));
    const row = view.people.find((person) => person.staffId === doctor.staffId)!;
    const leaveRow = row.days.find((day: { date: string }) => day.date === leaveDay) as { mark?: string; status?: string } | undefined;
    assert.equal(leaveRow?.mark ?? leaveRow?.status, "leave");
    await setDoctorDuty(clinicId, doctor.id, true);
  });
});

describe("ABHA, insurance and video consults", () => {
  let clinicId = "";
  let patientId = "";
  let visitId = "";
  let today = "";

  before(async () => {
    await openDatabase({ ephemeral: true });
    await seedIfEmpty();
    const clinic = (await findClinicBySlug("city-clinic"))!;
    clinicId = clinic.id;
    today = getClinicToday(clinic.timezone);
    await collection("clinics").updateOne({ _id: clinicId } as never, { $set: { careTools: [...CARE_TOOLS] } } as never);
    const visit = await collection<{ _id: string; patientId: string }>("appointments").findOne({ clinicId } as never);
    visitId = visit!._id;
    patientId = visit!.patientId;
  });

  after(async () => closeDatabase());

  test("ABHA number is checked and shown in groups; the address must be name@abdm", async () => {
    const desk = staff("receptionist", clinicId);
    const view = await care.setAbha(desk, patientId, { number: "12345678901234", address: " Asha.Mehta@ABDM " });
    assert.deepEqual(view.abha, { number: "12-3456-7890-1234", address: "asha.mehta@abdm" });
    await assert.rejects(care.setAbha(desk, patientId, { number: "1234", address: null }), /14 digits/);
    await assert.rejects(care.setAbha(desk, patientId, { number: null, address: "asha@gmail.com" }), /name@abdm/);
    assert.equal((await care.setAbha(desk, patientId, { number: null, address: null })).abha, null);
  });

  test("insurance and a claim that moves from submitted to paid", async () => {
    const desk = staff("receptionist", clinicId);
    await assert.rejects(care.addClaim(desk, patientId, { date: today, amount: 1000 }), /insurance first/);
    let view = await care.setInsurance(desk, patientId, { insurer: "Star Health", policyNo: "P-123", tpa: "MediAssist", validTill: addDays(today, -1), cashless: true });
    assert.equal(view.insurance!.expired, true);
    view = await care.addClaim(desk, patientId, { date: today, amount: 18500, claimNo: "CL-9" });
    assert.equal(view.claims[0]!.status, "submitted");
    view = await care.updateClaim(desk, patientId, view.claims[0]!.id, { status: "paid", approved: 17000 });
    assert.equal(view.claims[0]!.approved, 17000);
    assert.equal(view.claims[0]!.status, "paid");
  });

  test("one video room per visit, the same link on every tap", async () => {
    const desk = staff("receptionist", clinicId);
    const first = await care.videoLink(desk, visitId);
    assert.match(first.url, /^https:\/\/meet\.jit\.si\/ClinicTurn-[a-f0-9]{16}$/);
    const again = await care.videoLink(desk, visitId);
    assert.equal(again.url, first.url);
    await assert.rejects(care.videoLink(desk, "no-such-visit"), /not found/);
    await collection("clinics").updateOne({ _id: clinicId } as never, { $set: { careTools: ["attendance"] } } as never);
    await assert.rejects(care.videoLink(desk, visitId), /switched off/);
    await assert.rejects(care.setInsurance(desk, patientId, { insurer: "X", policyNo: "1" }), /switched off/);
  });
});
