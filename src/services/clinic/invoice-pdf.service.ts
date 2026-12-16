import { createRequire } from "node:module";
import PDFDocument from "pdfkit";
import type { ClinicRecord } from "../../repositories/clinic.repository.ts";
import type { AppointmentRecord } from "../../repositories/appointment.repository.ts";
import { formatClinicDate } from "../../lib/dates.ts";
import { scriptRuns } from "./rx-pdf.service.ts";

const require = createRequire(import.meta.url);
const fontFile = (pkg: string, file: string) => require.resolve(`@fontsource/${pkg}/files/${file}`);

const FONTS = {
  latin: fontFile("noto-sans-devanagari", "noto-sans-devanagari-latin-400-normal.woff"),
  devanagari: fontFile("noto-sans-devanagari", "noto-sans-devanagari-devanagari-400-normal.woff"),
  gujarati: fontFile("noto-sans-gujarati", "noto-sans-gujarati-gujarati-400-normal.woff"),
};

export type InvoiceLine = { description: string; amountInr: number };

/** Tax invoice / receipt / credit note PDF for a visit (clinic branding + optional GSTIN). */
export function renderInvoicePdf(input: {
  clinic: ClinicRecord;
  appointment: AppointmentRecord;
  lines: InvoiceLine[];
  /** Gross amount already collected (includes tax when gstRate > 0 and amount is tax-inclusive). Credit notes pass a positive magnitude. */
  totalInr: number;
  paymentMode?: string | null;
  /** Full settlement vs online advance only vs credit note after refund. */
  kind?: "full" | "advance" | "credit_note";
  /** Override derived number (register / credit note serial). */
  documentNo?: string | null;
  /** Original invoice number when rendering a credit note. */
  relatesToDocumentNo?: string | null;
  /** Printed under the doctor's name: money receipts must show it too (IMC Regulations 2002, 1.4.1). */
  registrationNumber?: string | null;
}): Promise<Buffer> {
  const { clinic, appointment, lines, totalInr, paymentMode } = input;
  const kind = input.kind ?? "full";
  const absTotal = Math.abs(totalInr);
  const rate =
    (kind === "full" || kind === "credit_note") && clinic.gstRatePercent > 0 && clinic.gstin
      ? clinic.gstRatePercent
      : 0;
  const prefix = (clinic.invoicePrefix?.trim() || "INV").replace(/[^A-Za-z0-9-]/g, "").slice(0, 12) || "INV";
  const invoiceNo =
    input.documentNo?.trim() ||
    `${prefix}-${appointment.visitDate.replaceAll("-", "")}-${appointment.tokenNo}${kind === "advance" ? "-A" : kind === "credit_note" ? "-CN" : ""}`;
  const legal = clinic.legalName?.trim() || clinic.name;

  // Amounts on desk are tax-inclusive when a rate is set.
  const taxable = rate > 0 ? Math.round((absTotal / (1 + rate / 100)) * 100) / 100 : absTotal;
  const gstAmount = rate > 0 ? Math.round((absTotal - taxable) * 100) / 100 : 0;
  const cgst = Math.round((gstAmount / 2) * 100) / 100;
  const sgst = Math.round((gstAmount - cgst) * 100) / 100;
  const docTitle =
    kind === "advance"
      ? "Advance receipt"
      : kind === "credit_note"
        ? clinic.gstin
          ? "Credit Note"
          : "Refund note"
        : clinic.gstin
          ? "Tax Invoice"
          : "Payment Receipt";

  return new Promise((resolve, reject) => {
    const doc = new PDFDocument({
      size: "A4",
      margin: 48,
      info: { Title: `${docTitle} ${invoiceNo}`, Author: clinic.name },
    });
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

    write(legal, 18);
    if (clinic.gstin) write(`GSTIN: ${clinic.gstin}`, 10, "#5b6f6a");
    if (clinic.address) write(clinic.address, 10, "#5b6f6a");
    if (clinic.phone) write(clinic.phone, 10, "#5b6f6a");
    doc.moveDown(0.6);
    doc.moveTo(48, doc.y).lineTo(547, doc.y).strokeColor("#dce9e3").stroke();
    doc.moveDown(0.6);

    write(docTitle, 14);
    const noLabel =
      kind === "credit_note" ? "Credit note" : clinic.gstin && kind === "full" ? "Invoice" : "Receipt";
    write(`${noLabel} no: ${invoiceNo}`, 10, "#5b6f6a");
    if (kind === "credit_note" && input.relatesToDocumentNo) {
      write(`Against invoice: ${input.relatesToDocumentNo}`, 10, "#5b6f6a");
    }
    write(`Date: ${formatClinicDate(appointment.visitDate, clinic.dateFormat, { monthStyle: "short" })}`, 10, "#5b6f6a");
    write(`Token: ${appointment.tokenNo}`, 10, "#5b6f6a");
    doc.moveDown(0.5);
    write(`Patient: ${appointment.patientName}${appointment.patientAge !== null ? `, ${appointment.patientAge} yrs` : ""}`);
    write(`Doctor / counter: ${appointment.doctorName}`);
    if (input.registrationNumber?.trim()) write(`Reg. No. ${input.registrationNumber.trim()}`, 10, "#5b6f6a");
    if (paymentMode) write(`Payment mode: ${paymentMode.toUpperCase()}`);

    doc.moveDown(0.8);
    write("Particulars", 9, "#5b6f6a");
    doc.moveDown(0.2);
    for (const line of lines) {
      const left = 48;
      const y = doc.y;
      const amount = kind === "credit_note" ? -Math.abs(line.amountInr) : line.amountInr;
      write(line.description || "Consultation");
      doc.font("latin").fontSize(11).fillColor("#102f2b").text(`₹${amount.toLocaleString("en-IN")}`, left, y, {
        width: 499,
        align: "right",
      });
      doc.moveDown(0.3);
    }

    doc.moveDown(0.4);
    doc.moveTo(48, doc.y).lineTo(547, doc.y).strokeColor("#dce9e3").stroke();
    doc.moveDown(0.5);

    if (rate > 0 && clinic.gstin) {
      const sign = kind === "credit_note" ? -1 : 1;
      write(`Taxable value: ₹${(sign * taxable).toLocaleString("en-IN")}`, 10, "#5b6f6a");
      write(`CGST (${rate / 2}%): ₹${(sign * cgst).toLocaleString("en-IN")}`, 10, "#5b6f6a");
      write(`SGST (${rate / 2}%): ₹${(sign * sgst).toLocaleString("en-IN")}`, 10, "#5b6f6a");
      doc.moveDown(0.3);
    }
    write(
      kind === "advance"
        ? `Advance paid: ₹${absTotal.toLocaleString("en-IN")}`
        : kind === "credit_note"
          ? `Credit amount: ₹${absTotal.toLocaleString("en-IN")}`
          : `Total paid: ₹${absTotal.toLocaleString("en-IN")}`,
      13,
    );
    if (kind === "advance") {
      doc.moveDown(0.3);
      write("Any remaining fee is still Due at the desk.", 10, "#5b6f6a");
    }
    if (kind === "credit_note") {
      doc.moveDown(0.3);
      write("Refund issued outside ClinicTurn. This note reverses the original receipt.", 10, "#5b6f6a");
    }

    doc.moveDown(1.5);
    write(
      kind === "credit_note"
        ? "This is a computer-generated credit note."
        : clinic.gstin && kind === "full"
          ? "This is a computer-generated tax invoice."
          : "This is a computer-generated receipt.",
      9,
      "#5b6f6a",
    );
    doc.end();
  });
}
