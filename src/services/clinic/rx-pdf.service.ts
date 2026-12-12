import { createRequire } from "node:module";
import PDFDocument from "pdfkit";
import type { ClinicRecord } from "../../repositories/clinic.repository.ts";
import type { AppointmentRecord } from "../../repositories/appointment.repository.ts";
import type { DigitalRx } from "../../domain.ts";
import { formatClinicDate } from "../../lib/dates.ts";

const require = createRequire(import.meta.url);
const fontFile = (pkg: string, file: string) => require.resolve(`@fontsource/${pkg}/files/${file}`);

/** The built-in PDF fonts only cover Latin, and patient names are often in Hindi or Gujarati. */
export const FONTS = {
  latin: fontFile("noto-sans-devanagari", "noto-sans-devanagari-latin-400-normal.woff"),
  devanagari: fontFile("noto-sans-devanagari", "noto-sans-devanagari-devanagari-400-normal.woff"),
  gujarati: fontFile("noto-sans-gujarati", "noto-sans-gujarati-gujarati-400-normal.woff"),
};
type Script = keyof typeof FONTS;

function scriptOf(char: string): Script | null {
  if (/[\u0900-\u097F]/.test(char)) return "devanagari";
  if (/[\u0A80-\u0AFF]/.test(char)) return "gujarati";
  if (/\s/.test(char)) return null;
  // Commas and digits exist only in the Latin file, so they must not stay with Indian-script text.
  return "latin";
}

/** Splits text at script changes. Spaces stay with the text before them. */
export function scriptRuns(text: string): Array<{ script: Script; text: string }> {
  const runs: Array<{ script: Script; text: string }> = [];
  for (const char of text) {
    const script = scriptOf(char);
    const last = runs[runs.length - 1];
    if (last && (script === null || script === last.script)) last.text += char;
    else runs.push({ script: script ?? "latin", text: char });
  }
  return runs;
}

export const BOLD = {
  latin: fontFile("noto-sans-devanagari", "noto-sans-devanagari-latin-700-normal.woff"),
  devanagari: fontFile("noto-sans-devanagari", "noto-sans-devanagari-devanagari-700-normal.woff"),
  gujarati: fontFile("noto-sans-gujarati", "noto-sans-gujarati-gujarati-700-normal.woff"),
};

const INK = "#0f2a27";
const MUTED = "#5b6f6a";
const LINE = "#dbe7e3";
const BRAND = "#0f766e";
const TINT = "#f1f8f6";

const TIMING: Record<string, string> = {
  after_food: "After food",
  before_food: "Before food",
  empty_stomach: "Empty stomach",
  bedtime: "At bedtime",
  with_food: "With food",
};

/**
 * Whether the server may fetch this logo URL: public https only, never this machine or a private
 * network. The URL comes from clinic settings, so it must not become a way to reach internal hosts.
 */
export function isSafeLogoUrl(raw: string | null | undefined) {
  if (!raw) return false;
  let url: URL;
  try {
    url = new URL(raw);
  } catch {
    return false;
  }
  if (url.protocol !== "https:" || url.username || url.password) return false;
  const host = url.hostname.toLowerCase().replace(/^\[|\]$/g, "");
  if (host === "localhost" || host.endsWith(".localhost") || host.endsWith(".internal") || host.endsWith(".local")) return false;
  // Any IP literal is refused (private, loopback, metadata ranges and the rest): logos live on named hosts.
  if (/^\d{1,3}(\.\d{1,3}){3}$/.test(host) || host.includes(":")) return false;
  return true;
}

const MAX_LOGO_BYTES = 2 * 1024 * 1024;

/** The clinic's logo as image bytes PDFKit can draw (PNG or JPEG), or null. Never blocks the PDF for long. */
export async function fetchLogo(url: string | null | undefined): Promise<Buffer | null> {
  if (!isSafeLogoUrl(url)) return null;
  try {
    const response = await fetch(url!, { signal: AbortSignal.timeout(2500), redirect: "error" });
    if (!response.ok) return null;
    const length = Number(response.headers.get("content-length") ?? 0);
    if (length > MAX_LOGO_BYTES) return null;
    const bytes = Buffer.from(await response.arrayBuffer());
    if (bytes.length > MAX_LOGO_BYTES) return null;
    const png = bytes.subarray(0, 4).equals(Buffer.from([0x89, 0x50, 0x4e, 0x47]));
    const jpg = bytes[0] === 0xff && bytes[1] === 0xd8;
    return png || jpg ? bytes : null;
  } catch {
    return null;
  }
}

export type RxDoctor = { name: string; qualification?: string | null; registrationNumber?: string | null; specialty?: string | null };

/**
 * The prescription a patient keeps: the clinic's letterhead with its logo, the doctor's
 * qualifications and registration, the patient and visit, vitals, the medicines as a table with
 * the dose in the patient's language, advice, follow-up date, and the doctor's signature line.
 */
export async function renderPrescriptionPdf(input: {
  clinic: ClinicRecord;
  appointment: AppointmentRecord;
  rx: DigitalRx;
  /** The patient's ABHA number or address, printed under the name when known. */
  abha?: { number: string | null; address: string | null } | null;
  doctor?: RxDoctor | null;
  /** Logo bytes already loaded (tests, samples); otherwise read from the clinic's logo URL. */
  logo?: Buffer | null;
}): Promise<Buffer> {
  const { clinic, appointment, rx } = input;
  const logo = input.logo !== undefined ? input.logo : await fetchLogo(clinic.logoUrl);
  const doctorName = input.doctor?.name ?? rx.doctorName ?? appointment.doctorName;
  return new Promise((resolve, reject) => {
    const doc = new PDFDocument({ size: "A4", margin: 0, info: { Title: `Prescription — ${appointment.patientName}`, Author: clinic.name } });
    const chunks: Buffer[] = [];
    doc.on("data", (chunk: Buffer) => chunks.push(chunk));
    doc.on("end", () => resolve(Buffer.concat(chunks)));
    doc.on("error", reject);
    for (const [name, file] of Object.entries(FONTS)) doc.registerFont(name, file);
    for (const [name, file] of Object.entries(BOLD)) doc.registerFont(`${name}-bold`, file);

    const W = 595.28;
    const H = 841.89;
    const M = 40;
    const inner = W - M * 2;

    /** Text in any script at a point; returns the height used. */
    const text = (value: string, x: number, y: number, opts: { size?: number; color?: string; bold?: boolean; width?: number; align?: "left" | "right" | "center" } = {}) => {
      const size = opts.size ?? 10;
      const runs = scriptRuns(value);
      doc.fontSize(size).fillColor(opts.color ?? INK);
      runs.forEach((run, index) => {
        doc.font(opts.bold ? `${run.script}-bold` : run.script);
        if (index === 0) doc.text(run.text, x, y, { width: opts.width, align: opts.align, continued: index < runs.length - 1, lineGap: 1.5 });
        else doc.text(run.text, { continued: index < runs.length - 1 });
      });
      return doc.y - y;
    };
    const label = (value: string, x: number, y: number, width?: number) => text(value.toUpperCase(), x, y, { size: 7.5, color: MUTED, bold: true, width });

    // --- Letterhead ---------------------------------------------------------------------------
    doc.rect(0, 0, W, 6).fill(BRAND);
    let y = 28;
    let textX = M;
    if (logo) {
      try {
        doc.image(logo, M, y, { fit: [58, 58] });
        textX = M + 70;
      } catch {
        textX = M;
      }
    }
    const leftWidth = inner * 0.58 - (textX - M);
    text(clinic.name, textX, y, { size: 18, bold: true, width: leftWidth });
    let ly = doc.y + 2;
    if (clinic.specialty) {
      text(clinic.specialty, textX, ly, { size: 9, color: BRAND, width: leftWidth });
      ly = doc.y + 1;
    }
    const contact = [clinic.address, clinic.phone ? `Phone ${clinic.phone}` : null].filter(Boolean).join("\n");
    if (contact) {
      text(contact, textX, ly, { size: 8.5, color: MUTED, width: leftWidth });
      ly = doc.y;
    }
    const rightX = M + inner * 0.6;
    const rightW = inner * 0.4;
    text(doctorName, rightX, y, { size: 13, bold: true, width: rightW, align: "right" });
    let ry = doc.y + 1;
    const doctorLines = [input.doctor?.qualification, input.doctor?.specialty, input.doctor?.registrationNumber ? `Reg. No. ${input.doctor.registrationNumber}` : null].filter(Boolean) as string[];
    for (const line of doctorLines) {
      text(line, rightX, ry, { size: 8.5, color: MUTED, width: rightW, align: "right" });
      ry = doc.y;
    }
    y = Math.max(ly, ry, logo ? 28 + 58 : 0) + 14;
    doc.moveTo(M, y).lineTo(W - M, y).lineWidth(1).strokeColor(LINE).stroke();
    y += 12;

    // --- Title band ---------------------------------------------------------------------------
    doc.rect(M, y, inner, 26).fill(BRAND);
    text("PRESCRIPTION", M + 12, y + 8, { size: 10, bold: true, color: "#ffffff" });
    const rxNo = `No. ${appointment.visitDate.replace(/-/g, "")}-${String(appointment.tokenNo).padStart(3, "0")}`;
    const dateLabel = formatClinicDate(appointment.visitDate, clinic.dateFormat, { monthStyle: "short" });
    text(`${rxNo}   ·   ${dateLabel}`, M + inner / 2, y + 8.5, { size: 9, color: "#e6f4f1", width: inner / 2 - 12, align: "right" });
    y += 34;

    // --- Patient details as a bordered grid ---------------------------------------------------------
    const gender = appointment.patientGender ? appointment.patientGender[0]!.toUpperCase() + appointment.patientGender.slice(1) : "—";
    const abhaLine = [input.abha?.number, input.abha?.address].filter(Boolean).join(" · ");
    const rows: Array<Array<[string, string, number]>> = [
      [
        ["Patient name", appointment.patientName, 0.46],
        ["Age", appointment.patientAge != null ? `${appointment.patientAge} years` : "—", 0.18],
        ["Sex", gender, 0.16],
        ["Token", `#${appointment.tokenNo}`, 0.2],
      ],
      ...(abhaLine ? [[["ABHA", abhaLine, 1] as [string, string, number]]] : []),
    ];
    for (const row of rows) {
      let x = M;
      const rowH = 32;
      for (const [key, value, share] of row) {
        const w = inner * share;
        doc.rect(x, y, w, rowH).lineWidth(0.7).strokeColor(LINE).stroke();
        label(key, x + 8, y + 6, w - 16);
        text(value, x + 8, y + 16, { size: 10, bold: key === "Patient name", width: w - 16 });
        x += w;
      }
      y += rowH;
    }
    y += 10;

    // --- Vitals on one line -------------------------------------------------------------------------
    const v = appointment.vitals;
    const vitals = v
      ? [
          v.bpSystolic ? `BP ${v.bpSystolic}/${v.bpDiastolic ?? "—"} mmHg` : null,
          v.pulse ? `Pulse ${v.pulse}/min` : null,
          v.spo2 ? `SpO2 ${v.spo2}%` : null,
          v.temperatureF ? `Temp ${v.temperatureF}°F` : null,
          v.weightKg ? `Weight ${v.weightKg} kg` : null,
        ].filter(Boolean)
      : [];
    if (vitals.length) {
      label("Vitals", M, y);
      text(vitals.join("     "), M, y + 11, { size: 10, width: inner });
      y = doc.y + 9;
    }

    const block = (title: string, body: string) => {
      label(title, M, y);
      const used = text(body, M, y + 11, { size: 10.5, width: inner });
      y += 11 + used + 9;
    };
    if (rx.complaints?.trim()) block("Chief complaints", rx.complaints.trim());
    if (rx.diagnosis?.trim()) block("Diagnosis", rx.diagnosis.trim());

    // --- Medicines table ----------------------------------------------------------------------------
    label("Medicines", M, y);
    y += 14;
    const cols = [
      { key: "No.", w: 30 },
      { key: "Medicine", w: inner * 0.34 },
      { key: "Morning", w: 52, center: true },
      { key: "Noon", w: 44, center: true },
      { key: "Night", w: 44, center: true },
      { key: "When", w: inner * 0.15 },
      { key: "Duration", w: 0 },
    ];
    cols[cols.length - 1]!.w = inner - cols.slice(0, -1).reduce((sum, col) => sum + col.w, 0);
    doc.rect(M, y, inner, 22).fill(TINT);
    doc.rect(M, y, inner, 22).lineWidth(0.7).strokeColor(LINE).stroke();
    let hx = M;
    for (const col of cols) {
      text(col.key, hx + 6, y + 7, { size: 8, bold: true, color: MUTED, width: col.w - 12, align: col.center ? "center" : "left" });
      hx += col.w;
    }
    y += 22;
    if (rx.medicines.length === 0) {
      doc.rect(M, y, inner, 28).lineWidth(0.7).strokeColor(LINE).stroke();
      text("As advised at the clinic", M + 8, y + 9, { size: 10, color: MUTED });
      y += 28;
    }
    rx.medicines.forEach((medicine, index) => {
      if (y > H - 200) {
        doc.addPage();
        y = M;
      }
      const startY = y + 6;
      let x = M;
      text(String(index + 1), x + 6, startY, { size: 10, color: MUTED, width: cols[0]!.w - 12 });
      x += cols[0]!.w;
      text(medicine.medicineName, x + 6, startY, { size: 10.5, bold: true, width: cols[1]!.w - 12 });
      let my = doc.y;
      const sub = [medicine.dosage?.trim(), medicine.instruction?.trim()].filter(Boolean).join(" · ");
      if (sub) {
        text(sub, x + 6, my + 1, { size: 8.5, color: MUTED, width: cols[1]!.w - 12 });
        my = doc.y;
      }
      x += cols[1]!.w;
      // Morning / noon / night from "1-0-1"; a four-dose or SOS pattern is written out in Morning.
      const parts = (medicine.pattern ?? "").split("-").map((part) => part.trim());
      const three = parts.length === 3 ? parts : null;
      const slots = three ?? [medicine.pattern?.trim() || "—", "", ""];
      slots.forEach((slot, slotIndex) => {
        const col = cols[2 + slotIndex]!;
        const shown = three ? (slot === "0" ? "—" : slot) : slot;
        text(shown, x + 4, startY, { size: 11, bold: shown !== "—", color: shown === "—" ? "#b4c2be" : INK, width: col.w - 8, align: "center" });
        x += col.w;
      });
      text(medicine.timing ? (TIMING[medicine.timing] ?? medicine.timing) : "—", x + 6, startY, { size: 9.5, width: cols[5]!.w - 12 });
      x += cols[5]!.w;
      text(medicine.days ? `${medicine.days} days` : medicine.duration || "—", x + 6, startY, { size: 9.5, width: cols[6]!.w - 12 });
      const rowEnd = Math.max(my, startY + 14) + 6;
      doc.rect(M, y, inner, rowEnd - y).lineWidth(0.7).strokeColor(LINE).stroke();
      y = rowEnd;
    });
    y += 12;

    // --- Advice as points ---------------------------------------------------------------------------
    if (rx.advice?.trim()) {
      label("Advice", M, y);
      y += 13;
      const points = rx.advice
        .split(/(?<=[.!?])\s+|\n+/)
        .map((point) => point.trim())
        .filter(Boolean);
      for (const point of points) {
        doc.circle(M + 3, y + 6, 1.8).fill(BRAND);
        const used = text(point, M + 12, y, { size: 10, width: inner - 12 });
        y += used + 2;
      }
      y += 4;
    }
    // Next visit on the left, the doctor's signature on the right, on one line above the footer.
    if (y + 56 > H - 58) {
      doc.addPage();
      y = M;
    }
    const rowY = y + 6;
    if (rx.followUpDays && rx.followUpDays > 0) {
      const due = new Date(`${appointment.visitDate}T00:00:00Z`);
      due.setUTCDate(due.getUTCDate() + rx.followUpDays);
      const dueLabel = formatClinicDate(due.toISOString().slice(0, 10), clinic.dateFormat, { monthStyle: "short" });
      doc.roundedRect(M, rowY, inner * 0.5, 34, 4).lineWidth(0.8).strokeColor(BRAND).stroke();
      text("Next visit", M + 12, rowY + 11.5, { size: 9, bold: true, color: BRAND });
      text(`${dueLabel}  (after ${rx.followUpDays} days)`, M + 74, rowY + 11, { size: 10.5, bold: true, width: inner * 0.5 - 84 });
    }
    const signY = rowY + 22;
    doc.moveTo(W - M - 170, signY).lineTo(W - M, signY).lineWidth(0.8).strokeColor(INK).stroke();
    text(doctorName, W - M - 170, signY + 6, { size: 10, bold: true, width: 170, align: "center" });
    if (input.doctor?.registrationNumber) text(`Reg. No. ${input.doctor.registrationNumber}`, W - M - 170, doc.y, { size: 8, color: MUTED, width: 170, align: "center" });

    doc.rect(0, H - 54, W, 54).fill(TINT);
    text("Take the medicines as written and finish the full course. Contact the clinic if symptoms get worse or you notice side effects.", M, H - 44, { size: 8.5, color: MUTED, width: inner });
    text(`${clinic.name}${clinic.phone ? ` · ${clinic.phone}` : ""} · Prescription made with ClinicTurn`, M, H - 28, { size: 8, color: MUTED, width: inner });
    doc.end();
  });
}
