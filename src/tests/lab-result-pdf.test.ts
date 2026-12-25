import assert from "node:assert/strict";
import { writeFileSync } from "node:fs";
import { test } from "node:test";
import type { LabReportDesign } from "../repositories/lab.repository.ts";
import type { ClinicRecord } from "../repositories/clinic.repository.ts";
import { defaultFormat, rangeFor } from "../services/lab/lab-report-formats.ts";
import { renderLabResultPdf, resultFlag } from "../services/lab/lab-result-pdf.service.ts";

const lab = { kind: "lab", name: "ClinicTurn Demo Lab", address: "102 Demo Complex, CG Road, Navrangpura, Ahmedabad, Gujarat 380009", phone: "+918107189107", dateFormat: "DD/MM/YYYY" } as ClinicRecord;
const cbc = [
  { name: "Haemoglobin", value: "11.8", unit: "g/dL", low: 13, high: 17, method: "Photometry" },
  { name: "Total WBC count", value: "7,400", unit: "/\u00B5L", low: 4000, high: 11000, method: "Impedance" },
  { name: "RBC count", value: "4.6", unit: "mill/\u00B5L", low: 4.5, high: 5.5 },
  { name: "Platelet count", value: "2.6", unit: "lakh/\u00B5L", low: 1.5, high: 4.5 },
  { name: "Haematocrit (PCV)", value: "41", unit: "%", low: 40, high: 50 },
  { name: "MCV", value: "89", unit: "fL", low: 80, high: 100 },
];
const signatories = [{ name: "Lab technician", role: "Checked by" }, { name: "Dr. (your pathologist)", role: "MD Pathology · Reg. No." }];
const render = (design: LabReportDesign, copies = 1) =>
  renderLabResultPdf({
    lab, design, reportNo: "20261226-001", visitDate: "2026-12-26",
    patient: { name: "Ramesh Patel", age: 45, gender: "male" },
    collectedAt: "26 Dec 2026, 9:20 AM", reportedAt: "26 Dec 2026, 4:10 PM",
    sections: [
      ...Array.from({ length: copies }, () => ({ title: "Complete blood count (CBC)", sample: "Whole blood", lines: cbc })),
      { title: "Fasting blood sugar", sample: "Plasma", lines: [{ name: "Glucose, fasting", value: "112", unit: "mg/dL", low: 70, high: 100 }] },
    ],
  });
const pages = (pdf: Buffer) => pdf.toString("latin1").match(/\/Type \/Page\b/g)?.length;

test("a result is flagged only against the lab's own range, and never when it is not a number", () => {
  const line = { name: "x", low: 70, high: 100 };
  assert.deepEqual(["69.9", "70", "100", "100.1"].map((value) => resultFlag({ ...line, value })), ["low", "normal", "normal", "high"]);
  assert.equal(resultFlag({ ...line, value: "1,120" }), "high");
  for (const value of ["", "Negative", "<5", "1+", "10-15"]) assert.equal(resultFlag({ ...line, value }), null, value);
  assert.equal(resultFlag({ name: "x", value: "50" }), null);
  // Results in words: a positive must never pass unmarked, and a colour is never called wrong.
  for (const [value, rangeText, flag] of [
    ["Positive", "Negative", "abnormal"], ["negative", "Negative", "normal"], ["Trace", "Nil", "abnormal"], ["Absent", "Nil", "normal"], ["Reactive", "Non-reactive", "abnormal"], ["Non reactive", "Non-reactive", "normal"], ["E. coli", "No growth", "abnormal"],
    ["10-15", "0-5", "high"], ["2-3", "0-5", "normal"], ["8", "0-5", "high"], ["1:160", "Below 1:80", "high"], ["1:40", "Below 1:80", "normal"], ["Straw", "Pale yellow", null], ["", "Negative", null],
  ] as const) assert.equal(resultFlag({ name: "x", value, rangeText }), flag, `${value} for ${rangeText}`);
});

test("the lab report prints in the default and in a lab's own design, and runs over pages", async () => {
  const plain = await render({ signatories });
  const own = await render({ accent: "#1d4ed8", rangeBar: false, showMethod: true, tagline: "Pathology · Home collection", footerNote: "Your own note can be printed here.", signatories: [signatories[1]!] });
  assert.equal(pages(plain), 1);
  assert.equal(pages(own), 1);
  assert.ok((pages(await render({}, 6)) ?? 0) >= 2);
  // The commonest report, a full CBC with sugar, stays on one page with its signatures.
  const full = await renderLabResultPdf({
    lab, design: { signatories }, reportNo: "1", visitDate: "2026-12-26", patient: { name: "Ramesh Patel", age: 45, gender: "male" }, collectedAt: "-", reportedAt: "-",
    sections: ["CBC", "Fasting sugar"].map((title) => ({ title, lines: defaultFormat(title).map((line) => ({ ...line, value: "14" })) })),
  });
  assert.equal(pages(full), 1);
  if (process.env.REPORT_OUT) {
    writeFileSync(`${process.env.REPORT_OUT}/lab-report-default.pdf`, plain);
    writeFileSync(`${process.env.REPORT_OUT}/lab-report-custom.pdf`, own);
  }
});

test("common tests open with the right ready format, and a wrong range is never guessed", () => {
  const names = (test: string) => defaultFormat(test).map((line) => line.name);
  assert.equal(names("Complete blood count (CBC)").length, 14);
  for (const [test, row] of [
    ["Hemoglobin A1c", "HbA1c"], ["Thyroid profile (T3, T4, TSH)", "T3, total"], ["TSH", "TSH"], ["Lipid Profile", "Cholesterol, total"], ["LFT", "Bilirubin, total"], ["KFT / RFT", "Urea"],
    ["Fasting sugar", "Glucose, fasting"], ["PPBS", "Glucose, 2 hours after food"], ["Urine routine & microscopy", "Colour"], ["Urine culture", "Organism grown"], ["Vitamin B12", "Vitamin B12"], ["Vitamin D3", "Vitamin D (25-OH)"],
    // Close names that must not borrow another test's format.
    ["Antiphospholipid antibody", "Antiphospholipid antibody"], ["Urine microalbumin", "Urine microalbumin"], ["Anti-thyroid antibodies", "Anti-thyroid antibodies"], ["Liver biopsy", "Liver biopsy"], ["Fasting insulin", "Fasting insulin"],
  ] as const) assert.equal(names(test)[0], row, test);
  const hb = defaultFormat("CBC")[0]!;
  assert.deepEqual(rangeFor(hb, { age: 40, gender: "male" }), { low: 13, high: 17 });
  assert.deepEqual(rangeFor(hb, { age: 40, gender: "female" }), { low: 12, high: 15 });
  assert.deepEqual(rangeFor(hb, { age: 40, gender: null }), { low: null, high: null });
  assert.deepEqual(rangeFor(hb, { age: 6, gender: "male" }), { low: null, high: null });
});
