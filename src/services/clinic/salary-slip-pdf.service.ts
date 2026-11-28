import { createRequire } from "node:module";
import PDFDocument from "pdfkit";
import type { MonthSummary } from "../../lib/attendance-rules.ts";
import type { ClinicRecord } from "../../repositories/clinic.repository.ts";
import { fetchLogo } from "./rx-pdf.service.ts";

const require = createRequire(import.meta.url);
const fontFile = (file: string) => require.resolve(`@fontsource/noto-sans-devanagari/files/${file}`);
const REGULAR = fontFile("noto-sans-devanagari-latin-400-normal.woff");
const BOLD = fontFile("noto-sans-devanagari-latin-700-normal.woff");

const INK = "#0f2a27";
const MUTED = "#5b6f6a";
const LINE = "#dbe7e3";
const BRAND = "#0b6b5f";
const TINT = "#eef6f4";

const rupees = (value: number) => `Rs. ${Math.round(value).toLocaleString("en-IN")}`;

/** "45,250" → "Forty-five thousand two hundred fifty rupees only", the way pay slips say it. */
function inWords(amount: number) {
  const ones = ["", "one", "two", "three", "four", "five", "six", "seven", "eight", "nine", "ten", "eleven", "twelve", "thirteen", "fourteen", "fifteen", "sixteen", "seventeen", "eighteen", "nineteen"];
  const tens = ["", "", "twenty", "thirty", "forty", "fifty", "sixty", "seventy", "eighty", "ninety"];
  const two = (n: number) => (n < 20 ? ones[n]! : `${tens[Math.floor(n / 10)]}${n % 10 ? `-${ones[n % 10]}` : ""}`);
  const three = (n: number) => [n >= 100 ? `${ones[Math.floor(n / 100)]} hundred` : "", n % 100 ? two(n % 100) : ""].filter(Boolean).join(" ");
  let n = Math.round(amount);
  if (n === 0) return "Zero rupees only";
  const parts: string[] = [];
  const crore = Math.floor(n / 10_000_000);
  n %= 10_000_000;
  const lakh = Math.floor(n / 100_000);
  n %= 100_000;
  const thousand = Math.floor(n / 1000);
  n %= 1000;
  if (crore) parts.push(`${three(crore)} crore`);
  if (lakh) parts.push(`${two(lakh)} lakh`);
  if (thousand) parts.push(`${two(thousand)} thousand`);
  if (n) parts.push(three(n));
  const text = `${parts.join(" ")} rupees only`;
  return text.charAt(0).toUpperCase() + text.slice(1);
}

export type SalarySlipInput = {
  clinic: ClinicRecord;
  person: { name: string; role: string; email: string; mobile: string | null; joinedOn: string | null; idLine: string | null };
  month: string;
  summary: MonthSummary;
  pay: { salary: number; workingDays: number; perDay: number; lines: Array<{ label: string; days: number; amount: number }>; deductions: number; net: number };
  generatedOn: string;
};

/** A one-page A4 salary slip: clinic letterhead, the person, the month's attendance, pay and net. */
export async function renderSalarySlipPdf(input: SalarySlipInput): Promise<Buffer> {
  const { clinic, person, summary, pay } = input;
  const logo = await fetchLogo(clinic.logoUrl).catch(() => null);
  const monthLabel = new Date(`${input.month}-01T00:00:00Z`).toLocaleDateString("en-IN", { month: "long", year: "numeric", timeZone: "UTC" });
  return new Promise((resolve, reject) => {
    const doc = new PDFDocument({ size: "A4", margin: 0, info: { Title: `Salary slip — ${person.name} — ${monthLabel}`, Author: clinic.name } });
    const chunks: Buffer[] = [];
    doc.on("data", (chunk: Buffer) => chunks.push(chunk));
    doc.on("end", () => resolve(Buffer.concat(chunks)));
    doc.on("error", reject);
    doc.registerFont("r", REGULAR);
    doc.registerFont("b", BOLD);
    const W = 595.28;
    const M = 44;
    const inner = W - M * 2;
    const t = (value: string, x: number, y: number, o: { size?: number; bold?: boolean; color?: string; width?: number; align?: "left" | "right" | "center" } = {}) => {
      doc.font(o.bold ? "b" : "r").fontSize(o.size ?? 10).fillColor(o.color ?? INK).text(value, x, y, { width: o.width, align: o.align, lineGap: 1.5 });
    };

    // Letterhead
    doc.rect(0, 0, W, 6).fill(BRAND);
    let y = 34;
    let textX = M;
    if (logo) {
      try {
        doc.image(logo, M, y, { fit: [48, 48] });
        textX = M + 60;
      } catch {
        // A logo pdfkit cannot read is left out.
      }
    }
    t(clinic.name, textX, y, { size: 17, bold: true });
    t([clinic.address, clinic.phone ? `Phone ${clinic.phone}` : null].filter(Boolean).join("  ·  "), textX, y + 24, { size: 9, color: MUTED, width: inner - (textX - M) - 150 });
    t("SALARY SLIP", W - M - 150, y + 2, { size: 13, bold: true, color: BRAND, width: 150, align: "right" });
    t(monthLabel, W - M - 150, y + 22, { size: 10, color: MUTED, width: 150, align: "right" });
    y += 68;
    doc.moveTo(M, y).lineTo(W - M, y).lineWidth(1).strokeColor(LINE).stroke();
    y += 16;

    // The person
    const field = (label: string, value: string, x: number, yy: number, width: number) => {
      t(label, x, yy, { size: 8.5, color: MUTED, width });
      t(value, x, yy + 12, { size: 10.5, bold: true, width });
    };
    const col = inner / 3;
    field("Employee", person.name, M, y, col - 10);
    field("Role", person.role === "receptionist" ? "Reception" : person.role === "doctor" ? "Doctor" : person.role, M + col, y, col - 10);
    field("Joined", person.joinedOn ? new Date(`${person.joinedOn}T00:00:00Z`).toLocaleDateString("en-IN", { day: "numeric", month: "short", year: "numeric", timeZone: "UTC" }) : "—", M + col * 2, y, col - 10);
    y += 36;
    field("Email", person.email, M, y, col - 10);
    field("Mobile", person.mobile ?? "—", M + col, y, col - 10);
    field("ID", person.idLine ?? "—", M + col * 2, y, col - 10);
    y += 46;

    // Attendance
    doc.roundedRect(M, y, inner, 70, 8).fill(TINT);
    t("ATTENDANCE", M + 14, y + 10, { size: 8.5, bold: true, color: BRAND });
    const stats: Array<[string, string]> = [
      ["Working days", String(pay.workingDays)],
      ["Present", String(summary.present)],
      ["Late", String(summary.late)],
      ["Half days", String(summary.half)],
      ["Leave", String(summary.leave)],
      ["Absent", String(summary.absent)],
    ];
    const cell = (inner - 28) / stats.length;
    stats.forEach(([label, value], index) => {
      t(value, M + 14 + cell * index, y + 28, { size: 15, bold: true, width: cell });
      t(label, M + 14 + cell * index, y + 48, { size: 8.5, color: MUTED, width: cell });
    });
    y += 90;

    // Pay table
    const row = (label: string, detail: string, amount: string, opts: { bold?: boolean; color?: string } = {}) => {
      t(label, M + 12, y, { size: 10, bold: opts.bold, color: opts.color, width: inner * 0.5 });
      t(detail, M + inner * 0.5, y, { size: 9.5, color: MUTED, width: inner * 0.25 });
      t(amount, M + inner * 0.75, y, { size: 10, bold: opts.bold, color: opts.color, width: inner * 0.25 - 12, align: "right" });
      y += 20;
      doc.moveTo(M, y - 5).lineTo(W - M, y - 5).lineWidth(0.6).strokeColor(LINE).stroke();
    };
    doc.rect(M, y - 4, inner, 22).fill("#f6faf9");
    t("Earnings and deductions", M + 12, y, { size: 9, bold: true, color: MUTED });
    t("Days", M + inner * 0.5, y, { size: 9, bold: true, color: MUTED });
    t("Amount", M + inner * 0.75, y, { size: 9, bold: true, color: MUTED, width: inner * 0.25 - 12, align: "right" });
    y += 24;
    row("Monthly salary", `${pay.workingDays} days · ${rupees(pay.perDay)}/day`, rupees(pay.salary), { bold: true });
    if (pay.lines.length === 0) row("No deductions", "Full attendance", rupees(0), { color: MUTED });
    for (const line of pay.lines) row(`Less: ${line.label}`, `${line.days} ${line.days === 1 ? "day" : "days"}`, `- ${rupees(line.amount)}`, { color: "#b42318" });
    y += 8;

    // Net
    doc.roundedRect(M, y, inner, 54, 8).fill(BRAND);
    t("NET PAY", M + 16, y + 10, { size: 9, bold: true, color: "#cfe9e4" });
    t(inWords(pay.net), M + 16, y + 26, { size: 9.5, color: "#ffffff", width: inner * 0.62 });
    t(rupees(pay.net), M + inner * 0.55, y + 14, { size: 20, bold: true, color: "#ffffff", width: inner * 0.45 - 16, align: "right" });
    y += 76;

    t(`Rules: a working day's pay is the salary over ${pay.workingDays} working days. ${pay.lines.length ? "Deductions are shown above." : ""}`, M, y, { size: 8.5, color: MUTED, width: inner });
    y += 50;
    doc.moveTo(M, y).lineTo(M + 160, y).lineWidth(0.8).strokeColor(INK).stroke();
    doc.moveTo(W - M - 160, y).lineTo(W - M, y).lineWidth(0.8).strokeColor(INK).stroke();
    t("Employee signature", M, y + 6, { size: 9, color: MUTED });
    t(`For ${clinic.name}`, W - M - 160, y + 6, { size: 9, color: MUTED, width: 160, align: "right" });

    t(`Generated on ${input.generatedOn} with ClinicTurn. This is a computer-made slip.`, M, 800, { size: 8, color: MUTED, width: inner, align: "center" });
    doc.end();
  });
}
