import assert from "node:assert/strict";
import { after, before, describe, test } from "node:test";
import { closeDatabase, collection, openDatabase, seedIfEmpty } from "../db/database.ts";
import type { StaffRecord } from "../domain.ts";
import { getClinicToday } from "../lib/dates.ts";
import { findClinicBySlug } from "../repositories/clinic.repository.ts";
import { listDoctors } from "../repositories/doctor.repository.ts";
import { createBillingReportService } from "../services/clinic/billing-report.service.ts";
import { isSafeLogoUrl, renderPrescriptionPdf } from "../services/clinic/rx-pdf.service.ts";

const billing = createBillingReportService();
const staff = (role: StaffRecord["role"], clinicId: string, doctorId: string | null = null) =>
  ({ id: `s-${role}`, clinicId, role, name: role, email: `${role}@x.test`, passwordHash: "", tokenVersion: 0, passwordSet: true, doctorId, deletedAt: null }) as StaffRecord;

describe("billing report", () => {
  let clinicId = "";
  let today = "";
  let mehta = "";
  let shah = "";

  before(async () => {
    await openDatabase({ ephemeral: true });
    await seedIfEmpty();
    const clinic = (await findClinicBySlug("city-clinic"))!;
    clinicId = clinic.id;
    today = getClinicToday(clinic.timezone);
    const doctors = await listDoctors(clinicId);
    mehta = doctors.find((d) => d.name.includes("Mehta"))!.id;
    shah = doctors.find((d) => d.name.includes("Shah"))!.id;
    await collection("doctors").updateOne({ _id: mehta } as never, { $set: { payoutSharePercent: 60 } } as never);
    const patient = await collection<{ _id: string }>("patients").findOne({ clinicId } as never);
    const base = { clinicId, patientId: patient!._id, visitDate: today, deletedAt: null, createdAt: new Date().toISOString() };
    await collection("appointments").deleteMany({ clinicId, visitDate: today } as never);
    await collection("appointments").insertMany([
      { _id: "b1", ...base, doctorId: mehta, tokenNo: 1, status: "done", source: "walkin", consultationFee: 500, paymentStatus: "paid", paymentMode: "upi" },
      { _id: "b2", ...base, doctorId: mehta, tokenNo: 2, status: "done", source: "whatsapp", consultationFee: 500, paymentStatus: "pending" },
      { _id: "b3", ...base, doctorId: shah, tokenNo: 1, status: "done", source: "web", consultationFee: 300, paymentStatus: "paid", paymentMode: "cash" },
      { _id: "b4", ...base, doctorId: shah, tokenNo: 2, status: "done", source: "walkin", consultationFee: 0, paymentStatus: "free" },
      { _id: "b5", ...base, doctorId: shah, tokenNo: 3, status: "cancelled", source: "whatsapp", consultationFee: 300, paymentStatus: "paid", paymentMode: "upi", refundOutsideAt: new Date().toISOString() },
    ] as never);
  });

  after(async () => closeDatabase());

  test("the owner sees the clinic: billed, collected, pending, refunds, shares", async () => {
    const report = await billing.report(staff("owner", clinicId), { from: today, to: today });
    assert.equal(report.summary.collected, 800);
    assert.equal(report.summary.pending, 500);
    assert.equal(report.summary.pendingVisits, 1);
    assert.equal(report.summary.free, 1);
    assert.equal(report.summary.refunded, 300);
    const m = report.byDoctor.find((row) => row.doctorId === mehta)!;
    assert.equal(m.collected, 500);
    assert.equal(m.doctorShare, 300);
    assert.equal(m.clinicShare, 200);
    assert.equal(report.byMode.find((row) => row.mode === "upi")!.amount, 500, "the refunded UPI visit is not counted");
    assert.equal(report.days.at(-1)!.collected, 800);
  });

  test("filters narrow the visits", async () => {
    const cash = await billing.report(staff("owner", clinicId), { from: today, to: today, mode: "cash" });
    assert.deepEqual(cash.rows.map((row) => row.id), ["b3"]);
    const pending = await billing.report(staff("owner", clinicId), { from: today, to: today, status: "pending" });
    assert.deepEqual(pending.rows.map((row) => row.id), ["b2"]);
    const cancelled = await billing.report(staff("owner", clinicId), { from: today, to: today, visit: "cancelled" });
    assert.deepEqual(cancelled.rows.map((row) => row.id), ["b5"]);
    const web = await billing.report(staff("owner", clinicId), { from: today, to: today, source: "web" });
    assert.equal(web.summary.collected, 300);
  });

  test("a doctor sees only their own billing, whatever they ask for", async () => {
    const own = await billing.report(staff("doctor", clinicId, shah), { from: today, to: today, doctorId: mehta });
    assert.equal(own.scope, "doctor");
    assert.ok(own.rows.every((row) => row.doctorName.includes("Shah")));
    assert.deepEqual(own.doctors, []);
    await assert.rejects(billing.report(staff("receptionist", clinicId), { from: today, to: today }), /owner and doctors/);
    await assert.rejects(billing.report(staff("owner", clinicId), { from: today, to: "2020-01-01" }), /valid date range/);
  });
});

describe("prescription logo fetch is limited to public https hosts", () => {
  test("internal and odd URLs are refused", () => {
    for (const bad of ["http://cdn.example.com/logo.png", "https://localhost/logo.png", "https://127.0.0.1/a.png", "https://169.254.169.254/latest", "https://[::1]/x.png", "https://user:pw@cdn.example.com/a.png", "https://db.internal/a.png", "file:///etc/passwd", "not a url"]) {
      assert.equal(isSafeLogoUrl(bad), false, bad);
    }
    assert.equal(isSafeLogoUrl("https://pub-123.r2.dev/clinics/logo.png"), true);
  });

  test("a prescription renders in English with no logo", async () => {
    const pdf = await renderPrescriptionPdf({
      clinic: { name: "City Clinic", dateFormat: "DD/MM/YYYY", logoUrl: "https://127.0.0.1/logo.png" } as never,
      appointment: { patientName: "Asha", patientAge: 30, tokenNo: 4, visitDate: "2026-11-27", doctorName: "Dr. Mehta" } as never,
      rx: { medicines: [{ medicineName: "Tab. Paracetamol 650 mg", dosage: "1 tablet", duration: "3 days", instruction: "", pattern: "1-0-1", timing: "after_food", days: 3 }], followUpDays: 3 } as never,
    });
    assert.equal(pdf.subarray(0, 4).toString(), "%PDF");
  });
});
