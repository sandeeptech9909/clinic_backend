import assert from "node:assert/strict";
import { describe, test } from "node:test";
import { localDoseLine } from "../lib/rx-language.ts";
import { renderPrescriptionPdf } from "../services/clinic/rx-pdf.service.ts";

const item = (extra: Record<string, unknown>) => ({ medicineName: "Tab. Paracetamol 650mg", dosage: "1 Tab", duration: "5 Days", instruction: "1-0-1 · After food", ...extra });

describe("dose instructions in the patient's language", () => {
  test("Hindi and Gujarati from the structured dose", () => {
    assert.equal(localDoseLine(item({ pattern: "1-0-1", timing: "after_food", days: 5 }), "hi"), "1 गोली — सुबह 1 · रात 1 — खाने के बाद — 5 दिन");
    assert.equal(localDoseLine(item({ pattern: "0-0-1", timing: "bedtime", days: 30 }), "gu"), "1 ગોળી — રાત્રે 1 — સૂતા પહેલાં — 30 દિવસ");
    assert.equal(localDoseLine(item({ dosage: "10 ml", pattern: "1-1-1", timing: "after_food", days: 3 }), "hi"), "10 ml — सुबह 1 · दोपहर 1 · रात 1 — खाने के बाद — 3 दिन");
    assert.equal(localDoseLine(item({ pattern: "SOS", timing: null, days: null }), "hi"), "1 गोली — ज़रूरत होने पर");
    assert.equal(localDoseLine(item({ dosage: "½ Tab", pattern: "1-0-0", timing: "empty_stomach", days: 7 }), "hi"), "½ गोली — सुबह 1 — खाली पेट — 7 दिन");
  });

  test("English, or an old free-text line, prints nothing extra", () => {
    assert.equal(localDoseLine(item({ pattern: "1-0-1", timing: "after_food", days: 5 }), "en"), null);
    assert.equal(localDoseLine(item({}), "hi"), null, "no structured dose: no guessing");
    assert.equal(localDoseLine(item({ pattern: "twice daily" }), "hi"), null);
  });

  test("the PDF renders with the Hindi line", async () => {
    const pdf = await renderPrescriptionPdf({
      clinic: { name: "City Clinic", address: "CG Road", phone: null, dateFormat: "DD/MM/YYYY" } as never,
      appointment: { patientName: "Asha Shah", patientAge: 34, doctorName: "Dr. Mehta", visitDate: "2026-11-27" } as never,
      rx: { doctorName: "Dr. Mehta", diagnosis: "Viral fever", language: "hi", medicines: [item({ pattern: "1-0-1", timing: "after_food", days: 5 })] },
    });
    assert.equal(pdf.subarray(0, 5).toString(), "%PDF-");
    assert.ok(pdf.length > 5000);
  });
});
