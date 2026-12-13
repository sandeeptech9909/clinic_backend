/**
 * Lab values worth watching over time. AI-read reports name tests in many ways ("HbA1c",
 * "Glycated Haemoglobin", "S. Creatinine"); each key here matches those spellings, so the same
 * test from different labs lands on one line. Only what is printed is used: nothing is computed.
 */
export type LabTrendKey = "hba1c" | "creatinine" | "cholesterol" | "ldl" | "hdl" | "triglycerides" | "fbs" | "tsh" | "hemoglobin";

export const LAB_TREND_TESTS: Array<{ key: LabTrendKey; label: string; match: RegExp; not?: RegExp }> = [
  { key: "hba1c", label: "HbA1c", match: /hb\s*a1c|glyc(at)?ated\s*ha?emoglobin|glycosylated/i },
  { key: "creatinine", label: "Creatinine", match: /creatinine/i, not: /clearance|ratio|urine|urinary|egfr/i },
  { key: "cholesterol", label: "Total cholesterol", match: /(total\s*)?cholesterol/i, not: /hdl|ldl|vldl|ratio|non[\s-]*hdl/i },
  { key: "ldl", label: "LDL", match: /\bldl\b|low\s*density/i, not: /vldl|ratio/i },
  { key: "hdl", label: "HDL", match: /\bhdl\b|high\s*density/i, not: /ratio|non[\s-]*hdl/i },
  { key: "triglycerides", label: "Triglycerides", match: /triglyceride/i, not: /ratio/i },
  { key: "fbs", label: "Fasting sugar", match: /fasting\s*(blood|plasma)?\s*(sugar|glucose)|\bfbs\b|glucose[\s,(-]*fasting/i },
  { key: "tsh", label: "TSH", match: /\btsh\b|thyroid\s*stimulating/i },
  { key: "hemoglobin", label: "Haemoglobin", match: /^\s*(h(a)?emoglobin|hb|hgb)\b/i, not: /a1c|glyc|mch|mean/i },
];

/** The trend key a printed test name belongs to, or null when it is not one we follow. */
export function labTrendKey(test: string): LabTrendKey | null {
  for (const row of LAB_TREND_TESTS) {
    if (row.match.test(test) && !(row.not?.test(test) ?? false)) return row.key;
  }
  return null;
}

/** The number in a printed value ("6.8", "6.8 %", "< 0.5" → 0.5). Null when there is none. */
export function labNumber(value: string): number | null {
  const found = value.replace(/,/g, "").match(/-?\d+(\.\d+)?/);
  if (!found) return null;
  const number = Number(found[0]);
  return Number.isFinite(number) ? number : null;
}
