import assert from "node:assert/strict";
import { after, before, describe, test } from "node:test";
import { closeDatabase, openDatabase, seedIfEmpty } from "../db/database.ts";
import type { StaffRecord } from "../domain.ts";
import { findClinicBySlug } from "../repositories/clinic.repository.ts";
import { listDoctors } from "../repositories/doctor.repository.ts";
import { createAuthService } from "../services/clinic/auth.service.ts";
import { createRxLibraryService } from "../services/clinic/rx-library.service.ts";
import { permissionsForRoute } from "../lib/permissions.ts";

describe("saved medicines and diagnoses", () => {
  const auth = createAuthService("test-secret-test-secret-test-secret");
  const lib = createRxLibraryService();
  let doctor: StaffRecord;
  let owner: StaffRecord;
  let desk: StaffRecord;
  let otherDoctorId = "";
  const signIn = async (email: string, password: string) => auth.requireStaff(`Bearer ${(await auth.login(email, password)).token}`);
  const dolo = { medicineName: "Tab. Dolo 650", dosage: "1 Tab", duration: "3 Days", instruction: "1-0-1 · After food", pattern: "1-0-1", timing: "after_food" as const, days: 3 };

  before(async () => {
    await openDatabase({ ephemeral: true });
    await seedIfEmpty();
    const clinicId = (await findClinicBySlug("city-clinic"))!.id;
    doctor = await signIn("doctor@cityclinic.test", "doctor12345");
    owner = await signIn("owner@cityclinic.test", "owner12345");
    desk = await signIn("desk@cityclinic.test", "desk12345");
    otherDoctorId = (await listDoctors(clinicId)).find((row) => row.id !== doctor.doctorId)!.id;
  });

  after(async () => closeDatabase());

  test("a doctor adds, edits and deletes their own medicines and diagnoses", async () => {
    const med = await lib.saveMedicine(doctor, null, dolo);
    assert.equal(med.doctorId, doctor.doctorId);
    assert.equal(med.kind, "medicine");
    assert.equal(med.item?.pattern, "1-0-1", "the usual dose is kept");
    assert.equal(med.item?.days, 3);
    await assert.rejects(lib.saveMedicine(doctor, null, { ...dolo, medicineName: "  tab.  dolo 650 " }), /already in the list/);

    const dx = await lib.saveDiagnosis(doctor, null, { name: "Acute viral fever" });
    assert.equal(dx.kind, "diagnosis");
    assert.equal(dx.item, null);
    await assert.rejects(lib.saveDiagnosis(doctor, null, { name: "x" }), /Type the diagnosis/);

    const edited = await lib.saveDiagnosis(doctor, dx.id, { name: "Viral fever" });
    assert.equal(edited.name, "Viral fever");
    // A diagnosis id cannot be edited as a medicine.
    await assert.rejects(lib.saveMedicine(doctor, dx.id, dolo), /not in the list/);

    const list = await lib.list(doctor);
    assert.deepEqual(list.medicines.map((row) => row.name), ["Tab. Dolo 650"]);
    assert.deepEqual(list.diagnoses.map((row) => row.name), ["Viral fever"]);

    await lib.remove(doctor, med.id);
    assert.equal((await lib.list(doctor)).medicines.length, 0);
  });

  test("the owner shares entries with every doctor; doctors cannot change shared or others' entries", async () => {
    const shared = await lib.saveDiagnosis(owner, null, { name: "Hypertension", shared: true });
    assert.equal(shared.doctorId, null);
    const forOther = await lib.saveMedicine(owner, null, { ...dolo, medicineName: "Tab. Amlodipine 5mg", doctorId: otherDoctorId });
    assert.equal(forOther.doctorId, otherDoctorId);

    const seen = await lib.list(doctor);
    assert.ok(seen.diagnoses.some((row) => row.name === "Hypertension"), "a doctor sees the shared list");
    assert.ok(!seen.medicines.some((row) => row.name === "Tab. Amlodipine 5mg"), "but not another doctor's");
    await assert.rejects(lib.saveDiagnosis(doctor, shared.id, { name: "HTN" }), /Only the clinic owner/);
    await assert.rejects(lib.remove(doctor, forOther.id), /Only the clinic owner/);
    // A doctor's own entry may use the same name as a shared one.
    assert.equal((await lib.saveDiagnosis(doctor, null, { name: "Hypertension" })).doctorId, doctor.doctorId);

    assert.ok((await lib.list(owner)).medicines.some((row) => row.id === forOther.id), "the owner sees every doctor's list");
    await lib.remove(owner, shared.id);
  });

  test("reception cannot use the list", async () => {
    await assert.rejects(lib.list(desk), /Only a doctor or the clinic owner/);
    await assert.rejects(lib.saveDiagnosis(desk, null, { name: "Fever" }), /Only a doctor or the clinic owner/);
    assert.deepEqual(permissionsForRoute("/rx-library/medicines/:id"), ["doctorDesk"]);
  });
});
