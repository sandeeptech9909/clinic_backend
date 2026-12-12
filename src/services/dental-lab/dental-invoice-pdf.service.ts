import { readFile } from "node:fs/promises";
import { createRequire } from "node:module";
import { fileURLToPath } from "node:url";
import PDFDocument from "pdfkit";
import type { ClinicRecord } from "../../repositories/clinic.repository.ts";
import { DEFAULT_DENTAL_INVOICE_STYLE, type DentalCase, type DentalInvoice, type DentalInvoiceStyle, type DentalLabClient } from "../../repositories/dental-lab.repository.ts";
import { fetchLogo, scriptRuns } from "../clinic/rx-pdf.service.ts";

const require = createRequire(import.meta.url);
const fontFile = (pkg: string, file: string) => require.resolve(`@fontsource/${pkg}/files/${file}`);

const FONTS = {
  latin: fontFile("noto-sans-devanagari", "noto-sans-devanagari-latin-400-normal.woff"),
  devanagari: fontFile("noto-sans-devanagari", "noto-sans-devanagari-devanagari-400-normal.woff"),
  gujarati: fontFile("noto-sans-gujarati", "noto-sans-gujarati-gujarati-400-normal.woff"),
};

const INK = "#102f2b";
const MUTED = "#5b6f6a";
const LINE = "#d5dfdb";

const money = (value: number) => value.toLocaleString("en-IN", { minimumFractionDigits: 2, maximumFractionDigits: 2 });

/** A colour mixed toward white: 0 is the colour, 1 is white. */
function tint(hex: string, amount: number) {
  const value = /^#[0-9a-f]{6}$/i.test(hex) ? hex : DEFAULT_DENTAL_INVOICE_STYLE.accent;
  const channel = (index: number) => {
    const c = parseInt(value.slice(1 + index * 2, 3 + index * 2), 16);
    return Math.round(c + (255 - c) * amount).toString(16).padStart(2, "0");
  };
  return `#${channel(0)}${channel(1)}${channel(2)}`;
}

export function formatDentalDate(iso: string | null) {
  if (!iso) return "-";
  const [y, m, d] = iso.slice(0, 10).split("-").map(Number);
  if (!y || !m || !d) return iso;
  const months = ["Jan", "Feb", "Mar", "Apr", "May", "Jun", "Jul", "Aug", "Sep", "Oct", "Nov", "Dec"];
  return `${String(d).padStart(2, "0")} ${months[m - 1]} ${y}`;
}

const isPrintable = (bytes: Buffer) => bytes.subarray(0, 4).equals(Buffer.from([0x89, 0x50, 0x4e, 0x47])) || (bytes[0] === 0xff && bytes[1] === 0xd8);

/**
 * The lab's logo as PNG or JPEG bytes, or null. A logo kept on this server's own disk (no cloud
 * storage) is read from there, only from the lab's own folder; any other is fetched over https.
 */
export async function loadLabLogo(lab: Pick<ClinicRecord, "id" | "logoUrl">): Promise<Buffer | null> {
  if (!lab.logoUrl) return null;
  try {
    const path = new URL(lab.logoUrl).pathname;
    const own = `/uploads/clinics/${lab.id}/`;
    if (path.startsWith(own) && /^[\w.-]+$/.test(path.slice(own.length))) {
      const file = fileURLToPath(new URL(`../../../data/uploads/clinics/${lab.id}/${path.slice(own.length)}`, import.meta.url));
      const bytes = await readFile(file).catch(() => null);
      if (bytes) return isPrintable(bytes) ? bytes : null;
    }
  } catch {
    return null;
  }
  return fetchLogo(lab.logoUrl);
}


type LabPdfInput = { lab: ClinicRecord; ownerEmail: string | null; style?: DentalInvoiceStyle; logo?: Buffer | null; title: string };

/**
 * A page in the lab's own look: its letterhead (logo, or the ClinicTurn mark when it has none,
 * its colour and layout) drawn at the top, and the helpers to write the rest. Shared by the
 * invoice and the clinic statement.
 */
function labDocument(input: LabPdfInput) {
  const { lab } = input;
  const style = input.style ?? DEFAULT_DENTAL_INVOICE_STYLE;
  const ACCENT = /^#[0-9a-f]{6}$/i.test(style.accent) ? style.accent : DEFAULT_DENTAL_INVOICE_STYLE.accent;
  const TINT = tint(ACCENT, 0.92);
  const STRONG_TINT = tint(ACCENT, 0.85);
  // A small bottom margin: the footer sits low on the page and must not push a new page.
  // Buffered, so a report can number its pages at the end.
  const doc = new PDFDocument({ size: "A4", bufferPages: true, margins: { top: 48, left: 48, right: 48, bottom: 16 }, info: { Title: input.title, Author: lab.name } });
  const chunks: Buffer[] = [];
  const done = new Promise<Buffer>((resolve, reject) => {
    doc.on("data", (chunk: Buffer) => chunks.push(chunk));
    doc.on("end", () => resolve(Buffer.concat(chunks)));
    doc.on("error", reject);
  });
  for (const [name, file] of Object.entries(FONTS)) doc.registerFont(name, file);

  const left = 48;
  const right = 547;
  const width = right - left;
  const text = (value: string, x: number, y: number, options: { size?: number; color?: string; width?: number; align?: "left" | "right" | "center" } = {}) => {
    // The rupee sign is only in the Devanagari subset of the font.
    const runs = scriptRuns(value).flatMap((run) =>
      run.script !== "latin" ? [run] : run.text.split(/(₹)/).filter(Boolean).map((part) => ({ script: part === "₹" ? ("devanagari" as const) : run.script, text: part })),
    );
    doc.fontSize(options.size ?? 10).fillColor(options.color ?? INK);
    // Mixed fonts on one aligned line: PDFKit cannot align continued runs, so place each by width.
    if (runs.length > 1 && options.width && options.align && options.align !== "left") {
      const widths = runs.map((run) => doc.font(run.script).widthOfString(run.text));
      const total = widths.reduce((sum, w) => sum + w, 0);
      let cx = options.align === "right" ? x + options.width - total : x + (options.width - total) / 2;
      runs.forEach((run, index) => {
        doc.font(run.script).text(run.text, cx, y, { lineBreak: false });
        cx += widths[index]!;
      });
      return;
    }
    runs.forEach((run, index) => {
      doc.font(run.script);
      if (index === 0) doc.text(run.text, x, y, { width: options.width, align: options.align, continued: index < runs.length - 1 });
      else doc.text(run.text, { continued: index < runs.length - 1 });
    });
  };
  const heightOf = (value: string, size: number, w: number) => {
    doc.font("latin").fontSize(size);
    return doc.heightOfString(value, { width: w });
  };

  /** The lab's logo, or the ClinicTurn mark (drawn, so it is always sharp) when it has none. */
  const drawLogo = (x: number, y: number, size: number) => {
    if (input.logo) {
      try {
        doc.image(input.logo, x, y, { fit: [size, size], align: "center", valign: "center" });
        return;
      } catch {
        // A broken image falls back to the mark.
      }
    }
    const k = size / 64;
    doc.save();
    doc.roundedRect(x, y, size, size, 18 * k).fill("#0f766e");
    doc.translate(x + 6 * k, y + 6 * k).scale(0.8125 * k);
    doc.path("M27 10h10v17h17v10H37v17H27V37H10V27h17V10Z").fill("#ffffff");
    doc.path("M43 10h11v11M54 10 42 22M21 54H10V43M10 54l12-12").lineWidth(4).lineCap("round").lineJoin("round").strokeColor("#9af3d4").stroke();
    doc.restore();
  };

  // ——— Letterhead ———
  const legal = lab.legalName?.trim() || lab.name;
  const address = [lab.address, [lab.city, lab.state].filter(Boolean).join(", "), lab.pincode].filter(Boolean).join(", ");
  const contacts = [lab.phone, input.ownerEmail].filter(Boolean).join("  ·  ");
  let top: number;
  if (style.layout === "center") {
    drawLogo((595.28 - 54) / 2, 36, 54);
    let y = 96;
    text(legal, left, y, { size: 20, width, align: "center" });
    y += 26;
    if (style.tagline) {
      text(style.tagline, left, y, { size: 10, color: ACCENT, width, align: "center" });
      y += 15;
    }
    if (address) {
      text(address, left, y, { size: 9, color: MUTED, width, align: "center" });
      y += heightOf(address, 9, width) + 2;
    }
    const line2 = [contacts, lab.gstin ? `GSTIN ${lab.gstin}` : ""].filter(Boolean).join("  ·  ");
    if (line2) {
      text(line2, left, y, { size: 9, color: MUTED, width, align: "center" });
      y += 13;
    }
    top = y + 8;
  } else {
    drawLogo(left, 40, 56);
    const tx = left + 68;
    const tw = 250;
    let y = 42;
    text(legal, tx, y, { size: 19, width: tw });
    y += heightOf(legal, 19, tw) + 2;
    if (style.tagline) {
      text(style.tagline, tx, y, { size: 9.5, color: ACCENT, width: tw });
      y += heightOf(style.tagline, 9.5, tw) + 2;
    }
    if (address) {
      text(address, tx, y, { size: 9, color: MUTED, width: tw });
      y += heightOf(address, 9, tw);
    }
    const rx = 340;
    const rw = right - rx;
    let ry = 44;
    text("DENTAL LABORATORY", rx, ry, { size: 9, color: ACCENT, width: rw, align: "right" });
    ry += 16;
    for (const line of [lab.phone, input.ownerEmail, lab.gstin ? `GSTIN ${lab.gstin}` : null].filter(Boolean) as string[]) {
      text(line, rx, ry, { size: 9, color: MUTED, width: rw, align: "right" });
      ry += 13;
    }
    top = Math.max(y, ry, 100) + 8;
  }
  doc.moveTo(left, top).lineTo(right, top).lineWidth(2).strokeColor(ACCENT).stroke();

  /** The bottom of the last page: who it is from, a signature line, and who made it. */
  const footer = () => {
    const fy = 762;
    doc.moveTo(left, fy).lineTo(right, fy).lineWidth(0.8).strokeColor(LINE).stroke();
    text(`For ${legal}`, left, fy + 10, { size: 10, color: INK, width: 300 });
    text("Generated with ClinicTurn", left, fy + 26, { size: 7.5, color: MUTED });
    if (style.signatory) text(style.signatory, 400, fy + 12, { size: 9, color: INK, width: right - 400, align: "center" });
    doc.moveTo(400, fy + 30).lineTo(right, fy + 30).lineWidth(0.6).strokeColor(MUTED).stroke();
    text("Authorised signature", 400, fy + 36, { size: 9, color: MUTED, width: right - 400, align: "center" });
  };

  return { doc, done, text, heightOf, left, right, width, top, legal, style, ACCENT, TINT, STRONG_TINT, footer };
}

/**
 * The lab's invoice to a clinic in the lab's own look, then cases with teeth, shade, units and
 * rate, GST, payment details, bank details, terms and a signature line.
 */
export function renderDentalInvoicePdf(input: {
  lab: ClinicRecord;
  client: DentalLabClient;
  invoice: DentalInvoice;
  ownerEmail: string | null;
  style?: DentalInvoiceStyle;
  logo?: Buffer | null;
}): Promise<Buffer> {
  const { lab, client, invoice } = input;
  const { doc, done, text, heightOf, left, right, width, top, style, ACCENT, TINT, STRONG_TINT, footer } = labDocument({ ...input, title: `Invoice ${invoice.invoiceNo}` });

  text(invoice.gstRate > 0 && lab.gstin ? "Tax Invoice" : "Invoice", left, top + 14, { size: 24, color: INK });

  // ——— Billed to, and the invoice's number and dates ———
  const boxTop = top + 54;
  doc.rect(left, boxTop, width, 84).fill(TINT);
  text("BILLED TO", left + 14, boxTop + 12, { size: 8, color: ACCENT });
  text(client.name, left + 14, boxTop + 26, { size: 13, color: INK, width: 250 });
  if (client.doctorName) text(client.doctorName, left + 14, boxTop + 46, { size: 10, color: INK, width: 250 });
  if (client.address) text(client.address, left + 14, boxTop + 60, { size: 9, color: MUTED, width: 250 });
  const meta: Array<[string, string]> = [
    ["Invoice no.", invoice.invoiceNo],
    ["Invoice date", formatDentalDate(invoice.invoiceDate)],
    ["Due date", formatDentalDate(invoice.dueDate)],
  ];
  meta.forEach(([label, value], index) => {
    const y = boxTop + 14 + index * 22;
    text(label, 330, y, { size: 10, color: MUTED });
    text(value, 330, y, { size: 10, color: INK, width: right - 344, align: "right" });
  });

  // ——— The services: one row per case ———
  let y = boxTop + 104;
  text("DENTAL SERVICES", left, y, { size: 8, color: ACCENT });
  y += 16;
  const cols = { no: left + 8, service: left + 36, delivery: left + 260, units: left + 340, rate: left + 380, amount: left + 440 };
  const tableHead = () => {
    doc.rect(left, y, width, 24).fill(ACCENT);
    const head = (label: string, x: number, w?: number, align?: "right") => text(label, x, y + 8, { size: 8, color: "#ffffff", width: w, align });
    head("NO.", cols.no);
    head("SERVICE / CASE DETAILS", cols.service);
    head("DELIVERY", cols.delivery);
    head("UNITS", cols.units, 30, "right");
    head("RATE (₹)", cols.rate, 52, "right");
    head("AMOUNT (₹)", cols.amount, right - cols.amount - 8, "right");
    y += 32;
  };
  tableHead();
  invoice.items.forEach((item, index) => {
    if (y > 700) {
      doc.addPage();
      y = 60;
      tableHead();
    }
    text(String(index + 1), cols.no, y, { size: 10 });
    text(item.service, cols.service, y, { size: 10, width: 215 });
    if (item.details) text(item.details, cols.service, y + 15, { size: 8, color: MUTED, width: 215 });
    text(formatDentalDate(item.deliveryDate), cols.delivery, y + 1, { size: 9, color: MUTED });
    text(String(item.units), cols.units, y, { size: 10, width: 30, align: "right" });
    text(money(item.rate), cols.rate, y, { size: 10, width: 52, align: "right" });
    text(money(item.amount), cols.amount, y, { size: 10, width: right - cols.amount - 8, align: "right" });
    y += item.details ? 36 : 26;
    doc.moveTo(left, y - 6).lineTo(right, y - 6).lineWidth(0.6).strokeColor(LINE).stroke();
  });

  // ——— Payment details on the left, the summary on the right ———
  y += 14;
  if (y > 560) {
    doc.addPage();
    y = 60;
  }
  const summaryX = 300;
  const payWidth = summaryX - left - 20;
  text("PAYMENT DETAILS", left, y, { size: 8, color: ACCENT });
  text("INVOICE SUMMARY", summaryX, y, { size: 8, color: ACCENT });
  let py = y + 18;
  if (lab.deskUpiVpa) {
    text("UPI", left, py, { size: 10 });
    text(lab.deskUpiVpa, left, py + 14, { size: 9, color: MUTED, width: payWidth });
    py += 34;
  }
  if (style.bankDetails) {
    text("Bank transfer", left, py, { size: 10 });
    text(style.bankDetails, left, py + 14, { size: 9, color: MUTED, width: payWidth });
    py += 14 + heightOf(style.bankDetails, 9, payWidth) + 8;
  }
  for (const payment of invoice.payments) {
    text(`Received ₹${money(payment.amount)} on ${formatDentalDate(payment.date)} · ${payment.mode.toUpperCase()}`, left, py, { size: 9, color: MUTED, width: payWidth });
    py += 14;
  }

  let sy = y + 18;
  const row = (label: string, value: string, size = 10) => {
    text(label, summaryX, sy, { size, color: INK });
    text(value, summaryX, sy, { size, color: INK, width: right - summaryX, align: "right" });
    sy += size + 10;
    doc.moveTo(summaryX, sy - 5).lineTo(right, sy - 5).lineWidth(0.6).strokeColor(LINE).stroke();
  };
  row("Subtotal", `₹${money(invoice.subtotal)}`);
  if (invoice.discount > 0) row("Discount", `- ₹${money(invoice.discount)}`);
  if (invoice.gstRate > 0) {
    if (invoice.gstMode === "inter") row(`IGST (${invoice.gstRate}%)`, `₹${money(invoice.igst)}`);
    else {
      row(`CGST (${invoice.gstRate / 2}%)`, `₹${money(invoice.cgst)}`);
      row(`SGST (${invoice.gstRate / 2}%)`, `₹${money(invoice.sgst)}`);
    }
  }
  row("Invoice total", `₹${money(invoice.total)}`, 11);
  row("Payment received (₹)", money(invoice.paid));
  doc.rect(summaryX, sy, right - summaryX, 40).fill(STRONG_TINT);
  text("Balance due", summaryX + 12, sy + 14, { size: 11 });
  text(`₹${money(invoice.balance)}`, summaryX, sy + 10, { size: 18, color: ACCENT, width: right - summaryX - 12, align: "right" });
  sy += 48;
  const statusWord = invoice.status === "paid" ? "Paid" : invoice.paid > 0 ? "Partially paid" : invoice.status === "cancelled" ? "Cancelled" : "Unpaid";
  text(statusWord, summaryX, sy, { size: 9, color: MUTED, width: right - summaryX, align: "right" });

  let ny = Math.max(py, sy + 20) + 10;
  if (invoice.notes) {
    text(invoice.notes, left, ny, { size: 9, color: MUTED, width });
    ny += heightOf(invoice.notes, 9, width) + 10;
  }
  if (style.terms) {
    // Only a new page when the terms would run into the footer.
    if (ny + 13 + heightOf(style.terms, 8.5, 330) > 752) {
      doc.addPage();
      ny = 60;
    }
    text("TERMS", left, ny, { size: 8, color: ACCENT });
    text(style.terms, left, ny + 13, { size: 8.5, color: MUTED, width: 330 });
  }

  footer();
  doc.end();
  return done;
}

export type DentalStatementRow = { date: string; particulars: string; debit: number; credit: number };

/**
 * A clinic's account statement for a period, in the lab's own look: the balance brought forward,
 * each invoice and payment with a running balance, and what is owed at the end.
 */
export function renderDentalStatementPdf(input: {
  lab: ClinicRecord;
  client: DentalLabClient;
  from: string;
  to: string;
  opening: number;
  rows: DentalStatementRow[];
  overdue: number;
  ownerEmail: string | null;
  style?: DentalInvoiceStyle;
  logo?: Buffer | null;
}): Promise<Buffer> {
  const { client } = input;
  const { doc, done, text, left, right, width, top, ACCENT, TINT, STRONG_TINT, footer } = labDocument({ ...input, title: `Statement ${client.name}` });

  text("Statement of account", left, top + 14, { size: 22, color: INK });
  const boxTop = top + 52;
  doc.rect(left, boxTop, width, 70).fill(TINT);
  text("CLINIC", left + 14, boxTop + 12, { size: 8, color: ACCENT });
  text(client.name, left + 14, boxTop + 26, { size: 13, width: 250 });
  if (client.doctorName || client.address) text([client.doctorName, client.address].filter(Boolean).join(" · "), left + 14, boxTop + 46, { size: 9, color: MUTED, width: 250 });
  text("Period", 330, boxTop + 14, { size: 10, color: MUTED });
  text(`${formatDentalDate(input.from)} – ${formatDentalDate(input.to)}`, 330, boxTop + 14, { size: 10, width: right - 344, align: "right" });
  text("Statement date", 330, boxTop + 38, { size: 10, color: MUTED });
  text(formatDentalDate(input.to), 330, boxTop + 38, { size: 10, width: right - 344, align: "right" });

  const cols = { date: left + 8, what: left + 82, debit: left + 290, credit: left + 360, balance: left + 430 };
  let y = boxTop + 90;
  const head = () => {
    doc.rect(left, y, width, 24).fill(ACCENT);
    const cell = (label: string, x: number, w?: number) => text(label, x, y + 8, { size: 8, color: "#ffffff", width: w, align: w ? "right" : undefined });
    cell("DATE", cols.date);
    cell("PARTICULARS", cols.what);
    cell("INVOICED (₹)", cols.debit, 64);
    cell("RECEIVED (₹)", cols.credit, 64);
    cell("BALANCE (₹)", cols.balance, right - cols.balance - 8);
    y += 32;
  };
  head();
  let balance = input.opening;
  const line = (date: string, what: string, debit: number, credit: number, strong = false) => {
    if (y > 700) {
      doc.addPage();
      y = 60;
      head();
    }
    text(date, cols.date, y, { size: 9, color: MUTED });
    text(what, cols.what, y, { size: strong ? 10 : 9.5, width: 200 });
    if (debit) text(money(debit), cols.debit, y, { size: 9.5, width: 64, align: "right" });
    if (credit) text(money(credit), cols.credit, y, { size: 9.5, width: 64, align: "right" });
    text(money(balance), cols.balance, y, { size: 9.5, width: right - cols.balance - 8, align: "right" });
    y += 22;
    doc.moveTo(left, y - 6).lineTo(right, y - 6).lineWidth(0.6).strokeColor(LINE).stroke();
  };
  line(formatDentalDate(input.from), "Balance brought forward", 0, 0, true);
  let invoiced = 0;
  let received = 0;
  for (const row of input.rows) {
    balance = Math.round((balance + row.debit - row.credit) * 100) / 100;
    invoiced += row.debit;
    received += row.credit;
    line(formatDentalDate(row.date), row.particulars, row.debit, row.credit);
  }

  y += 10;
  if (y > 640) {
    doc.addPage();
    y = 60;
  }
  const sx = 300;
  const sum = (label: string, value: string) => {
    text(label, sx, y, { size: 10 });
    text(value, sx, y, { size: 10, width: right - sx, align: "right" });
    y += 20;
  };
  sum("Brought forward", `₹${money(input.opening)}`);
  sum("Invoiced in this period", `₹${money(invoiced)}`);
  sum("Received in this period", `₹${money(received)}`);
  doc.rect(sx, y, right - sx, 40).fill(STRONG_TINT);
  text("Balance due", sx + 12, y + 14, { size: 11 });
  text(`₹${money(balance)}`, sx, y + 10, { size: 18, color: ACCENT, width: right - sx - 12, align: "right" });
  y += 50;
  if (input.overdue > 0) text(`Of this, ₹${money(input.overdue)} is past its due date.`, sx, y, { size: 9, color: "#b91c1c", width: right - sx, align: "right" });

  footer();
  doc.end();
  return done;
}

const FAULT_WORDS = { lab: "Lab", clinic: "Clinic", other: "Other" } as const;

/**
 * The case slip that travels with the work through the lab: the case number large, the clinic and
 * patient, the work, shade and teeth on an FDI chart, the clinic's notes, and a stage checklist
 * for the technicians to sign. In the lab's own letterhead.
 */
export function renderDentalCaseSlipPdf(input: {
  lab: ClinicRecord;
  caseRow: DentalCase;
  clientName: string;
  statusLabel: string;
  ownerEmail: string | null;
  style?: DentalInvoiceStyle;
  logo?: Buffer | null;
}): Promise<Buffer> {
  const row = input.caseRow;
  const { doc, done, text, heightOf, left, right, width, top, ACCENT, TINT, STRONG_TINT } = labDocument({ ...input, title: `Case ${row.caseNo}` });

  // ——— Title, case number and flags ———
  text("Case slip", left, top + 14, { size: 22 });
  text(`#${row.caseNo}`, left, top + 8, { size: 30, color: ACCENT, width, align: "right" });
  let flagX = left + 130;
  const flag = (label: string, color: string) => {
    doc.font("latin").fontSize(8.5);
    const w = doc.widthOfString(label) + 14;
    doc.roundedRect(flagX, top + 20, w, 18, 9).fill(color);
    text(label, flagX + 7, top + 24.5, { size: 8.5, color: "#ffffff" });
    flagX += w + 6;
  };
  if (row.urgent) flag("URGENT", "#b91c1c");
  const claim = row.remakeOf ? { remake: "REMAKE", warranty: "WARRANTY", exchange: "EXCHANGE" }[row.remakeOf.type ?? "remake"] : null;
  if (row.remakeOf) flag(`${claim} OF #${row.remakeOf.caseNo}`, row.remakeOf.type === "warranty" ? "#1d4ed8" : "#b45309");

  // ——— Who and when ———
  const boxTop = top + 56;
  doc.rect(left, boxTop, width, 92).fill(TINT);
  const pair = (label: string, value: string, x: number, y: number, w = 220) => {
    text(label.toUpperCase(), x, y, { size: 7.5, color: ACCENT });
    text(value || "-", x, y + 11, { size: 10.5, width: w });
  };
  const patient = [row.patientName, row.patientAge ? `${row.patientAge} y` : null, row.patientGender ? row.patientGender[0]!.toUpperCase() + row.patientGender.slice(1) : null].filter(Boolean).join(" · ");
  pair("Clinic", input.clientName, left + 14, boxTop + 12);
  pair("Doctor", row.doctorName ?? "-", left + 14, boxTop + 50);
  pair("Patient", patient, left + 250, boxTop + 12, 130);
  pair("Status", input.statusLabel, left + 250, boxTop + 50, 130);
  pair("Received", formatDentalDate(row.createdAt.slice(0, 10)), left + 395, boxTop + 12, 100);
  pair("Needed by", formatDentalDate(row.dueDate), left + 395, boxTop + 50, 100);

  // ——— The work ———
  let y = boxTop + 110;
  const cells: Array<[string, string, number]> = [
    ["Work", row.workName, 170],
    ["Material", row.material ?? "-", 110],
    ["Shade", row.shade ?? "-", 70],
    ["Units", String(row.units), 50],
    ["Arch", row.arch ? row.arch[0]!.toUpperCase() + row.arch.slice(1) : "-", width - 400],
  ];
  doc.rect(left, y, width, 22).fill(ACCENT);
  let cx = left;
  for (const [label, , w] of cells) {
    text(label.toUpperCase(), cx + 8, y + 7, { size: 8, color: "#ffffff" });
    cx += w;
  }
  y += 22;
  cx = left;
  for (const [, value, w] of cells) {
    text(value, cx + 8, y + 9, { size: label(value), width: w - 12 });
    cx += w;
  }
  function label(value: string) {
    return value.length > 26 ? 9.5 : 11;
  }
  y += 34;
  doc.moveTo(left, y).lineTo(right, y).lineWidth(0.6).strokeColor(LINE).stroke();

  // ——— Teeth on the FDI chart ———
  y += 14;
  text("TEETH (FDI)", left, y, { size: 8, color: ACCENT });
  if (row.warrantyMonths) text(`Warranty ${row.warrantyMonths} months from delivery`, left, y, { size: 8, color: MUTED, width, align: "right" });
  y += 14;
  const picked = new Set(row.teeth);
  const box = 23;
  const gap = 3;
  const half = 8 * (box + gap);
  const startX = left + (width - (2 * half + 14)) / 2;
  const drawRow = (teeth: number[], ry: number) => {
    teeth.forEach((tooth, index) => {
      const x = startX + index * (box + gap) + (index >= teeth.length / 2 ? 14 : 0);
      const on = picked.has(tooth);
      doc.roundedRect(x, ry, box, box, 5).lineWidth(0.8).fillAndStroke(on ? ACCENT : "#ffffff", on ? ACCENT : LINE);
      text(String(tooth), x, ry + 7, { size: 8.5, color: on ? "#ffffff" : MUTED, width: box, align: "center" });
    });
  };
  const permanent = [
    [18, 17, 16, 15, 14, 13, 12, 11, 21, 22, 23, 24, 25, 26, 27, 28],
    [48, 47, 46, 45, 44, 43, 42, 41, 31, 32, 33, 34, 35, 36, 37, 38],
  ];
  const milk = [
    [55, 54, 53, 52, 51, 61, 62, 63, 64, 65],
    [85, 84, 83, 82, 81, 71, 72, 73, 74, 75],
  ];
  text("Upper", left, y + 7, { size: 8, color: MUTED });
  drawRow(permanent[0]!, y);
  // The midline between the right and left sides.
  const midX = startX + half + 5;
  doc.moveTo(midX, y - 4).lineTo(midX, y + 2 * box + gap + 4).lineWidth(0.8).strokeColor(MUTED).stroke();
  y += box + gap;
  text("Lower", left, y + 7, { size: 8, color: MUTED });
  drawRow(permanent[1]!, y);
  y += box + 10;
  if (row.teeth.some((tooth) => tooth > 50)) {
    const milkHalf = 5 * (box + gap);
    const milkStart = left + (width - (2 * milkHalf + 14)) / 2;
    const drawMilk = (teeth: number[], ry: number) =>
      teeth.forEach((tooth, index) => {
        const x = milkStart + index * (box + gap) + (index >= 5 ? 14 : 0);
        const on = picked.has(tooth);
        doc.roundedRect(x, ry, box, box, 5).lineWidth(0.8).fillAndStroke(on ? ACCENT : "#ffffff", on ? ACCENT : LINE);
        text(String(tooth), x, ry + 7, { size: 8.5, color: on ? "#ffffff" : MUTED, width: box, align: "center" });
      });
    text("Milk", left, y + 7, { size: 8, color: MUTED });
    drawMilk(milk[0]!, y);
    y += box + gap;
    drawMilk(milk[1]!, y);
    y += box + 10;
  }
  if (row.teeth.length) text(`Selected: ${row.teeth.join(", ")}`, left, y, { size: 9, color: MUTED, width, align: "center" });
  y += 20;

  // ——— Instructions, and the remake's reason ———
  const notes = row.notes?.trim();
  if (notes || row.remakeOf) {
    const lines = [
      ...(row.remakeOf ? [`${claim![0]}${claim!.slice(1).toLowerCase()} of case #${row.remakeOf.caseNo}: ${row.remakeOf.reason} (fault: ${FAULT_WORDS[row.remakeOf.fault]}, ${row.remakeOf.chargeable ? "charged" : "no charge"})`] : []),
      ...(notes ? [notes] : []),
    ].join("\n");
    const h = Math.min(120, heightOf(lines, 10, width - 28) + 32);
    doc.rect(left, y, width, h).fill(STRONG_TINT);
    text("INSTRUCTIONS", left + 14, y + 10, { size: 8, color: ACCENT });
    doc.font("latin").fontSize(10).fillColor(INK).text(lines, left + 14, y + 23, { width: width - 28, height: h - 30, ellipsis: true });
    y += h + 16;
  }
  if (row.files.length) {
    text(`Files with this case: ${row.files.map((file) => file.fileName).join(", ")}`, left, y, { size: 8.5, color: MUTED, width });
    y += heightOf(row.files.map((file) => file.fileName).join(", "), 8.5, width) + 12;
  }

  // ——— Stage checklist for the technicians ———
  const stages = ["Model / die", "Framework / coping", "Build-up / ceramic", "Trial", "Finishing / glaze", "Quality check", "Dispatch"];
  const rowH = 24;
  if (y + 30 + stages.length * rowH > 790) {
    doc.addPage();
    y = 60;
  }
  text("WORK STAGES", left, y, { size: 8, color: ACCENT });
  y += 14;
  const cols = [left, left + 150, left + 310, left + 400];
  doc.rect(left, y, width, 20).fill(TINT);
  ["Stage", "Technician", "Date", "Sign"].forEach((head, index) => text(head, cols[index]! + 8, y + 6, { size: 8.5, color: MUTED }));
  y += 20;
  for (const stage of stages) {
    text(stage, cols[0]! + 8, y + 7, { size: 9.5 });
    doc.moveTo(left, y + rowH).lineTo(right, y + rowH).lineWidth(0.5).strokeColor(LINE).stroke();
    y += rowH;
  }
  for (const x of cols.slice(1)) doc.moveTo(x, y - stages.length * rowH - 20).lineTo(x, y).lineWidth(0.5).strokeColor(LINE).stroke();

  text(`${input.lab.name} · Printed ${formatDentalDate(new Date().toLocaleDateString("en-CA", { timeZone: input.lab.timezone || "Asia/Kolkata" }))} · ClinicTurn`, left, 805, { size: 7.5, color: MUTED, width, align: "center" });
  doc.end();
  return done;
}

export type DentalReportColumn = { label: string; width: number; align?: "left" | "right" };
export type DentalReportSection = { title: string; columns: DentalReportColumn[]; rows: string[][]; totals?: string[]; empty?: string };

/**
 * A report in the lab's own look: a title and period, a row of headline figures, then tables that
 * carry on across pages with their header repeated. Used for the dues and revenue reports.
 */
export function renderDentalReportPdf(input: {
  lab: ClinicRecord;
  title: string;
  subtitle: string;
  summary: Array<[string, string]>;
  sections: DentalReportSection[];
  ownerEmail: string | null;
  style?: DentalInvoiceStyle;
  logo?: Buffer | null;
}): Promise<Buffer> {
  const { doc, done, text, left, right, width, top, ACCENT, TINT } = labDocument({ ...input, title: input.title });
  const timeZone = input.lab.timezone || "Asia/Kolkata";
  text(input.title, left, top + 14, { size: 22 });
  text(input.subtitle, left, top + 44, { size: 10, color: MUTED, width });
  let y = top + 70;

  // Headline figures, up to four in a row.
  if (input.summary.length) {
    const per = Math.min(4, input.summary.length);
    const gap = 8;
    const w = (width - gap * (per - 1)) / per;
    input.summary.forEach(([label, value], index) => {
      const col = index % per;
      const x = left + col * (w + gap);
      if (index > 0 && col === 0) y += 58;
      doc.rect(x, y, w, 50).fill(TINT);
      text(label.toUpperCase(), x + 10, y + 9, { size: 7.5, color: ACCENT, width: w - 20 });
      text(value, x + 10, y + 23, { size: 15, width: w - 20 });
    });
    y += 72;
  }

  const bottom = 790;
  const newPage = () => {
    doc.addPage();
    y = 50;
  };
  for (const section of input.sections) {
    const scale = width / section.columns.reduce((sum, col) => sum + col.width, 0);
    const cols = section.columns.map((col) => ({ ...col, width: col.width * scale }));
    const head = () => {
      doc.rect(left, y, width, 22).fill(ACCENT);
      let x = left;
      for (const col of cols) {
        text(col.label.toUpperCase(), x + 6, y + 7, { size: 7.5, color: "#ffffff", width: col.width - 12, align: col.align === "right" ? "right" : undefined });
        x += col.width;
      }
      y += 22;
    };
    if (y + 70 > bottom) newPage();
    text(section.title, left, y, { size: 12, color: INK });
    y += 20;
    head();
    if (!section.rows.length) {
      text(section.empty ?? "Nothing to show.", left + 6, y + 8, { size: 9.5, color: MUTED });
      y += 30;
    }
    const line = (cells: string[], strong = false) => {
      if (y + 22 > bottom) {
        newPage();
        head();
      }
      if (strong) doc.rect(left, y, width, 22).fill(TINT);
      let x = left;
      cells.forEach((cell, index) => {
        const col = cols[index]!;
        doc.font("latin").fontSize(9);
        // One line per cell: long text is shortened to fit.
        let value = cell;
        while (value.length > 3 && doc.widthOfString(value) > col.width - 12) value = `${value.slice(0, -2)}…`.replace(/……$/, "…");
        text(value, x + 6, y + 7, { size: 9, color: INK, width: col.width - 12, align: col.align === "right" ? "right" : undefined });
        x += col.width;
      });
      doc.moveTo(left, y + 22).lineTo(right, y + 22).lineWidth(0.5).strokeColor(LINE).stroke();
      y += 22;
    };
    for (const row of section.rows) line(row);
    if (section.totals) line(section.totals, true);
    y += 22;
  }

  const range = doc.bufferedPageRange();
  const printed = formatDentalDate(new Date().toLocaleDateString("en-CA", { timeZone }));
  for (let index = range.start; index < range.start + range.count; index += 1) {
    doc.switchToPage(index);
    text(`${input.lab.name} · ${input.title} · Printed ${printed} · Page ${index + 1} of ${range.count} · ClinicTurn`, left, 810, { size: 7.5, color: MUTED, width, align: "center" });
  }
  doc.end();
  return done;
}
