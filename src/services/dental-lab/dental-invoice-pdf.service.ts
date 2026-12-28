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
import { drawPoweredBy } from "../shared/powered-by.ts";
import { teethColumn, teethDrawing } from "./teeth-pdf.ts";
import { splitTeeth, teethWords } from "./teeth.ts";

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

/** What sits under one heading on a bill: a patient's work ordered on one day. A bill made before those were kept goes by its order. */
const billGroup = (item: DentalInvoice["items"][number]) =>
  item.orderDate ? [item.patientRef, item.doctorName, item.orderDate].join("|") : (item.groupId ?? item.patientRef ?? null);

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

/** The lab's address as printed. City, state and PIN are added only when the address does not have them. */
export function labAddress(lab: Pick<ClinicRecord, "address" | "city" | "state" | "pincode">) {
  const address = lab.address?.trim() ?? "";
  const has = (part: string) => address.toLowerCase().includes(part.toLowerCase());
  return [address, ...[lab.city, lab.state, lab.pincode].filter((part): part is string => Boolean(part) && !has(part!))].filter(Boolean).join(", ");
}

const isEmail = (row: { label: string }) => /^e-?mail/i.test(row.label);

/** The lab's own extra lines. Its email prints with the phone, not here again. */
export const labDetailLines = (style: DentalInvoiceStyle | undefined) => (style?.details ?? []).filter((row) => !isEmail(row)).map((row) => (row.label ? `${row.label}: ${row.value}` : row.value));

/** The sign-in email prints until the lab gives an email of its own. */
export const labEmail = (style: DentalInvoiceStyle | undefined, ownerEmail: string | null) => style?.details?.find(isEmail)?.value ?? ownerEmail;

/** Bank details are lines; the desk's own boxes save "Label: value", which prints in two columns. */
const BANK_LINE = /^(Account name|Account no\.|IFSC|Bank): (.+)$/;
const BANK_LABEL_W = 74;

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
  const address = labAddress(lab);
  const contacts = [lab.phone, labEmail(style, input.ownerEmail)].filter(Boolean).join("  ·  ");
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
    const line2 = [contacts, lab.gstin ? `GSTIN ${lab.gstin}` : "", ...labDetailLines(style)].filter(Boolean).join("  ·  ");
    if (line2) {
      text(line2, left, y, { size: 9, color: MUTED, width, align: "center" });
      y += heightOf(line2, 9, width) + 1;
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
    for (const line of [lab.phone, labEmail(style, input.ownerEmail), lab.gstin ? `GSTIN ${lab.gstin}` : null, labDetailLines(style).join("  ·  ")].filter(Boolean) as string[]) {
      text(line, rx, ry, { size: 9, color: MUTED, width: rw, align: "right" });
      ry += Math.max(13, heightOf(line, 9, rw) + 1);
    }
    top = Math.max(y, ry, 100) + 8;
  }
  doc.moveTo(left, top).lineTo(right, top).lineWidth(2).strokeColor(ACCENT).stroke();

  /** The bottom of the last page: who it is from, a signature line, and who made it. */
  const footer = () => {
    const fy = 762;
    doc.moveTo(left, fy).lineTo(right, fy).lineWidth(0.8).strokeColor(LINE).stroke();
    text(`For ${legal}`, left, fy + 10, { size: 10, color: INK, width: 300 });
    drawPoweredBy(doc, left, fy + 30, { font: "latin" });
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
 * The lab's invoice to a clinic: a white page in the lab's own colour. At the top its logo and
 * the word Invoice, then who it is from and for, then one panel with what is owed, by when and a
 * UPI code to pay it. Under that the items, totals, every payment with what was left after it,
 * bank details, terms and a signature.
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
    title: `${client.name} · ${title} ${invoice.invoiceNo}`,
    accent: style.accent,
    plain: true,
    head: { name: legal, logo: input.logo ?? null, logoWidth: 120 },
    band: { label: title, meta: invoice.invoiceNo },
    footer: { note: null, line: "", powered: true },
  });
  const { doc, text, M, inner, mark } = page;
  const edge = M + inner;

  // ——— Letterhead: who it is from on the left, what this paper is on the right ———
  let y = mark.top;
  const nameX = M + mark.width + 14;
  const nameW = edge - 176 - nameX;
  const tagline = style.tagline || "Dental laboratory";
  const trade = legal.toLowerCase().includes(lab.name.trim().toLowerCase()) ? null : lab.name;
  const under = [trade, labAddress(lab), lab.gstin ? `GSTIN ${lab.gstin}` : null].filter(Boolean).join("\n");
  const nameH = page.heightOf(legal, 16, nameW, true) + page.heightOf(tagline, 9.5, nameW) + (under ? page.heightOf(under, 9, nameW) + 4 : 0);
  let ny = y + Math.max(0, (mark.height - nameH) / 2) - 2;
  ny += text(legal, nameX, ny, { size: 16, bold: true, width: nameW });
  ny += text(tagline, nameX, ny, { size: 9.5, color: page.accentText, width: nameW });
  if (under) ny += 4 + text(under, nameX, ny + 4, { size: 9, color: MUTED, width: nameW });
  text(title, edge - 170, y - 2, { size: 24, bold: true, color: page.accentText, width: 170, align: "right" });
  text(invoice.invoiceNo, edge - 170, y + 33, { size: 11, bold: true, width: 170, align: "right" });
  y = Math.max(y + mark.height, ny) + 12;
  doc.moveTo(M, y).lineTo(edge, y).lineWidth(0.8).strokeColor(LINE).stroke();
  y += 14;

  // ——— One row: for whom, when, and where it stands ———
  page.label("Billed to", M, y, 260);
  let toEnd = y + 13;
  toEnd += text(client.name, M, toEnd, { size: 11, bold: true, width: 290 });
  const clinicLines = [[client.doctorName !== client.name ? client.doctorName : null, client.phone].filter(Boolean).join("  ·  "), client.address, client.gstin ? `GSTIN ${client.gstin}` : null].filter(Boolean).join("\n");
  if (clinicLines) toEnd += 1 + text(clinicLines, M, toEnd + 1, { size: 9, color: MUTED, width: 290 });
  const fact = (label: string, value: string, x: number, w: number, color = INK) => {
    page.label(label, x, y, w);
    text(value, x, y + 13, { size: 10.5, bold: true, color, width: w });
  };
  fact("Date", formatDentalDate(invoice.invoiceDate), edge - 190, 90);
  // Where it stands, as a stamp in its own colour at the right edge.
  doc.font("latin-bold").fontSize(9);
  const stampW = doc.widthOfString(status) + 20;
  page.label("Status", edge - stampW, y, stampW);
  doc.roundedRect(edge - stampW, y + 11, stampW, 19, 9.5).fill(tint(tone, 0.88));
  text(status, edge - stampW, y + 14, { size: 9, bold: true, color: tone, width: stampW, align: "center" });
  y = Math.max(toEnd, y + 32) + 14;

  page.y = y;

  // ——— Items. The delivery column is there only when something was delivered. ———
  const delivered = invoice.items.some((item) => item.deliveryDate);
  const parts = invoice.items.map((item) => splitTeeth(item.details));
  const teethW = teethColumn(parts.map((part) => part.teeth), delivered ? 110 : 150);
  let lastGroup: string | null = null;
  page.table(
    [
      { label: "No.", width: 34 },
      { label: "Item", width: 0 },
      ...(teethW ? [{ label: "Teeth", width: teethW, align: "center" as const }] : []),
      ...(delivered ? [{ label: "Delivered", width: 74 }] : []),
      { label: "Units", width: 42, align: "right" as const },
      { label: "Price", width: 76, align: "right" as const },
      { label: "Amount", width: 86, align: "right" as const },
    ],
    invoice.items.map((item, index) => {
      // One band says whose work it is, who ordered it and when, and its items sit under it.
      // Orders of one patient, doctor and day share the band; each item then has its own order id.
      const key = billGroup(item);
      const starts = Boolean(key) && key !== lastGroup;
      lastGroup = key;
      const orders = [...new Set(invoice.items.filter((other) => key && billGroup(other) === key).map((other) => other.groupId).filter(Boolean))];
      // The clinic's own doctor is already under Billed to: only another one is named here.
      const plainName = (name: string | null | undefined) => (name ?? "").replace(/^dr\.?\s*/i, "").trim().toLowerCase();
      const doctor = item.doctorName && plainName(item.doctorName) !== plainName(client.doctorName) ? `Dr. ${item.doctorName.replace(/^dr\.?\s*/i, "")}` : null;
      const order = orders.length === 1 ? `Order ${orders[0]}` : null;
      const who = [item.patientRef ? `Patient ${item.patientRef}` : null, doctor].filter(Boolean).join("  ·  ");
      const ordered = [who ? order : null, item.orderDate ? `Ordered ${formatDentalDate(item.orderDate)}` : null].filter(Boolean).join("  ·  ");
      const sub = [item.orderId && (orders.length > 1 || item.orderId !== item.groupId) ? item.orderId : null, parts[index]!.rest].filter(Boolean).join(" · ");
      // Which teeth, on which side, in words; the cross beside it shows the same.
      const under = [teethWords(parts[index]!.teeth), sub].filter(Boolean).join(" · ");
      return {
        band: starts ? who || order || ordered || null : null,
        bandRight: starts && (who || order) ? ordered || null : null,
        cells: [
          String(index + 1),
          { text: item.service, sub: under || null, note: parts[index]!.warranty, strong: true },
          ...(teethW ? [parts[index]!.teeth.length ? teethDrawing(page, parts[index]!.teeth) : ""] : []),
          ...(delivered ? [formatDentalDate(item.deliveryDate)] : []),
          String(item.units),
          rupees(item.rate),
          { text: rupees(item.amount), strong: true },
        ],
      };
    }),
    // Closer rows on a longer bill keep it on one page.
    { dense: invoice.items.length > 1 },
  );

  // ——— Two halves close the bill: a soft box with the amount in words and the code that pays it on the left,
  // the sums on the right, in line with the Amount column, down to what is still owed. A draft or cancelled
  // bill owes nothing: it ends at its total. ———
  // Without a discount or GST the subtotal is the total: not written twice.
  const rows: Array<[string, string, string?]> = invoice.discount > 0 || invoice.gstRate > 0 ? [["Subtotal", rupees(invoice.subtotal)]] : [];
  if (invoice.discount > 0) rows.push(["Discount", `− ${rupees(invoice.discount)}`]);
  if (invoice.gstRate > 0) {
    if (invoice.gstMode === "inter") rows.push([`IGST (${invoice.gstRate}%)`, rupees(invoice.igst)]);
    else rows.push([`CGST (${invoice.gstRate / 2}%)`, rupees(invoice.cgst)], [`SGST (${invoice.gstRate / 2}%)`, rupees(invoice.sgst)]);
  }
  rows.push(["Total", rupees(invoice.total)]);
  // Money can come in any part on any day. One plain payment is told in its own line; more get a table under the box.
  const received = invoice.payments.filter((payment) => payment.amount !== 0).sort((a, b) => a.date.localeCompare(b.date));
  const only = received.length === 1 && received[0]!.amount === invoice.paid && !received[0]!.ref ? received[0]! : null;
  const paidLine = only ? `Received ${formatDentalDate(only.date)} · ${MODE_WORDS[only.mode] ?? only.mode}` : "Received";
  if (invoice.paid > 0) rows.push([paidLine, rupees(invoice.paid)]);
  const payable = live ? invoice.balance : 0;
  const upi = payable > 0 && lab.deskUpiVpa ? buildUpiPayUrl({ vpa: lab.deskUpiVpa, payeeName: legal, amount: payable, note: invoice.invoiceNo })?.replaceAll("+", "%20") : null;
  const pad = 10;
  const plate = 68;
  const sumW = 232;
  const sumX = edge - sumW;
  const wordsX = M + (upi ? pad + plate + 12 : 14);
  const wordsW = sumX - 16 - pad - wordsX;
  const words = rupeesInWords(invoice.total);
  const wordsH = 11 + page.heightOf(words, 9, wordsW);
  const scan = upi ? `Scan to pay by UPI\n${lab.deskUpiVpa}` : "";
  // Draws the bank details, or only measures them.
  const bankX = M + (upi ? pad + 4 : 14);
  const bankW = sumX - 16 - pad - bankX;
  const bank = (at: number, draw: boolean) => {
    let height = 0;
    for (const line of (style.bankDetails ?? "").split("\n")) {
      const [, label, value] = BANK_LINE.exec(line) ?? [];
      const indent = label ? BANK_LABEL_W : 0;
      if (draw && label) text(label, bankX, at + height, { size: 9, color: MUTED });
      if (draw) text(value ?? line, bankX + indent, at + height, { size: 9, bold: Boolean(label), width: bankW - indent });
      height += page.heightOf(value ?? line, 9, bankW - indent, Boolean(label));
    }
    return height;
  };
  const bankH = style.bankDetails ? 10 + 12 + bank(0, false) : 0;
  const payH = Math.max(upi ? plate : 0, wordsH + (upi ? 3 + page.heightOf(scan, 8, wordsW) : 0));
  const owedH = live ? 36 : 0;
  const lineH = 16.5;
  const ruled = rows[0]![0] !== "Total";
  const boxH = Math.max(payH + bankH + pad * 2, 4 + rows.length * lineH + (ruled ? 6 : 0) + (live ? 4 : 0) + owedH);

  const noteH = invoice.notes ? 13 + page.heightOf(invoice.notes, 9.5, inner) + 12 : 0;

  // The foot: terms and signature, then how to reach the lab.
  const reach = [
    { label: "Mobile", value: lab.phone },
    { label: "Email", value: labEmail(style, input.ownerEmail) },
    ...(style.details ?? []).filter((row) => row.label && !isEmail(row)),
  ].filter((row): row is { label: string; value: string } => Boolean(row.value));
  const loose = (style.details ?? []).filter((row) => !row.label).map((row) => row.value).join("   ·   ");
  // Each cell is as wide as its text, so an email or the hours stay on one line; what does not fit starts a new row.
  const cells = reach.map((cell) => {
    doc.font("latin-bold").fontSize(9);
    return { ...cell, width: Math.min(inner, Math.max(56, doc.widthOfString(cell.value) + 6)) };
  });
  const reachRows: Array<typeof cells> = [];
  for (const cell of cells) {
    const row = reachRows.at(-1);
    if (row && row.reduce((sum, item) => sum + item.width + 18, cell.width) <= inner) row.push(cell);
    else reachRows.push([cell]);
  }
  const rowHeights = reachRows.map((row) => 11 + Math.max(...row.map((cell) => page.heightOf(cell.value, 9, cell.width, true))) + 6);
  const looseH = loose ? page.heightOf(loose, 9, inner) + 5 : 0;
  const reachH = reach.length || loose ? 10 + rowHeights.reduce((sum, height) => sum + height, 0) + looseH : 0;
  const signW = 180;
  const signX = M + inner - signW;
  const termsW = inner - signW - 40;
  const termsH = style.terms ? page.heightOf(style.terms, 9, termsW) + 12 : 0;
  const footH = Math.max(40, termsH) + 5 + reachH;

  // The sums, the payments and the signature stay on one page. When they do not fit, the sums stay under the
  // items and the rest goes over together; with nothing to go with it, the signature takes the sums along.
  const paymentsH = received.length && !only ? 34 + received.length * 22 : 0;
  const rest = noteH + paymentsH + footH;
  const split = noteH + paymentsH > 0 && page.room < boxH + 14 + rest && page.room >= boxH + 14;
  page.ensure(!split && boxH + 14 + rest < 600 ? boxH + 14 + rest : boxH + 14);
  const top = page.y;
  doc.roundedRect(M, top, sumX - 16 - M, boxH, 8).fill(page.tint);

  y = top + pad;
  if (upi) {
    // White around the code, or phones cannot find its edges.
    doc.roundedRect(M + pad, y, plate, plate, 5).fill("#ffffff");
    const code = QRCode.create(upi, { errorCorrectionLevel: "L" }).modules;
    const cell = (plate - 8) / code.size;
    for (let row = 0; row < code.size; row += 1) {
      for (let col = 0; col < code.size; col += 1) {
        // A hair over one cell, so viewers show no white lines between them.
        if (code.get(row, col)) doc.rect(M + pad + 4 + col * cell, y + 4 + row * cell, cell + 0.1, cell + 0.1);
      }
    }
    doc.fill("#000000");
  }
  page.label("Total in words", wordsX, y, wordsW);
  text(words, wordsX, y + 11, { size: 9, width: wordsW });
  if (upi) text(scan, wordsX, y + wordsH + 3, { size: 8, color: MUTED, width: wordsW });

  if (bankH) {
    page.label("Bank transfer", bankX, y + payH + 10, bankW);
    bank(y + payH + 22, true);
  }

  y = top + 4;
  for (const [name, value] of rows) {
    const total = name === "Total";
    if (total && ruled) {
      doc.moveTo(sumX + 10, y + 1).lineTo(sumX + sumW - 10, y + 1).lineWidth(0.8).strokeColor(LINE).stroke();
      y += 6;
    }
    text(name, sumX + 10, y + (total ? 0 : 1), { size: total ? 11 : 9, bold: total, color: total ? INK : MUTED });
    text(value, sumX + sumW - 110, y - (total ? 1 : 0), { size: total ? 12 : 9.5, bold: total, color: name === paidLine ? PAID : INK, width: 100, align: "right" });
    y += lineH;
  }

  // What is still owed, right under the sums. Paid or not, the box keeps the lab's colour; the status above says PAID.
  if (live) {
    // Level with the box beside it, unless that is much taller.
    const at = top + boxH - owedH - y > 30 ? y + 4 : top + boxH - owedH;
    const small = paidUp ? "Nothing is left to pay" : invoice.dueDate && invoice.dueShown !== false ? `Please pay by ${formatDentalDate(invoice.dueDate)}` : "";
    doc.roundedRect(sumX, at, sumW, owedH, 6).fill(page.accent);
    text(paidUp ? "Paid in full" : "Balance due", sumX + 10, at + (small ? 6 : 11), { size: 10, bold: true, color: page.onAccent });
    if (small) text(small, sumX + 10, at + 20.5, { size: 7.5, color: page.onAccent });
    text(rupees(paidUp ? 0 : invoice.balance), sumX + sumW - 130, at + 7, { size: 16, bold: true, color: page.onAccent, width: 120, align: "right" });
  }
  page.y = top + boxH + 14;
  if (split && rest < 600) page.ensure(rest);

  if (invoice.notes) {
    page.ensure(noteH - 12);
    page.label("Note", M, page.y, inner);
    text(invoice.notes, M, page.y + 13, { size: 9.5, width: inner });
    page.y += noteH;
  }

  // Each payment shows what was left after it.
  if (received.length && !only) {
    let left = invoice.total;
    page.ensure(74);
    page.table(
      [{ label: "Payment received", width: 110 }, { label: "Paid by", width: 0 }, { label: "Amount", width: 100, align: "right" }, { label: "Left to pay", width: 100, align: "right" }],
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
      { dense: true, quiet: true },
    );
  }

  // The foot goes down by the page's end when there is room. The part above leaves more space than it needs.
  page.y -= 12;
  page.ensure(footH);
  const foot = Math.max(page.y, page.H - 50 - 2 - footH);
  if (style.terms) {
    page.label("Terms", M, foot, termsW);
    text(style.terms, M, foot + 12, { size: 9, color: MUTED, width: termsW });
  }
  const signY = foot + 24;
  if (style.signatory) text(style.signatory, signX, signY - 15, { size: 10, bold: true, width: signW, align: "center" });
  doc.moveTo(signX, signY).lineTo(signX + signW, signY).lineWidth(0.8).strokeColor(INK).stroke();
  text("Authorised signature", signX, signY + 5, { size: 8, color: MUTED, width: signW, align: "center" });
  if (reachH) {
    let ry = foot + footH - reachH;
    doc.moveTo(M, ry).lineTo(edge, ry).lineWidth(0.8).strokeColor(LINE).stroke();
    ry += 10;
    reachRows.forEach((row, at) => {
      const gap = row.length > 1 ? Math.min(64, (inner - row.reduce((sum, cell) => sum + cell.width, 0)) / (row.length - 1)) : 0;
      let x = M;
      for (const cell of row) {
        page.label(cell.label, x, ry, cell.width);
        text(cell.value, x, ry + 11, { size: 9, bold: true, width: cell.width });
        x += cell.width + gap;
      }
      ry += rowHeights[at]!;
    });
    if (loose) text(loose, M, ry - 1, { size: 9, color: MUTED, width: inner });
  }
  return page.finish();
}

export type DentalStatementRow = { date: string; kind: "invoice" | "payment"; invoiceId: string; invoiceNo: string; particulars: string; debit: number; credit: number; /** Owed after this line. */ balance: number };

/** One item the lab made for the clinic. No amount: its price is not set yet. */
export type DentalWorkLine = {
  date: string;
  caseId: string | null;
  orderId: string | null;
  patientRef: string | null;
  service: string;
  details: string | null;
  units: number;
  amount: number | null;
  invoiceId: string | null;
  invoiceNo: string | null;
  delivered: boolean;
};

/** "December 2026" for a whole month (or this month so far), else its two dates. */
export function statementPeriod(from: string, to: string, today: string) {
  const [year, month] = from.split("-").map(Number) as [number, number];
  const last = new Date(Date.UTC(year, month, 0)).toISOString().slice(0, 10);
  const whole = from.endsWith("-01") && (to === last || (to === today && to.slice(0, 7) === from.slice(0, 7)));
  return whole ? new Date(Date.UTC(year, month - 1, 1)).toLocaleDateString("en-IN", { month: "long", year: "numeric", timeZone: "UTC" }) : `${formatDentalDate(from)} – ${formatDentalDate(to)}`;
}

/**
 * A clinic's statement for a period, in the lab's own look: the four figures, each item made,
 * then the account (brought forward, bills, payments, running balance) and what is owed.
 */
export function renderDentalStatementPdf(input: {
  lab: ClinicRecord;
  client: DentalLabClient;
  from: string;
  to: string;
  work: DentalWorkLine[];
  rows: DentalStatementRow[];
  opening: number;
  invoiced: number;
  received: number;
  balance: number;
  /** Paid ahead and not used on a bill yet. */
  advance: number;
  overdue: number;
  ownerEmail: string | null;
  style?: DentalInvoiceStyle;
  logo?: Buffer | null;
}): Promise<Buffer> {
  const { client, lab } = input;
  const { doc, done, text, heightOf, left, right, width, top, ACCENT, TINT, STRONG_TINT, footer } = labDocument({ ...input, title: `Statement ${client.name}` });
  const today = new Date().toLocaleDateString("en-CA", { timeZone: lab.timezone || "Asia/Kolkata" });
  const period = statementPeriod(input.from, input.to, today);
  const rupees = (value: number) => `₹${money(value)}`;

  text("Statement", left, top + 14, { size: 22, color: INK });
  text(period, left, top + 19, { size: 14, color: ACCENT, width, align: "right" });

  // ——— Who it is for ———
  let y = top + 50;
  const who = [client.doctorName, client.address, client.phone, client.gstin ? `GSTIN ${client.gstin}` : null].filter(Boolean).join(" · ");
  const nameH = heightOf(client.name, 13, 320);
  const whoH = who ? heightOf(who, 9, 320) + 3 : 0;
  text("FOR", left, y, { size: 8, color: ACCENT });
  text(client.name, left, y + 12, { size: 13, width: 320 });
  if (who) text(who, left, y + 15 + nameH, { size: 9, color: MUTED, width: 320 });
  text("Printed", 400, y, { size: 8, color: MUTED, width: right - 400, align: "right" });
  text(formatDentalDate(today), 400, y + 12, { size: 10, width: right - 400, align: "right" });
  y += 12 + nameH + whoH + 14;

  // ——— The four figures ———
  const tiles: Array<[string, number]> = [["Brought forward", input.opening], ["Billed", input.invoiced], ["Received", input.received], ["Balance due", input.balance]];
  const gap = 8;
  const tileW = (width - gap * 3) / 4;
  tiles.forEach(([label, value], index) => {
    const x = left + index * (tileW + gap);
    const last = index === 3;
    doc.roundedRect(x, y, tileW, 52, 6).fill(last ? ACCENT : TINT);
    text(label, x + 10, y + 10, { size: 8.5, color: last ? "#ffffff" : MUTED, width: tileW - 20 });
    text(rupees(value), x + 10, y + 25, { size: rupees(value).length > 12 ? 11.5 : 14, color: last ? "#ffffff" : INK, width: tileW - 20 });
  });
  y += 74;

  // ——— Tables: their header is repeated on every page ———
  const bottom = 786;
  type Col = { label: string; x: number; w: number; right?: boolean };
  const table = (title: string, note: string, cols: Col[], rows: Array<{ cells: string[]; sub?: string; subAt?: number; strong?: boolean }>) => {
    const head = () => {
      doc.rect(left, y, width, 22).fill(ACCENT);
      for (const col of cols) text(col.label, col.x, y + 7, { size: 8, color: "#ffffff", width: col.w, align: col.right ? "right" : undefined });
      y += 22;
    };
    if (y + 90 > bottom) {
      doc.addPage();
      y = 50;
    }
    text(title, left, y, { size: 12.5 });
    text(note, left, y + 2, { size: 9, color: MUTED, width, align: "right" });
    y += 20;
    head();
    for (const row of rows) {
      const at = cols[row.subAt ?? 0]!;
      const subH = row.sub ? heightOf(row.sub, 8.5, at.w) + 1 : 0;
      const tall = Math.max(...row.cells.map((cell, index) => (cell ? heightOf(cell, 9.5, cols[index]!.w) + (index === (row.subAt ?? 0) ? subH : 0) : 0)));
      const h = tall + 12;
      if (y + h > bottom) {
        doc.addPage();
        y = 50;
        head();
      }
      if (row.strong) doc.rect(left, y, width, h).fill(STRONG_TINT);
      row.cells.forEach((cell, index) => {
        const col = cols[index]!;
        if (cell) text(cell, col.x, y + 6, { size: 9.5, width: col.w, align: col.right ? "right" : undefined });
      });
      if (row.sub) text(row.sub, at.x, y + 6 + heightOf(row.cells[row.subAt ?? 0]!, 9.5, at.w) + 1, { size: 8.5, color: MUTED, width: at.w });
      y += h;
      if (!row.strong) doc.moveTo(left, y).lineTo(right, y).lineWidth(0.5).strokeColor(LINE).stroke();
    }
    y += 24;
  };

  const units = input.work.reduce((sum, row) => sum + row.units, 0);
  const priced = input.work.reduce((sum, row) => sum + (row.amount ?? 0), 0);
  if (input.work.length) {
    table(
      "Work made",
      `${input.work.length} item${input.work.length === 1 ? "" : "s"} · ${units} unit${units === 1 ? "" : "s"}`,
      [
        { label: "Delivered", x: left + 8, w: 58 },
        { label: "Patient", x: left + 70, w: 82 },
        { label: "Item", x: left + 158, w: 168 },
        { label: "Units", x: left + 330, w: 28, right: true },
        { label: "Bill", x: left + 368, w: 66 },
        { label: "Amount (₹)", x: left + 434, w: width - 442, right: true },
      ],
      [
        ...input.work.map((row) => ({
          cells: [!row.delivered ? "In work" : formatDentalDate(row.date).replace(/ 20(\d\d)$/, " $1"), row.patientRef ?? "-", row.service, String(row.units), row.invoiceNo ?? "Not billed", row.amount === null ? "-" : row.amount ? money(row.amount) : "Free"],
          sub: [row.orderId, row.details].filter(Boolean).join(" · ") || undefined,
          subAt: 2,
        })),
        { cells: ["Total", "", "", String(units), "", money(priced)], strong: true },
      ],
    );
  }

  table(
    "Account",
    "Bills and payments, in order",
    [
      { label: "Date", x: left + 8, w: 70 },
      { label: "Details", x: left + 82, w: 190 },
      { label: "Billed (₹)", x: left + 276, w: 68, right: true },
      { label: "Received (₹)", x: left + 350, w: 68, right: true },
      { label: "Balance (₹)", x: left + 424, w: width - 432, right: true },
    ],
    [
      { cells: [formatDentalDate(input.from), "Brought forward", "", "", money(input.opening)] },
      ...input.rows.map((row) => ({
        cells: [formatDentalDate(row.date), row.particulars, row.debit ? money(row.debit) : "", row.credit ? money(row.credit) : "", money(row.balance)],
        sub: row.kind === "payment" ? `For ${row.invoiceNo}` : undefined,
        subAt: 1,
      })),
      { cells: ["", "Balance due", money(input.invoiced), money(input.received), money(input.balance)], strong: true },
    ],
  );
  const notes: Array<[string, string]> = [];
  if (input.overdue > 0) notes.push([`${rupees(input.overdue)} is past its due date today.`, DUE]);
  if (input.advance > 0) notes.push([`Advance with the lab, not used on a bill yet: ${rupees(input.advance)}`, MUTED]);
  for (const [note, color] of notes) {
    text(note, left, y - 14, { size: 9.5, color, width, align: "right" });
    y += 15;
  }

  // The signature needs its own room at the bottom.
  if (y > 750) doc.addPage();
  footer();
  const pages = doc.bufferedPageRange();
  if (pages.count > 1) {
    for (let index = pages.start; index < pages.start + pages.count; index += 1) {
      doc.switchToPage(index);
      text(`${client.name} · ${period} · Page ${index + 1} of ${pages.count}`, left, 814, { size: 7.5, color: MUTED, width, align: "center" });
    }
  }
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

