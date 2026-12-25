import type { LabReportParam } from "../../repositories/lab.repository.ts";

/**
 * Ready report formats, so a lab never starts from an empty page: open a booking, the right rows
 * with units and usual adult ranges are there, only the values are typed.
 *
 * The ranges are commonly printed adult values. They differ by machine and kit, so the lab ticks
 * once per test that they match its own (or changes them) before the first report goes out.
 */
type Format = { match: RegExp; not?: RegExp; lines: LabReportParam[] };

/** Scans and tissue tests carry an organ's name but no table of values. */
const SCAN = /biops|doppler|scan|usg|ultrasound|fibro|stone|x-?ray/i;

type Range = [low: number | null, high: number | null];
const num = (name: string, unit: string, men: Range, women?: Range): LabReportParam => ({
  name, unit, low: men[0], high: men[1], femaleLow: women?.[0] ?? null, femaleHigh: women?.[1] ?? null, normal: null, method: null,
});
const words = (name: string, normal: string | null, unit = ""): LabReportParam => ({
  name, unit, low: null, high: null, femaleLow: null, femaleHigh: null, normal, method: null,
});

const HB = num("Haemoglobin", "g/dL", [13, 17], [12, 15]);
const FASTING = num("Glucose, fasting", "mg/dL", [70, 100]);
const AFTER_FOOD = num("Glucose, 2 hours after food", "mg/dL", [70, 140]);
const CREATININE = num("Creatinine", "mg/dL", [0.7, 1.3], [0.6, 1.1]);
const URIC = num("Uric acid", "mg/dL", [3.5, 7.2], [2.6, 6]);
const UREA = num("Urea", "mg/dL", [15, 45]);
const CALCIUM = num("Calcium, total", "mg/dL", [8.6, 10.2]);
const ELECTROLYTES = [num("Sodium", "mmol/L", [136, 145]), num("Potassium", "mmol/L", [3.5, 5.1]), num("Chloride", "mmol/L", [98, 107])];
const BILIRUBIN = [num("Bilirubin, total", "mg/dL", [0.3, 1.2]), num("Bilirubin, direct", "mg/dL", [null, 0.3]), num("Bilirubin, indirect", "mg/dL", [null, 0.9])];
const SGOT = num("SGOT (AST)", "U/L", [null, 40]);
const SGPT = num("SGPT (ALT)", "U/L", [null, 40]);
const T3 = num("T3, total", "ng/dL", [80, 200]);
const T4 = num("T4, total", "ug/dL", [5.1, 14.1]);
const TSH = num("TSH", "uIU/mL", [0.27, 4.2]);
const ESR = num("ESR", "mm/hr", [null, 15], [null, 20]);

/** First match wins, so whole profiles come before the single tests inside them. */
const FORMATS: Format[] = [
  {
    match: /\bcbc\b|complete blood (count|picture)|haemogram|hemogram/i,
    lines: [
      HB,
      num("Total WBC count", "/uL", [4000, 11000]),
      num("RBC count", "mill/uL", [4.5, 5.5], [3.8, 4.8]),
      num("Haematocrit (PCV)", "%", [40, 50], [36, 46]),
      num("MCV", "fL", [83, 101]),
      num("MCH", "pg", [27, 32]),
      num("MCHC", "g/dL", [31.5, 34.5]),
      num("RDW-CV", "%", [11.6, 14]),
      num("Platelet count", "lakh/uL", [1.5, 4.5]),
      num("Neutrophils", "%", [40, 80]),
      num("Lymphocytes", "%", [20, 40]),
      num("Monocytes", "%", [2, 10]),
      num("Eosinophils", "%", [1, 6]),
      num("Basophils", "%", [0, 2]),
    ],
  },
  { match: /a1 ?c\b|glyc(at|osylat)ed/i, lines: [num("HbA1c", "%", [4, 5.6])] },
  {
    match: /\blipid|cholesterol profile/i,
    lines: [
      num("Cholesterol, total", "mg/dL", [null, 200]),
      num("Triglycerides", "mg/dL", [null, 150]),
      num("HDL cholesterol", "mg/dL", [40, null], [50, null]),
      num("LDL cholesterol", "mg/dL", [null, 100]),
      num("VLDL cholesterol", "mg/dL", [null, 30]),
      num("Total cholesterol / HDL ratio", "", [null, 5]),
    ],
  },
  { match: /free t3|free t4|\bft3|\bft4/i, lines: [num("Free T3", "pg/mL", [2, 4.4]), num("Free T4", "ng/dL", [0.93, 1.7]), TSH] },
  { match: /thyroid|\btft\b|t3.*t4/i, not: /antibod|anti[- ]|scan|usg|ultrasound/i, lines: [T3, T4, TSH] },
  { match: /\btsh\b/i, lines: [TSH] },
  {
    match: /liver|\blft\b/i, not: SCAN,
    lines: [
      ...BILIRUBIN, SGOT, SGPT,
      num("Alkaline phosphatase", "U/L", [40, 130]),
      num("Protein, total", "g/dL", [6.4, 8.3]),
      num("Albumin", "g/dL", [3.5, 5.2]),
      num("Globulin", "g/dL", [2, 3.5]),
      num("Albumin / globulin ratio", "", [1.1, 2.2]),
    ],
  },
  { match: /kidney|renal|\bkft\b|\brft\b/i, not: SCAN, lines: [UREA, CREATININE, URIC, CALCIUM, ...ELECTROLYTES] },
  {
    match: /urine.*(culture)|culture/i,
    lines: [words("Organism grown", "No growth"), words("Colony count", null, "CFU/mL"), words("Sensitive to", null), words("Resistant to", null)],
  },
  {
    match: /urine.*(routine|r\/m|micro|exam|analysis|r ?& ?m)|urinalysis/i, not: /albumin|protein/i,
    lines: [
      words("Colour", "Pale yellow"), words("Appearance", "Clear"),
      num("pH", "", [4.6, 8]), num("Specific gravity", "", [1.005, 1.03]),
      words("Protein", "Nil"), words("Glucose", "Nil"), words("Ketones", "Nil"), words("Bilirubin", "Nil"), words("Blood", "Nil"), words("Nitrite", "Negative"),
      words("Pus cells", "0-5", "/HPF"), words("Red blood cells", "0-2", "/HPF"), words("Epithelial cells", "0-5", "/HPF"),
      words("Casts", "Nil"), words("Crystals", "Nil"), words("Bacteria", "Nil"),
    ],
  },
  {
    match: /stool/i,
    lines: [words("Colour", "Brown"), words("Consistency", "Formed"), words("Mucus", "Nil"), words("Blood", "Nil"), words("Pus cells", "0-5", "/HPF"), words("Red blood cells", "Nil", "/HPF"), words("Ova", "Not seen"), words("Cysts", "Not seen")],
  },
  { match: /electrolyte/i, lines: ELECTROLYTES },
  { match: /iron (profile|studies)|\btibc\b/i, lines: [num("Iron", "ug/dL", [65, 175], [50, 170]), num("TIBC", "ug/dL", [250, 450]), num("Transferrin saturation", "%", [20, 50])] },
  { match: /ferritin/i, lines: [num("Ferritin", "ng/mL", [30, 400], [13, 150])] },
  { match: /vitamin ?d|vit\.? ?d|25.?(oh|hydroxy)/i, lines: [num("Vitamin D (25-OH)", "ng/mL", [30, 100])] },
  { match: /b ?-?12|cobalamin/i, lines: [num("Vitamin B12", "pg/mL", [200, 900])] },
  { match: /(fasting|\bfbs\b).*(post|after|\bpp)|(\bpp\b|\bppbs\b).*(fasting|\bfbs\b)/i, lines: [FASTING, AFTER_FOOD] },
  { match: /fasting (blood )?(sugar|glucose)|(sugar|glucose).*fasting|\bfbs\b/i, not: /insulin/i, lines: [FASTING] },
  { match: /\bppbs\b|post ?-?prandial|after (food|meal)|(sugar|glucose).*\bpp\b/i, lines: [AFTER_FOOD] },
  { match: /\brbs\b|random.*(sugar|glucose)|(sugar|glucose).*random/i, lines: [num("Glucose, random", "mg/dL", [70, 140])] },
  { match: /dengue/i, lines: [words("Dengue NS1 antigen", "Negative"), words("Dengue IgM", "Negative"), words("Dengue IgG", "Negative")] },
  { match: /malaria|\bmp\b.*(smear|test)/i, lines: [words("Plasmodium vivax", "Negative"), words("Plasmodium falciparum", "Negative")] },
  { match: /widal/i, lines: [words("Salmonella typhi O", "Below 1:80"), words("Salmonella typhi H", "Below 1:160"), words("Salmonella paratyphi AH", "Below 1:160"), words("Salmonella paratyphi BH", "Below 1:160")] },
  { match: /typhi|typhoid/i, lines: [words("Typhoid IgM", "Negative"), words("Typhoid IgG", "Negative")] },
  { match: /blood group|abo\b/i, lines: [words("Blood group (ABO)", null), words("Rh type", null)] },
  { match: /\besr\b|sedimentation/i, lines: [ESR] },
  { match: /\bcrp\b|c.?reactive/i, lines: [num("C-reactive protein (CRP)", "mg/L", [null, 5])] },
  { match: /rheumatoid|\bra factor/i, lines: [num("Rheumatoid factor", "IU/mL", [null, 14])] },
  { match: /\baso\b|streptolysin/i, lines: [num("ASO", "IU/mL", [null, 200])] },
  { match: /pregnancy|\bupt\b/i, lines: [words("Urine pregnancy test (hCG)", null)] },
  { match: /\bhbsag\b|hepatitis b/i, lines: [words("HBsAg", "Non-reactive")] },
  { match: /\bhcv\b|hepatitis c/i, lines: [words("Anti-HCV", "Non-reactive")] },
  { match: /\bvdrl\b|\brpr\b/i, lines: [words("VDRL / RPR", "Non-reactive")] },
  { match: /bilirubin/i, not: /urine/i, lines: BILIRUBIN },
  { match: /creatinine/i, not: /urine|ratio|clearance/i, lines: [CREATININE] },
  { match: /uric/i, not: /urine/i, lines: [URIC] },
  { match: /\burea\b|\bbun\b/i, not: /urine|breath/i, lines: [UREA] },
  { match: /calcium/i, not: /urine|ioni[sz]ed|score/i, lines: [CALCIUM] },
  { match: /sgpt|\balt\b/i, lines: [SGPT] },
  { match: /sgot|\bast\b/i, lines: [SGOT] },
  { match: /ha?emoglobin|\bhb\b/i, not: /electrophoresis|urine/i, lines: [HB] },
  { match: /platelet/i, not: /function|aggreg/i, lines: [num("Platelet count", "lakh/uL", [1.5, 4.5])] },
  { match: /\bpsa\b|prostate/i, lines: [num("PSA, total", "ng/mL", [null, 4])] },
];

/** The ready format for a test, by its name. Any other test gets one row with its own name to fill. */
export function defaultFormat(testName: string): LabReportParam[] {
  const found = FORMATS.find((row) => row.match.test(testName) && !row.not?.test(testName));
  return (found?.lines ?? [words(testName, null)]).map((line) => ({ ...line }));
}

/**
 * The range that fits this patient. Adult ranges are left out for a child, and a range that differs
 * for men and women is left out when the sex is not known: no range is better than a wrong one.
 */
export function rangeFor(line: LabReportParam, patient: { age: number | null; gender?: string | null }) {
  const none = { low: null, high: null };
  if (patient.age != null && patient.age < 18) return none;
  if (line.femaleLow == null && line.femaleHigh == null) return { low: line.low, high: line.high };
  if (patient.gender === "female") return { low: line.femaleLow, high: line.femaleHigh };
  return patient.gender === "male" ? { low: line.low, high: line.high } : none;
}
