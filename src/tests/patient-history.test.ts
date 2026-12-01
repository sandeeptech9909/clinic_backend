import assert from "node:assert/strict";
import { after, before, describe, test } from "node:test";
import { closeDatabase, collection, openDatabase, seedIfEmpty } from "../db/database.ts";
import type { StaffRecord } from "../domain.ts";
import { findClinicBySlug } from "../repositories/clinic.repository.ts";
import { listDoctors } from "../repositories/doctor.repository.ts";
import { savePrescription, updateVitals } from "../repositories/appointment.repository.ts";
import { createPatientHistoryService } from "../services/clinic/patient-history.service.ts";

const history = createPatientHistoryService();

function staff(role: StaffRecord["role"], clinicId: string, doctorId: string | null = null): StaffRecord {
  return { id: `s-${role}`, clinicId, role, name: role === "doctor" ? "Dr. Mehta" : "Front Desk", email: `${role}@x.test`, passwordHash: "", tokenVersion: 0, passwordSet: true, doctorId, deletedAt: null } as StaffRecord;
}

describe("patient history, allergies and visit notes", () => {
  let clinicId = "";
  let mehtaId = "";
  let shahId = "";
  let patientId = "";
  let siblingId = "";
  let visitId = "";

  before(async () => {
    await openDatabase({ ephemeral: true });
    await seedIfEmpty();
    clinicId = (await findClinicBySlug("city-clinic"))!.id;
    const doctors = await listDoctors(clinicId);
    mehtaId = doctors.find((d) => d.name.includes("Mehta"))!.id;
    shahId = doctors.find((d) => d.name.includes("Shah"))!.id;
    const visit = await collection<{ _id: string; patientId: string; doctorId: string }>("appointments").findOne({ clinicId, doctorId: mehtaId } as never);
    visitId = visit!._id;
    patientId = visit!.patientId;
    const patient = await collection<{ _id: string; phoneE164: string }>("patients").findOne({ _id: patientId } as never);
    // A family member on the same phone, with a visit of their own.
    siblingId = "sibling-patient";
    await collection("patients").insertOne({ _id: siblingId, clinicId, name: "Sibling", nameKey: "sibling", phoneE164: patient!.phoneE164, age: 9, language: "en", consentAt: new Date().toISOString(), consentVersion: "x", guardianName: null, deletedAt: null, createdAt: new Date().toISOString() } as never);
    await collection("appointments").insertOne({ _id: "sibling-visit", clinicId, doctorId: shahId, patientId: siblingId, visitDate: "2026-11-01", tokenNo: 99, status: "done", source: "walkin", createdAt: new Date().toISOString(), digitalRx: { diagnosis: "Sibling only", medicines: [] } } as never);
    await collection("appointments").updateOne({ _id: visitId } as never, { $set: { status: "done", visitDate: "2026-11-20" } } as never);
    await savePrescription(visitId, { complaints: "Fever", diagnosis: "Viral fever", medicines: [{ medicineName: "Tab. Paracetamol 650mg", dosage: "1 Tab", duration: "3 Days", instruction: "TDS" }] });
    await updateVitals(visitId, { bpSystolic: 128, bpDiastolic: 84, pulse: 82, weightKg: 71 });
  });

  after(async () => closeDatabase());

  test("allergies and conditions are cleaned and kept with who saved them", async () => {
    const result = await history.setMedical(staff("receptionist", clinicId), patientId, {
      allergies: [" penicillin", "Sulfa ", "PENICILLIN", ""],
      conditions: ["diabetes", "  high   BP "],
      bloodGroup: "B+",
      note: "  Asthma in childhood ",
    });
    assert.deepEqual(result.medical.allergies, ["Penicillin", "Sulfa"]);
    assert.deepEqual(result.medical.conditions, ["Diabetes", "High BP"]);
    assert.equal(result.medical.bloodGroup, "B+");
    assert.equal(result.medical.note, "Asthma in childhood");
    assert.equal(result.medical.updatedByName, "Front Desk");
    const bad = await history.setMedical(staff("owner", clinicId), patientId, { allergies: ["Penicillin"], conditions: [], bloodGroup: "Z+", note: null });
    assert.equal(bad.medical.bloodGroup, null, "an unknown blood group is not kept");
  });

  test("the history is this patient's own visits, with diagnosis, medicines and vitals", async () => {
    const result = await history.history(staff("doctor", clinicId, mehtaId), patientId);
    assert.deepEqual(result.medical.allergies, ["Penicillin"]);
    assert.ok(!result.visits.some((visit) => visit.id === "sibling-visit"), "not the family member on the same phone");
    const visit = result.visits.find((row) => row.id === visitId)!;
    assert.equal(visit.rx?.diagnosis, "Viral fever");
    assert.equal(visit.rx?.medicines[0]!.medicineName, "Tab. Paracetamol 650mg");
    assert.equal(visit.vitals?.bpSystolic, 128);
    assert.equal(result.vitalsTrend.at(-1)!.weightKg, 71);
    assert.equal(result.summary.lastDiagnosis, "Viral fever");
    assert.ok(result.summary.visitCount >= 1);
  });

  test("a doctor writes notes on their own visits only", async () => {
    const saved = await history.setVisitNotes(staff("doctor", clinicId, mehtaId), visitId, "  Review after CBC  ");
    assert.equal(saved.notes, "Review after CBC");
    const result = await history.history(staff("doctor", clinicId, mehtaId), patientId);
    assert.equal(result.visits.find((row) => row.id === visitId)!.notes, "Review after CBC");
    await assert.rejects(history.setVisitNotes(staff("doctor", clinicId, shahId), visitId, "x"), /your own patients/);
    // Another clinic cannot read this patient.
    await assert.rejects(history.history(staff("owner", "other-clinic"), patientId), /not found/);
  });
});
