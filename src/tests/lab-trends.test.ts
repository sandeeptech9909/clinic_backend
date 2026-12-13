import assert from "node:assert/strict";
import { after, before, describe, test } from "node:test";
import { closeDatabase, openDatabase, seedIfEmpty } from "../db/database.ts";
import type { StaffRecord } from "../domain.ts";
import { labNumber, labTrendKey } from "../lib/lab-trends.ts";
import { findClinicBySlug } from "../repositories/clinic.repository.ts";
import { insertLabReport, saveLabReading, type LabValue } from "../repositories/lab-report.repository.ts";
import { collection } from "../db/database.ts";
import { createPatientBriefService } from "../services/clinic/patient-brief.service.ts";

const doctor = (clinicId: string) =>
  ({ id: "s-doc", clinicId, role: "doctor", name: "Doc", email: "doc@x.test", passwordHash: "", tokenVersion: 0, passwordSet: true, doctorId: null, deletedAt: null }) as StaffRecord;

describe("lab values as trends in the 30-second summary", () => {
  let clinicId = "";
  let patientId = "";

  before(async () => {
    await openDatabase({ ephemeral: true });
    await seedIfEmpty();
    clinicId = (await findClinicBySlug("city-clinic"))!.id;
    patientId = (await collection<{ _id: string }>("patients").findOne({ clinicId } as never))!._id;
  });
  after(async () => closeDatabase());

  const report = async (date: string, results: LabValue[]) => {
    const row = await insertLabReport({ clinicId, patientId, fileName: `${date}.pdf`, mimeType: "application/pdf", size: 10, uploadedAt: `${date}T10:00:00.000Z`, uploadedBy: "s-doc", data: Buffer.from("%PDF") });
    await saveLabReading(clinicId, row.id, { status: "read", reportDate: date, labName: "Lab", results });
  };
  const v = (test: string, value: string, unit: string, flag: LabValue["flag"] = "normal"): LabValue => ({ test, value, unit, range: null, flag });

  test("different lab spellings land on one test", () => {
    assert.equal(labTrendKey("Glycated Haemoglobin (HbA1c)"), "hba1c");
    assert.equal(labTrendKey("Glycosylated Hemoglobin"), "hba1c");
    assert.equal(labTrendKey("S. Creatinine"), "creatinine");
    assert.equal(labTrendKey("Creatinine Clearance"), null);
    assert.equal(labTrendKey("Cholesterol - Total"), "cholesterol");
    assert.equal(labTrendKey("HDL Cholesterol"), "hdl");
    assert.equal(labTrendKey("LDL/HDL Ratio"), null);
    assert.equal(labTrendKey("VLDL"), null);
    assert.equal(labTrendKey("Glucose, Fasting (FBS)"), "fbs");
    assert.equal(labTrendKey("Haemoglobin"), "hemoglobin");
    assert.equal(labTrendKey("MCH"), null);
    assert.equal(labNumber("< 0.5"), 0.5);
    assert.equal(labNumber("1,250"), 1250);
    assert.equal(labNumber("Negative"), null);
  });

  test("HbA1c over three reports is one line, oldest first, with its direction", async () => {
    await report("2026-03-10", [v("HbA1c", "9.1", "%", "high"), v("Serum Creatinine", "1.0", "mg/dL")]);
    await report("2026-07-12", [v("Glycated Haemoglobin", "8.0", "%", "high"), v("Urine Creatinine", "80", "mg/dL")]);
    await report("2026-11-20", [v("HbA1c", "6.9", "%", "high"), v("S. Creatinine", "1.3", "mg/dL", "high"), v("Neutrophils", "60", "%")]);
    const brief = await createPatientBriefService().brief(doctor(clinicId), patientId);
    const hba1c = brief.labTrends.find((row) => row.key === "hba1c")!;
    assert.deepEqual(hba1c.points.map((point) => point.value), [9.1, 8.0, 6.9]);
    assert.equal(hba1c.latest, "6.9");
    assert.equal(hba1c.direction, "down");
    assert.equal(hba1c.flag, "high");
    const creatinine = brief.labTrends.find((row) => row.key === "creatinine")!;
    assert.deepEqual(creatinine.points.map((point) => point.value), [1.0, 1.3], "urine creatinine is not the blood line");
    assert.ok(!brief.labTrends.some((row) => (row.key as string) === "neutrophils"));
  });

  test("a value in another unit does not join the line", async () => {
    await report("2026-12-01", [v("Fasting Blood Sugar", "130", "mg/dL", "high")]);
    await report("2026-12-05", [v("Fasting Plasma Glucose", "6.1", "mmol/L", "high")]);
    const brief = await createPatientBriefService().brief(doctor(clinicId), patientId);
    const fbs = brief.labTrends.find((row) => row.key === "fbs")!;
    assert.equal(fbs.latest, "6.1");
    assert.deepEqual(fbs.points.map((point) => point.value), [6.1]);
  });
});
