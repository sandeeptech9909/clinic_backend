import type { ClinicRecord } from "../../repositories/clinic.repository.ts";
import type { AppointmentRecord } from "../../repositories/appointment.repository.ts";
import { formatClinicDate } from "../../lib/dates.ts";
import { rupeesInWords } from "../../lib/rupees-in-words.ts";
import { letterheadDocument } from "../shared/letterhead-pdf.ts";

const MODE_WORDS: Record<string, string> = { cash: "Cash", upi: "UPI", card: "Card", online: "Online", free: "No charge" };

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
  /** The clinic's or lab's own logo; without one the letterhead shows its initials. */
  logo?: Buffer | null;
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

  const money = (value: number) => `${value < 0 ? "− " : ""}₹${Math.abs(value).toLocaleString("en-IN", { maximumFractionDigits: 2 })}`;
  const date = formatClinicDate(appointment.visitDate, clinic.dateFormat, { monthStyle: "short" });
  const isLab = clinic.kind === "lab";
  const creditNote = kind === "credit_note";
  const free = kind === "full" && appointment.paymentStatus === "free";
  const mode = paymentMode ? (MODE_WORDS[paymentMode.toLowerCase()] ?? paymentMode.toUpperCase()) : null;
  const status = creditNote ? "Refunded" : free ? "No charge" : kind === "advance" ? "Advance paid" : "Paid";
  const documentWord = creditNote ? "credit note" : clinic.gstin && kind === "full" ? "tax invoice" : "receipt";

  const page = letterheadDocument({
    title: `${docTitle} ${invoiceNo}`,
    head: {
      name: legal,
      tagline: clinic.specialty || (isLab ? "Diagnostic laboratory" : null),
      address: clinic.address || null,
      phone: clinic.phone || null,
      extra: clinic.gstin ? [`GSTIN ${clinic.gstin}`] : [],
      logo: input.logo ?? null,
    },
    right: { title: money(creditNote ? -absTotal : absTotal), titleSize: 22, lines: [[status, creditNote ? null : mode].filter(Boolean).join(" · "), date] },
    band: { label: docTitle, meta: `No. ${invoiceNo}   ·   ${date}` },
    footer: {
      note: `This is a computer-generated ${documentWord}. No signature is needed.`,
      line: `${clinic.name}${clinic.phone ? ` · ${clinic.phone}` : ""} · Made with ClinicTurn`,
    },
  });

  const gender = appointment.patientGender ? appointment.patientGender[0]!.toUpperCase() + appointment.patientGender.slice(1) : null;
  page.grid([
    [
      { label: "Patient name", value: appointment.patientName, share: 0.46, strong: true },
      { label: "Age / sex", value: [appointment.patientAge != null ? `${appointment.patientAge} years` : null, gender].filter(Boolean).join(" · ") || "—", share: 0.32 },
      { label: isLab ? "Booking no." : "Token", value: `#${appointment.tokenNo}`, share: 0.22 },
    ],
    [
      {
        label: isLab ? "Sample" : "Doctor",
        value: [appointment.doctorName, input.registrationNumber?.trim() ? `Reg. No. ${input.registrationNumber.trim()}` : null].filter(Boolean).join(" · "),
        share: 0.46,
      },
      { label: "Visit date", value: date, share: 0.32 },
      { label: "Paid by", value: free ? "No charge" : (mode ?? "—"), share: 0.22 },
    ],
  ]);
  if (creditNote && input.relatesToDocumentNo) page.block("Against", input.relatesToDocumentNo);

  // Discounts and the home visit are lines too, so the column always adds up to the total under it.
  page.table(
    [
      { label: "No.", width: 34 },
      { label: isLab ? "Test or service" : "Particulars", width: 0 },
      { label: "Amount", width: 110, align: "right" },
    ],
    lines.map((line, index) => ({
      cells: [
        String(index + 1),
        { text: line.description || "Consultation", strong: true },
        { text: money(creditNote ? -Math.abs(line.amountInr) : line.amountInr), strong: true },
      ],
    })),
  );

  // ——— The total on the right, the amount in words on the left ———
  const sign = creditNote ? -1 : 1;
  const rows: Array<[string, string]> =
    rate > 0
      ? [
          ["Taxable value", money(sign * taxable)],
          [`CGST (${rate / 2}%)`, money(sign * cgst)],
          [`SGST (${rate / 2}%)`, money(sign * sgst)],
        ]
      : [];
  const boxW = 230;
  const boxX = page.M + page.inner - boxW;
  const boxH = rows.length * 18 + (rows.length ? 14 : 0) + 36;
  page.ensure(boxH + 12);
  const top = page.y;
  page.doc.roundedRect(boxX, top, boxW, boxH, 6).fill(page.tint);
  rows.forEach(([name, value], index) => {
    page.text(name, boxX + 12, top + 10 + index * 18, { size: 9.5, width: 110 });
    page.text(value, boxX + boxW - 112, top + 10 + index * 18, { size: 9.5, width: 100, align: "right" });
  });
  page.doc.roundedRect(boxX, top + boxH - 36, boxW, 36, 6).fill(page.accent);
  page.text(creditNote ? "Credit amount" : kind === "advance" ? "Advance paid" : "Total paid", boxX + 12, top + boxH - 24, { size: 11, bold: true, color: "#ffffff", width: 110 });
  page.text(money(sign * absTotal), boxX + boxW - 112, top + boxH - 26, { size: 14, bold: true, color: "#ffffff", width: 100, align: "right" });
  if (absTotal > 0) {
    page.label("Amount in words", page.M, top + 6, page.inner - boxW - 24);
    page.text(rupeesInWords(absTotal), page.M, top + 19, { size: 10.5, bold: true, width: page.inner - boxW - 24 });
  }
  page.y = top + boxH + 16;

  if (kind === "advance") page.note("Remaining fee", "Any remaining fee is still due at the desk.");
  if (creditNote) page.note("Refund", "Refund issued outside ClinicTurn. This note reverses the original receipt.");
  return page.finish();
}
