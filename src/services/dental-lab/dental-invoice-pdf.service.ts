import { readFile } from "node:fs/promises";
import { createRequire } from "node:module";
import { fileURLToPath } from "node:url";
import PDFDocument from "pdfkit";
import QRCode from "qrcode";
import { rupeesInWords } from "../../lib/rupees-in-words.ts";
import { buildUpiPayUrl } from "../../lib/upi-pay.ts";
import type { ClinicRecord } from "../../repositories/clinic.repository.ts";
import { DEFAULT_DENTAL_INVOICE_STYLE, type DentalInvoice, type DentalInvoiceStyle, type DentalLabClient } from "../../repositories/dental-lab.repository.ts";
import { fetchLogo, scriptRuns } from "../clinic/rx-pdf.service.ts";
import { letterheadDocument } from "../shared/letterhead-pdf.ts";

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
 * A page in the lab's own look: its letterhead (logo, or its initials when it has none,
 * its colour and layout) drawn at the top, and the helpers to write the rest. Shared by the
 * clinic statement and the reports.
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

  /** The lab's logo, or its initials in its colour when it has none. */
  const drawLogo = (x: number, y: number, size: number) => {
    if (input.logo) {
      try {
        doc.image(input.logo, x, y, { fit: [size, size], align: "center", valign: "center" });
        return;
      } catch {
        // A broken image falls back to the initials.
      }
    }
    const initials = lab.name.split(/\s+/).filter((word) => /^[A-Za-z0-9]/.test(word)).slice(0, 2).map((word) => word[0]!.toUpperCase()).join("") || "+";
    doc.roundedRect(x, y, size, size, 12).fill(ACCENT);
    text(initials, x, y + size / 2 - 12, { size: 18, color: "#ffffff", width: size, align: "center" });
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

const MODE_WORDS: Record<string, string> = { cash: "Cash", upi: "UPI", bank: "Bank transfer", cheque: "Cheque", other: "Other" };
const PAID = "#15803d";
const DUE = "#b91c1c";

/**
 * The lab's invoice to a clinic, in the house style and the lab's own colour: its logo or initials,
 * what is due large at the top, the items, the totals with the amount in words, every payment
 * with what was left after it, a UPI code to scan, bank details, terms and a signature.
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
  const style = input.style ?? DEFAULT_DENTAL_INVOICE_STYLE;
  const legal = lab.legalName?.trim() || lab.name;
  const rupees = (value: number) => `₹${value.toLocaleString("en-IN", { minimumFractionDigits: Number.isInteger(value) ? 0 : 2, maximumFractionDigits: 2 })}`;
  const live = invoice.status !== "draft" && invoice.status !== "cancelled";
  const paidUp = live && invoice.balance <= 0;
  const status = invoice.status === "cancelled" ? "CANCELLED" : invoice.status === "draft" ? "DRAFT" : paidUp ? "PAID" : invoice.paid > 0 ? "PART PAID" : "UNPAID";
  const tone = paidUp ? PAID : invoice.status === "cancelled" || invoice.status === "draft" ? MUTED : invoice.paid > 0 ? "#b45309" : DUE;
  const title = invoice.gstRate > 0 && lab.gstin ? "Tax Invoice" : "Invoice";

  const page = letterheadDocument({
    title: `${title} ${invoice.invoiceNo}`,
    accent: style.accent,
    head: {
      name: legal,
      tagline: style.tagline || "Dental laboratory",
      address: [lab.address, [lab.city, lab.state].filter(Boolean).join(", "), lab.pincode].filter(Boolean).join(", ") || null,
      phone: lab.phone || null,
      email: input.ownerEmail,
      extra: lab.gstin ? [`GSTIN ${lab.gstin}`] : [],
      logo: input.logo ?? null,
      logoWidth: 130,
      centered: style.layout === "center",
    },
    right: { title: paidUp ? rupees(invoice.total) : rupees(invoice.balance), titleSize: 22, titleColor: "ink", share: 0.25, lines: [paidUp ? "Paid in full" : "Balance due"] },
    band: { label: title, meta: `No. ${invoice.invoiceNo}   ·   ${formatDentalDate(invoice.invoiceDate)}` },
    footer: { note: null, line: `${legal}${lab.phone ? ` · ${lab.phone}` : ""} · Made with ClinicTurn` },
  });
  const { doc, text, M, inner } = page;

  page.grid([
    [
      { label: "Billed to", value: [client.name, client.doctorName && client.doctorName !== client.name ? client.doctorName : null].filter(Boolean).join("\n"), share: 0.46, strong: true },
      { label: "Invoice date", value: formatDentalDate(invoice.invoiceDate), share: 0.18 },
      { label: "Pay by", value: paidUp ? "—" : formatDentalDate(invoice.dueDate), share: 0.18 },
      { label: "Status", value: status, share: 0.18, strong: true, tone },
    ],
    ...(client.address || client.phone ? [[{ label: "Address and phone", value: [client.address, client.phone].filter(Boolean).join("  ·  "), share: 1 }]] : []),
  ]);

  // ——— Items. The delivery column is there only when something was delivered. ———
  const delivered = invoice.items.some((item) => item.deliveryDate);
  let lastGroup: string | null = null;
  page.table(
    [
      { label: "No.", width: 32 },
      { label: "Item", width: 0 },
      ...(delivered ? [{ label: "Delivered", width: 74 }] : []),
      { label: "Units", width: 42, align: "right" as const },
      { label: "Price", width: 76, align: "right" as const },
      { label: "Amount", width: 88, align: "right" as const },
    ],
    invoice.items.map((item, index) => {
      // A new order: one band with its id and patient ref, then its items under it.
      const starts = Boolean(item.groupId) && item.groupId !== lastGroup;
      lastGroup = item.groupId ?? null;
      const sub = [item.orderId && item.orderId !== item.groupId ? item.orderId : null, item.details].filter(Boolean).join(" · ");
      return {
        band: starts ? `Order ${item.groupId}${item.patientRef ? `  ·  Ref ${item.patientRef}` : ""}` : null,
        cells: [
          String(index + 1),
          { text: item.service, sub: sub || null, strong: true },
          ...(delivered ? [formatDentalDate(item.deliveryDate)] : []),
          String(item.units),
          rupees(item.rate),
          { text: rupees(item.amount), strong: true },
        ],
      };
    }),
  );

  // ——— Totals on the right, the amount in words and how to pay on the left ———
  const rows: Array<[string, string, string?]> = [["Subtotal", rupees(invoice.subtotal)]];
  if (invoice.discount > 0) rows.push(["Discount", `− ${rupees(invoice.discount)}`]);
  if (invoice.gstRate > 0) {
    if (invoice.gstMode === "inter") rows.push([`IGST (${invoice.gstRate}%)`, rupees(invoice.igst)]);
    else rows.push([`CGST (${invoice.gstRate / 2}%)`, rupees(invoice.cgst)], [`SGST (${invoice.gstRate / 2}%)`, rupees(invoice.sgst)]);
  }
  const boxW = 236;
  const boxX = M + inner - boxW;
  const leftW = inner - boxW - 24;
  const boxH = 10 + rows.length * 18 + 34 + 8 + 2 * 20 + 8;
  const payable = live ? invoice.balance : 0;
  const upi = payable > 0 && lab.deskUpiVpa ? buildUpiPayUrl({ vpa: lab.deskUpiVpa, payeeName: legal, amount: payable, note: invoice.invoiceNo })?.replaceAll("+", "%20") : null;
  const words = rupeesInWords(invoice.total);
  const bankH = style.bankDetails ? page.heightOf(style.bankDetails, 9, leftW) + 22 : 0;
  const leftH = 13 + page.heightOf(words, 10, leftW, true) + 12 + (upi ? 100 : 0) + bankH;
  page.ensure(Math.max(boxH, leftH) + 10);
  const top = page.y;

  doc.roundedRect(boxX, top, boxW, boxH, 6).fill(page.tint);
  let y = top + 10;
  for (const [name, value] of rows) {
    text(name, boxX + 12, y, { size: 9.5, color: MUTED, width: 110 });
    text(value, boxX + 122, y, { size: 9.5, width: boxW - 134, align: "right" });
    y += 18;
  }
  doc.rect(boxX, y, boxW, 34).fill(page.accent);
  text("Total", boxX + 12, y + 11, { size: 11, bold: true, color: "#ffffff" });
  text(rupees(invoice.total), boxX + 90, y + 9, { size: 14, bold: true, color: "#ffffff", width: boxW - 102, align: "right" });
  y += 42;
  text("Paid", boxX + 12, y, { size: 10, color: MUTED });
  text(rupees(invoice.paid), boxX + 122, y, { size: 10, bold: true, color: invoice.paid > 0 ? PAID : INK, width: boxW - 134, align: "right" });
  y += 20;
  text("Balance due", boxX + 12, y, { size: 11, bold: true });
  text(rupees(invoice.balance), boxX + 102, y - 1, { size: 12, bold: true, color: live && invoice.balance > 0 ? DUE : PAID, width: boxW - 114, align: "right" });

  let ly = top;
  page.label("Amount in words", M, ly, leftW);
  ly += 13;
  text(words, M, ly, { size: 10, bold: true, width: leftW });
  ly += page.heightOf(words, 10, leftW, true) + 12;
  if (upi) {
    const size = 88;
    const code = QRCode.create(upi, { errorCorrectionLevel: "M" }).modules;
    const cell = size / code.size;
    for (let row = 0; row < code.size; row += 1) {
      for (let col = 0; col < code.size; col += 1) {
        // A hair over one cell, so viewers show no white lines between them.
        if (code.get(row, col)) doc.rect(M + col * cell, ly + row * cell, cell + 0.15, cell + 0.15);
      }
    }
    doc.fill("#000000");
    const tx = M + size + 14;
    page.label("Scan to pay by UPI", tx, ly + 14, leftW - size - 14, page.accent);
    text(rupees(payable), tx, ly + 28, { size: 15, bold: true });
    text(lab.deskUpiVpa!, tx, ly + 50, { size: 9, color: MUTED, width: leftW - size - 14 });
    ly += 100;
  }
  if (style.bankDetails) {
    page.label("Bank transfer", M, ly, leftW);
    text(style.bankDetails, M, ly + 12, { size: 9, width: leftW });
  }
  page.y = Math.max(top + boxH, top + leftH) + 16;

  // Money can come in any part on any day: each payment shows what was left after it.
  const received = invoice.payments.filter((payment) => payment.amount !== 0).sort((a, b) => a.date.localeCompare(b.date));
  if (received.length) {
    let left = invoice.total;
    page.ensure(90);
    page.section("Payments received");
    page.table(
      [{ label: "Date", width: 90 }, { label: "Paid by", width: 0 }, { label: "Amount", width: 100, align: "right" }, { label: "Left to pay", width: 100, align: "right" }],
      received.map((payment) => {
        left = Math.max(0, Math.round((left - payment.amount) * 100) / 100);
        return {
          cells: [
            formatDentalDate(payment.date),
            [MODE_WORDS[payment.mode] ?? payment.mode, payment.ref].filter(Boolean).join(" · "),
            { text: payment.amount < 0 ? `− ${rupees(-payment.amount)}` : rupees(payment.amount), strong: true },
            left > 0 ? rupees(left) : { text: "Cleared", strong: true, color: PAID },
          ],
        };
      }),
      { dense: true },
    );
  }
  if (invoice.notes) page.note("Note", invoice.notes);

  // The foot: terms on the left, the lab's signature on the right, down by the footer when there is room.
  const signW = 180;
  const signX = M + inner - signW;
  const termsW = inner - signW - 40;
  const termsH = style.terms ? page.heightOf(style.terms, 9, termsW) + 12 : 0;
  const footH = Math.max(62, termsH);
  page.ensure(footH);
  const foot = Math.max(page.y, page.H - 50 - 14 - footH);
  if (style.terms) {
    page.label("Terms", M, foot, termsW);
    text(style.terms, M, foot + 12, { size: 9, color: MUTED, width: termsW });
  }
  const signY = foot + 42;
  text(`For ${legal}`, signX, signY - 34, { size: 9, color: MUTED, width: signW, align: "center" });
  if (style.signatory) text(style.signatory, signX, signY - 15, { size: 10, bold: true, width: signW, align: "center" });
  doc.moveTo(signX, signY).lineTo(signX + signW, signY).lineWidth(0.8).strokeColor(INK).stroke();
  text("Authorised signature", signX, signY + 5, { size: 8, color: MUTED, width: signW, align: "center" });
  return page.finish();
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

