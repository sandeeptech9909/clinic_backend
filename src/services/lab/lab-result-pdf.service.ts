import type { LabReportDesign } from "../../repositories/lab.repository.ts";
import type { ClinicRecord } from "../../repositories/clinic.repository.ts";
import { formatClinicDate } from "../../lib/dates.ts";
import { letterheadDocument, LINE, MUTED } from "../shared/letterhead-pdf.ts";

const HIGH = "#b42318";
const LOW = "#b45309";

export type LabResultLine = {
  name: string;
  value: string;
  unit?: string | null;
  /** The lab's own normal range. Numbers draw the range bar; `rangeText` is for words ("Negative"). */
  low?: number | null;
  high?: number | null;
  rangeText?: string | null;
  method?: string | null;
};
export type LabResultSection = { title: string; sample?: string | null; lines: LabResultLine[]; note?: string | null };

const NOTHING_FOUND = /^(nil|negative|non[- ]?reactive|not (seen|detected|found)|no growth|absent|none)$/i;

/** A result in words against the lab's normal words: "Positive" for "Negative", "10-15" for "0-5", "1:160" for "Below 1:80". */
function wordFlag(value: string, normal: string): "high" | "abnormal" | "normal" | null {
  if (NOTHING_FOUND.test(normal)) return NOTHING_FOUND.test(value) ? "normal" : "abnormal";
  const top = (text: string) => text.match(/^\d+(?:\s*[-–]\s*(\d+))?$/);
  const usual = top(normal);
  const seen = top(value);
  if (usual?.[1] && seen) return Number(seen[1] ?? value) > Number(usual[1]) ? "high" : "normal";
  const below = normal.match(/^below 1:(\d+)$/i);
  const titre = value.match(/^1:(\d+)$/);
  if (below && titre) return Number(titre[1]) >= Number(below[1]) ? "high" : "normal";
  return null;
}

/** Compares with the lab's own range only. What cannot be compared for sure (a colour, "<5") is not flagged. */
export function resultFlag(line: LabResultLine): "high" | "low" | "abnormal" | "normal" | null {
  if (line.rangeText?.trim()) return line.value.trim() ? wordFlag(line.value.trim(), line.rangeText.trim()) : null;
  const text = line.value.trim().replace(/,/g, "");
  if (!/^-?\d+(\.\d+)?$/.test(text) || (line.low == null && line.high == null)) return null;
  const value = Number(text);
  if (line.high != null && value > line.high) return "high";
  if (line.low != null && value < line.low) return "low";
  return "normal";
}

const number = (value: number) => value.toLocaleString("en-IN", { maximumFractionDigits: 4 });
/** The PDF font has no micro sign (it prints as an empty box), so units use the usual "u": uL, ug. */
const plainUnit = (unit: string) => unit.replace(/[\u00B5\u03BC]/g, "u");
const rangeWords = (line: LabResultLine) =>
  line.rangeText?.trim() ||
  (line.low != null && line.high != null ? `${number(line.low)} – ${number(line.high)}` : line.high != null ? `Up to ${number(line.high)}` : line.low != null ? `${number(line.low)} or more` : "—");

/** A diagnostic lab's result report, in its own letterhead, colour and signatures. */
export function renderLabResultPdf(input: {
  lab: ClinicRecord;
  logo?: Buffer | null;
  design?: LabReportDesign;
  reportNo: string;
  patient: { name: string; age: number | null; gender?: string | null; referredBy?: string | null };
  collectedAt: string;
  reportedAt: string;
  visitDate: string;
  /** Sent again after a change: the page says so, as the first copy may still be around. */
  corrected?: boolean;
  sections: LabResultSection[];
}): Promise<Buffer> {
  const { lab, patient } = input;
  const design = input.design ?? {};
  const bar = design.rangeBar !== false;
  const date = formatClinicDate(input.visitDate, lab.dateFormat, { monthStyle: "short" });
  const all = input.sections.flatMap((section) => section.lines);
  const outside = all.filter((line) => ["high", "low", "abnormal"].includes(resultFlag(line) ?? ""));
  const page = letterheadDocument({
    title: `Lab report ${input.reportNo}`,
    accent: design.accent,
    head: {
      name: lab.name,
      tagline: design.tagline || lab.specialty || "Diagnostic laboratory",
      address: lab.address || null,
      phone: lab.phone || null,
      extra: design.headerLines ?? [],
      logo: input.logo ?? null,
    },
    right: { title: "LAB REPORT", titleSize: 16, lines: [`No. ${input.reportNo}`, date, ...(input.corrected ? ["Corrected report"] : [])] },
    band: { label: input.sections.length === 1 ? input.sections[0]!.title : "Test results", // Repeated on every further page, so a loose page still says whose it is.
      meta: `${patient.name} · No. ${input.reportNo} · ${all.length} result${all.length === 1 ? "" : "s"}` },
    footer: {
      note: design.footerNote || "Results relate only to the sample tested. Please discuss them with your doctor.",
      line: `${lab.name}${lab.phone ? ` · ${lab.phone}` : ""} · Made with ClinicTurn`,
    },
  });

  page.grid([
    [
      { label: "Patient name", value: patient.name, share: 0.44, strong: true },
      { label: "Age / sex", value: [patient.age != null ? `${patient.age} years` : null, patient.gender ? patient.gender[0]!.toUpperCase() + patient.gender.slice(1) : null].filter(Boolean).join(" · ") || "—", share: 0.28 },
      { label: "Referred by", value: patient.referredBy || "Self", share: 0.28 },
    ],
    [
      { label: "Sample collected", value: input.collectedAt, share: 0.44 },
      { label: "Reported", value: input.reportedAt, share: 0.28 },
      { label: "Marked results", value: outside.length ? `${outside.length} of ${all.length}` : "None", share: 0.28, strong: true, tone: outside.length ? HIGH : page.accent },
    ],
  ]);

  const barW = 86;
  for (const section of input.sections) {
    page.ensure(90);
    page.section(section.title, section.sample ? `Sample: ${section.sample}` : null);
    // The table prints what is certain; the bars are drawn over their empty column, row by row.
    for (let index = 0; index < section.lines.length; index += 1) {
      const line = section.lines[index]!;
      const columns = [page.inner - (bar ? 330 : 240), 100, 60, bar ? 74 : 80, ...(bar ? [barW + 10] : [])];
      const sub = design.showMethod && line.method ? line.method : null;
      const flag = resultFlag(line);
      const tone = flag === "high" || flag === "abnormal" ? HIGH : flag === "low" ? LOW : undefined;
      const drawBar = bar && flag !== null && !line.rangeText && line.low != null && line.high != null && line.high > line.low;
      // Words ("Pale yellow", "Below 1:160") take the empty space beside them, then a second line.
      const valueW = tone && flag !== "abnormal" ? 58 : columns[1]! + (line.unit ? 0 : columns[2]!) - 14;
      const rangeW = columns[3]! + (bar && !drawBar ? barW + 10 : 0) - 12;
      const rowH = Math.max(
        23,
        3 + page.heightOf(line.name, 10, columns[0]! - 12, Boolean(tone)) + (sub ? page.heightOf(sub, 7.5, columns[0]! - 12) : 0),
        3 + page.heightOf(line.value, 10.5, valueW, true),
        4 + page.heightOf(rangeWords(line), 9, rangeW),
      );
      const header = () => {
        page.doc.rect(page.M, page.y, page.inner, 20).fill(page.tint);
        let x = page.M;
        ["Test", "Result", "Unit", "Normal range", ...(bar ? [""] : [])].forEach((word, column) => {
          page.text(word || " ", x + 8, page.y + 6, { size: 8, bold: true, color: MUTED, width: columns[column]! - 8 });
          x += columns[column]!;
        });
        page.y += 20;
      };
      if (page.ensure(rowH + (index ? 0 : 20)) || index === 0) header();
      const y = page.y;
      if (tone) page.doc.rect(page.M, y, 3, rowH).fill(tone);
      let x = page.M;
      page.text(line.name, x + 8, y + 6, { size: 10, bold: Boolean(tone), width: columns[0]! - 12 });
      if (sub) page.text(sub, x + 8, page.doc.y, { size: 7.5, color: MUTED, width: columns[0]! - 12 });
      x += columns[0]!;
      page.text(line.value, x + 8, y + 5.5, { size: 10.5, bold: true, color: tone, width: valueW });
      if (flag === "high" || flag === "low") page.text(flag.toUpperCase(), x + 68, y + 7.5, { size: 7.5, bold: true, color: tone, width: 32 });
      x += columns[1]!;
      page.text(plainUnit(line.unit || " "), x + 8, y + 6.5, { size: 9, color: MUTED, width: columns[2]! - 8 });
      x += columns[2]!;
      page.text(rangeWords(line), x + 8, y + 6.5, { size: 9, width: rangeW });
      x += columns[3]!;
      if (drawBar && line.low != null && line.high != null) {
        const by = y + 11;
        // The normal range fills the middle half; a value far outside stops at the edge.
        const place = 0.25 + ((Number(line.value.replace(/,/g, "")) - line.low) / (line.high - line.low)) * 0.5;
        page.doc.roundedRect(x + 4, by, barW, 4, 2).fill(LINE);
        page.doc.rect(x + 4 + barW * 0.25, by, barW * 0.5, 4).fill(page.accent);
        page.doc.circle(x + 4 + barW * Math.min(0.97, Math.max(0.03, place)), by + 2, 4).lineWidth(1.5).fillAndStroke(tone ?? page.accent, "#ffffff");
      }
      page.y = y + rowH;
      page.doc.moveTo(page.M, page.y).lineTo(page.M + page.inner, page.y).lineWidth(0.6).strokeColor(LINE).stroke();
    }
    page.y += 10;
    if (section.note) page.note("Note", section.note);
  }
  page.ensure(84);
  page.text("— End of report —", page.M, page.y + 2, { size: 8.5, color: MUTED, width: page.inner, align: "center" });
  page.y += 14;
  const signatories = design.signatories?.length ? design.signatories : [{ name: "", role: "Authorised signatory" }];
  page.signatures(signatories.map((row) => ({ label: row.role, name: row.name || null })));
  return page.finish();
}
