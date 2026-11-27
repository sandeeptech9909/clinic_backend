import { createRequire } from "node:module";
import { localDoseLine } from "../../lib/rx-language.ts";
import PDFDocument from "pdfkit";
import type { ClinicRecord } from "../../repositories/clinic.repository.ts";
import type { AppointmentRecord } from "../../repositories/appointment.repository.ts";
import type { DigitalRx } from "../../domain.ts";
import { formatClinicDate } from "../../lib/dates.ts";

const require = createRequire(import.meta.url);
const fontFile = (pkg: string, file: string) => require.resolve(`@fontsource/${pkg}/files/${file}`);

/** The built-in PDF fonts only cover Latin, and patient names are often in Hindi or Gujarati. */
const FONTS = {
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

export function renderPrescriptionPdf(input: {
  clinic: ClinicRecord;
  appointment: AppointmentRecord;
  rx: DigitalRx;
  /** The patient's ABHA number or address, printed under the name when known. */
  abha?: { number: string | null; address: string | null } | null;
}): Promise<Buffer> {
  const { clinic, appointment, rx } = input;
  return new Promise((resolve, reject) => {
    const doc = new PDFDocument({ size: "A4", margin: 48, info: { Title: "Prescription", Author: clinic.name } });
    const chunks: Buffer[] = [];
    doc.on("data", (chunk: Buffer) => chunks.push(chunk));
    doc.on("end", () => resolve(Buffer.concat(chunks)));
    doc.on("error", reject);
    for (const [name, file] of Object.entries(FONTS)) doc.registerFont(name, file);

    const write = (text: string, size = 11, color = "#102f2b") => {
      const runs = scriptRuns(text);
      doc.fontSize(size).fillColor(color);
      runs.forEach((run, index) => {
        doc.font(run.script).text(run.text, { continued: index < runs.length - 1 });
      });
    };
    const heading = (text: string) => {
      doc.moveDown(0.8);
      write(text.toUpperCase(), 9, "#5b6f6a");
      doc.moveDown(0.2);
    };

    write(clinic.name, 18);
    if (clinic.address) write(clinic.address, 10, "#5b6f6a");
    if (clinic.phone) write(clinic.phone, 10, "#5b6f6a");
    doc.moveDown(0.6);
    doc.moveTo(48, doc.y).lineTo(547, doc.y).strokeColor("#dce9e3").stroke();
    doc.moveDown(0.6);

    write(`Patient: ${appointment.patientName}${appointment.patientAge !== null ? `, ${appointment.patientAge} yrs` : ""}`);
    if (input.abha?.number || input.abha?.address) write(`ABHA: ${[input.abha.number, input.abha.address].filter(Boolean).join(" · ")}`, 10, "#5b6f6a");
    write(`Doctor: ${rx.doctorName ?? appointment.doctorName}`);
    write(`Date: ${formatClinicDate(appointment.visitDate, clinic.dateFormat, { monthStyle: "short" })}`);

    if (rx.diagnosis?.trim()) {
      heading("Diagnosis");
      write(rx.diagnosis.trim());
    }
    heading("Medicines");
    if (rx.medicines.length === 0) write("As advised at the clinic");
    rx.medicines.forEach((medicine, index) => {
      const detail = [medicine.dosage, medicine.duration, medicine.instruction].map((part) => part.trim()).filter(Boolean).join(" · ");
      write(`${index + 1}. ${medicine.medicineName}`);
      if (detail) write(`    ${detail}`, 10, "#5b6f6a");
      // The same dose in the patient's language, from the structured dose (not a translation guess).
      const local = localDoseLine(medicine, rx.language);
      if (local) write(`    ${local}`, 11, "#0f766e");
    });
    if (rx.advice?.trim()) {
      heading("Advice");
      write(rx.advice.trim());
    }
    if (rx.followUpDays && rx.followUpDays > 0) {
      heading("Follow-up");
      write(`In ${rx.followUpDays} days`);
    }
    doc.moveDown(2);
    write("Please follow your doctor's advice. Contact the clinic if your symptoms get worse.", 9, "#5b6f6a");
    doc.end();
  });
}
