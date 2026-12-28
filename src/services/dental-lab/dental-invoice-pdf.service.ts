import { readFile } from "node:fs/promises";
import { fileURLToPath } from "node:url";
import QRCode from "qrcode";
import { rupeesInWords } from "../../lib/rupees-in-words.ts";
import { buildUpiPayUrl } from "../../lib/upi-pay.ts";
import type { ClinicRecord } from "../../repositories/clinic.repository.ts";
import { DEFAULT_DENTAL_INVOICE_STYLE, type DentalInvoice, type DentalInvoiceStyle, type DentalLabClient } from "../../repositories/dental-lab.repository.ts";
import { fetchLogo } from "../clinic/rx-pdf.service.ts";
import { letterheadDocument } from "../shared/letterhead-pdf.ts";
import { teethColumn, teethDrawing } from "./teeth-pdf.ts";
import { splitTeeth, teethWords } from "./teeth.ts";

const INK = "#102f2b";
const MUTED = "#5b6f6a";
const LINE = "#d5dfdb";

/** What sits under one heading on a bill: a patient's work ordered on one day. A bill made before those were kept goes by its order. */
const billGroup = (item: DentalInvoice["items"][number]) =>
  item.kind && !item.chargeOf ? "charges" : item.orderDate ? [item.patientRef, item.doctorName, item.orderDate].join("|") : (item.groupId ?? item.patientRef ?? null);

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


const MODE_WORDS: Record<string, string> = { cash: "Cash", upi: "UPI", bank: "Bank transfer", cheque: "Cheque", other: "Other" };
const PAID = "#15803d";
const DUE = "#b91c1c";

const rupees = (value: number) => `${value < 0 ? "− " : ""}₹${Math.abs(value).toLocaleString("en-IN", { minimumFractionDigits: Number.isInteger(value) ? 0 : 2, maximumFractionDigits: 2 })}`;

type LabPage = ReturnType<typeof letterheadDocument>;
type PaperInput = { lab: ClinicRecord; ownerEmail: string | null; style: DentalInvoiceStyle; logo?: Buffer | null };
const legalName = (lab: ClinicRecord) => lab.legalName?.trim() || lab.name;

/** The top of every paper of the lab: its letterhead and what this is. One to a clinic (bill, statement) then says for whom, when and where it stands. */
function labPaper(input: PaperInput & { title: string; meta: string; to?: { client: DentalLabClient; dateLabel: string; date: string; status: string; tone: string } }) {
  const { lab, style, title, to } = input;
  const legal = legalName(lab);
  const page = letterheadDocument({
    title: `${to?.client.name ?? legal} · ${title} ${input.meta}`,
    accent: style.accent,
    plain: true,
    head: { name: legal, logo: input.logo ?? null, logoWidth: 120 },
    band: { label: title, meta: input.meta },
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
  text(title, edge - 170, y - 2, { size: title.length > 11 ? 20 : 24, bold: true, color: page.accentText, width: 170, align: "right" });
  text(input.meta, edge - 170, y + 33, { size: 11, bold: true, width: 170, align: "right" });
  y = Math.max(y + mark.height, ny) + 12;
  doc.moveTo(M, y).lineTo(edge, y).lineWidth(0.8).strokeColor(LINE).stroke();
  y += 14;

  page.y = y;
  if (!to) return page;

  const { client, status, tone } = to;
  // ——— One row: for whom, when, and where it stands ———
  page.label("Billed to", M, y, 260);
  let toEnd = y + 13;
  toEnd += text(client.name, M, toEnd, { size: 11, bold: true, width: 290 });
  const clinicLines = [[client.doctorName !== client.name ? client.doctorName : null, client.phone].filter(Boolean).join("  ·  "), client.address, client.gstin ? `GSTIN ${client.gstin}` : null].filter(Boolean).join("\n");
  if (clinicLines) toEnd += 1 + text(clinicLines, M, toEnd + 1, { size: 9, color: MUTED, width: 290 });
  page.label(to.dateLabel, edge - 190, y, 90);
  text(formatDentalDate(to.date), edge - 190, y + 13, { size: 10.5, bold: true, width: 90 });
  // Where it stands, as a stamp in its own colour at the right edge.
  doc.font("latin-bold").fontSize(9);
  const stampW = doc.widthOfString(status) + 20;
  page.label("Status", edge - stampW, y, stampW);
  doc.roundedRect(edge - stampW, y + 11, stampW, 19, 9.5).fill(tint(tone, 0.88));
  text(status, edge - stampW, y + 14, { size: 9, bold: true, color: tone, width: stampW, align: "center" });
  y = Math.max(toEnd, y + 32) + 14;

  page.y = y;
  return page;
}

/** The name of a table, with a short note at the right. Never alone at the end of a page: the table's head and first row come with it. */
function heading(page: LabPage, title: string, note = "") {
  page.ensure(110);
  page.text(title, page.M, page.y + 4, { size: 12, bold: true });
  if (note) page.text(note, page.M, page.y + 6.5, { size: 8.5, color: MUTED, width: page.inner, align: "right" });
  page.y += 25;
}

type SumRow = { name: string; value: string; color?: string };

/**
 * The money part of a paper, in two halves: a soft box with the amount in words and how to pay it (UPI code,
 * bank) on the left; the sums on the right, in line with the Amount column, down to what is still owed.
 * Measured first, so the caller can keep it on one page.
 */
function moneyBox(page: LabPage, input: PaperInput & { words: { label: string; text: string }; rows: SumRow[]; /** What the UPI code asks for; 0 for no code. */ payable: number; payNote: string; owed: { label: string; small: string; value: string } | null }) {
  const { lab, style, rows } = input;
  const { doc, text, M, inner } = page;
  const edge = M + inner;
  const legal = legalName(lab);
  const upi = input.payable > 0 && lab.deskUpiVpa ? buildUpiPayUrl({ vpa: lab.deskUpiVpa, payeeName: legal, amount: input.payable, note: input.payNote })?.replaceAll("+", "%20") : null;
  const pad = 10;
  const plate = 68;
  const sumW = 232;
  const sumX = edge - sumW;
  const wordsX = M + (upi ? pad + plate + 12 : 14);
  const wordsW = sumX - 16 - pad - wordsX;
  const words = input.words.text;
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
  const owedH = input.owed ? 36 : 0;
  const lineH = 16.5;
  const ruled = rows[0]!.name !== "Total" && rows.some((row) => row.name === "Total");
  const boxH = Math.max(payH + bankH + pad * 2, 4 + rows.length * lineH + (ruled ? 6 : 0) + (input.owed ? 4 : 0) + owedH);
  const draw = () => {
    const top = page.y;
    doc.roundedRect(M, top, sumX - 16 - M, boxH, 8).fill(page.tint);

    let y = top + pad;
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
    page.label(input.words.label, wordsX, y, wordsW);
    text(words, wordsX, y + 11, { size: 9, width: wordsW });
    if (upi) text(scan, wordsX, y + wordsH + 3, { size: 8, color: MUTED, width: wordsW });

    if (bankH) {
      page.label("Bank transfer", bankX, y + payH + 10, bankW);
      bank(y + payH + 22, true);
    }

    y = top + 4;
    for (const { name, value, color } of rows) {
      const total = name === "Total";
      if (total && ruled) {
        doc.moveTo(sumX + 10, y + 1).lineTo(sumX + sumW - 10, y + 1).lineWidth(0.8).strokeColor(LINE).stroke();
        y += 6;
      }
      text(name, sumX + 10, y + (total ? 0 : 1), { size: total ? 11 : 9, bold: total, color: total ? INK : MUTED });
      text(value, sumX + sumW - 110, y - (total ? 1 : 0), { size: total ? 12 : 9.5, bold: total, color: color ?? INK, width: 100, align: "right" });
      y += lineH;
    }

    // What is still owed, right under the sums, in the lab's colour paid or not: the badge above says PAID.
    if (input.owed) {
      const { label, small, value } = input.owed;
      // Level with the box beside it, unless that is much taller.
      const at = top + boxH - owedH - y > 30 ? y + 4 : top + boxH - owedH;
      doc.roundedRect(sumX, at, sumW, owedH, 6).fill(page.accent);
      text(label, sumX + 10, at + (small ? 6 : 11), { size: 10, bold: true, color: page.onAccent });
      if (small) text(small, sumX + 10, at + 20.5, { size: 7.5, color: page.onAccent, width: 120 });
      text(value, sumX + sumW - 130, at + 7, { size: 16, bold: true, color: page.onAccent, width: 120, align: "right" });
    }
    page.y = top + boxH + 14;
  };
  return { height: boxH, draw };
}

/** The end of a paper: terms and signature, then how to reach the lab. It goes down by the page's end when there is room. */
function labFoot(page: LabPage, input: PaperInput) {
  const { lab, style } = input;
  const { doc, text, M, inner } = page;
  const edge = M + inner;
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
  const draw = () => {
    // The foot goes down by the page's end when there is room. The part above leaves more space than it needs.
    page.y -= 12;
    page.ensure(footH);
    const at = Math.max(page.y, page.H - 50 - 2 - footH);
    if (style.terms) {
      page.label("Terms", M, at, termsW);
      text(style.terms, M, at + 12, { size: 9, color: MUTED, width: termsW });
    }
    const signY = at + 24;
    if (style.signatory) text(style.signatory, signX, signY - 15, { size: 10, bold: true, width: signW, align: "center" });
    doc.moveTo(signX, signY).lineTo(signX + signW, signY).lineWidth(0.8).strokeColor(INK).stroke();
    text("Authorised signature", signX, signY + 5, { size: 8, color: MUTED, width: signW, align: "center" });
    if (reachH) {
      let ry = at + footH - reachH;
      doc.moveTo(M, ry).lineTo(edge, ry).lineWidth(0.8).strokeColor(LINE).stroke();
      ry += 10;
      reachRows.forEach((row, index) => {
        const gap = row.length > 1 ? Math.min(64, (inner - row.reduce((sum, cell) => sum + cell.width, 0)) / (row.length - 1)) : 0;
        let x = M;
        for (const cell of row) {
          page.label(cell.label, x, ry, cell.width);
          text(cell.value, x, ry + 11, { size: 9, bold: true, width: cell.width });
          x += cell.width + gap;
        }
        ry += rowHeights[index]!;
      });
      if (loose) text(loose, M, ry - 1, { size: 9, color: MUTED, width: inner });
    }
  };
  return { height: footH, draw };
}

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
  const paper: PaperInput = { ...input, style: input.style ?? DEFAULT_DENTAL_INVOICE_STYLE };
  const live = invoice.status !== "draft" && invoice.status !== "cancelled";
  const paidUp = live && invoice.balance <= 0;
  const status = invoice.status === "cancelled" ? "CANCELLED" : invoice.status === "draft" ? "DRAFT" : paidUp ? "PAID" : invoice.paid > 0 ? "PART PAID" : "UNPAID";
  const tone = paidUp ? PAID : invoice.status === "cancelled" || invoice.status === "draft" ? MUTED : invoice.paid > 0 ? "#b45309" : DUE;
  const title = invoice.gstRate > 0 && lab.gstin ? "Tax Invoice" : "Invoice";

  const page = labPaper({ ...paper, title, meta: invoice.invoiceNo, to: { client, dateLabel: "Date", date: invoice.invoiceDate, status, tone } });
  const { text, M, inner } = page;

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
        band: starts ? (key === "charges" ? "Extra charges" : who || order || ordered || null) : null,
        bandRight: starts && (who || order) ? ordered || null : null,
        cells: [
          String(index + 1),
          { text: item.service, sub: under || null, note: parts[index]!.warranty, strong: true },
          ...(teethW ? [parts[index]!.teeth.length ? teethDrawing(page, parts[index]!.teeth) : ""] : []),
          ...(delivered ? [formatDentalDate(item.deliveryDate)] : []),
          // An extra charge is one amount: no units, no price for one.
          item.kind ? "" : String(item.units),
          item.kind ? "" : rupees(item.rate),
          { text: rupees(item.amount), strong: true },
        ],
      };
    }),
    // Closer rows on a longer bill keep it on one page.
    { dense: invoice.items.length > 1 },
  );

  // ——— The sums. ———
  // Without a discount or GST the subtotal is the total: not written twice.
  const rows: SumRow[] = invoice.discount > 0 || invoice.gstRate > 0 ? [{ name: "Subtotal", value: rupees(invoice.subtotal) }] : [];
  if (invoice.discount > 0) rows.push({ name: "Discount", value: `− ${rupees(invoice.discount)}` });
  if (invoice.gstRate > 0) {
    if (invoice.gstMode === "inter") rows.push({ name: `IGST (${invoice.gstRate}%)`, value: rupees(invoice.igst) });
    else rows.push({ name: `CGST (${invoice.gstRate / 2}%)`, value: rupees(invoice.cgst) }, { name: `SGST (${invoice.gstRate / 2}%)`, value: rupees(invoice.sgst) });
  }
  rows.push({ name: "Total", value: rupees(invoice.total) });
  // Money can come in any part on any day. One plain payment is told in its own line; more get a table under the box.
  const received = invoice.payments.filter((payment) => payment.amount !== 0).sort((a, b) => a.date.localeCompare(b.date));
  const only = received.length === 1 && received[0]!.amount === invoice.paid && !received[0]!.ref ? received[0]! : null;
  const paidLine = only ? `Received ${formatDentalDate(only.date)} · ${MODE_WORDS[only.mode] ?? only.mode}` : "Received";
  if (invoice.paid > 0) rows.push({ name: paidLine, value: rupees(invoice.paid), color: PAID });
  const closing = moneyBox(page, {
    ...paper,
    words: { label: "Total in words", text: rupeesInWords(invoice.total) },
    rows,
    payable: live ? invoice.balance : 0,
    payNote: invoice.invoiceNo,
    // A draft or cancelled bill owes nothing: it ends at its total.
    owed: live
      ? {
          label: paidUp ? "Paid in full" : "Balance due",
          small: paidUp ? "Nothing is left to pay" : invoice.dueDate && invoice.dueShown !== false ? `Please pay by ${formatDentalDate(invoice.dueDate)}` : "",
          value: rupees(paidUp ? 0 : invoice.balance),
        }
      : null,
  });
  const foot = labFoot(page, paper);
  const noteH = invoice.notes ? 13 + page.heightOf(invoice.notes, 9.5, inner) + 12 : 0;

  // The sums, the payments and the signature stay on one page. When they do not fit, the sums stay under the
  // items and the rest goes over together; with nothing to go with it, the signature takes the sums along.
  const paymentsH = received.length && !only ? 34 + received.length * 22 : 0;
  const rest = noteH + paymentsH + foot.height;
  const split = noteH + paymentsH > 0 && page.room < closing.height + 14 + rest && page.room >= closing.height + 14;
  page.ensure(!split && closing.height + 14 + rest < 600 ? closing.height + 14 + rest : closing.height + 14);
  closing.draw();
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

  foot.draw();
  return page.finish();
}

export type DentalStatementRow = { date: string; kind: "invoice" | "payment"; invoiceId: string; invoiceNo: string; particulars: string; debit: number; credit: number; /** Owed after this line. */ balance: number };

/** One item the lab made for the clinic. No amount: its price is not set yet. */
export type DentalWorkLine = {
  date: string;
  /** An extra charge, not work: it has no units. */
  charge?: boolean;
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
 * A clinic's statement for a period, with the invoice's own look. The account in short comes first (brought
 * forward, billed, received, what is owed and how to pay it), then each item made, then every bill and payment.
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
  /** What the clinic owes today, on every bill. */
  owedNow: number;
  /** Paid ahead and not used on a bill yet. */
  advance: number;
  overdue: number;
  ownerEmail: string | null;
  style?: DentalInvoiceStyle;
  logo?: Buffer | null;
}): Promise<Buffer> {
  const { lab, balance, work } = input;
  const paper: PaperInput = { ...input, style: input.style ?? DEFAULT_DENTAL_INVOICE_STYLE };
  const today = new Date().toLocaleDateString("en-CA", { timeZone: lab.timezone || "Asia/Kolkata" });
  const period = statementPeriod(input.from, input.to, today);
  // An old month's balance may be paid since: it then says which day it is for, so nobody pays it twice.
  const past = input.to < today && Math.abs(balance - input.owedNow) >= 0.01;
  const late = balance > 0 && input.overdue > 0;
  const [status, tone] = balance <= 0 || input.owedNow <= 0 ? ["CLEARED", PAID] : late ? ["OVERDUE", DUE] : ["DUE", "#b45309"];
  const page = labPaper({ ...paper, title: "Statement", meta: period, to: { client: input.client, dateLabel: "Printed on", date: today, status: status!, tone: tone! } });
  const { text, M, inner } = page;

  moneyBox(page, {
    ...paper,
    words: balance > 0 ? { label: "Balance in words", text: rupeesInWords(balance) } : { label: "Thank you", text: balance < 0 ? `${rupees(-balance)} was paid over the bills.` : `Every bill up to ${formatDentalDate(input.to < today ? input.to : today)} is paid.` },
    rows: [
      { name: "Brought forward", value: rupees(input.opening) },
      { name: "Billed", value: rupees(input.invoiced) },
      { name: "Received", value: rupees(input.received), color: PAID },
    ],
    // The code asks only for what the clinic owes today.
    payable: balance > 0 && Math.abs(balance - input.owedNow) < 0.01 ? balance : 0,
    payNote: `Statement ${period}`.replace(/–/g, "-"),
    owed: { label: balance < 0 ? "Paid extra" : balance === 0 ? "All clear" : "Balance due", small: past ? `As on ${formatDentalDate(input.to)}` : balance === 0 ? "Nothing is left to pay" : late ? `${rupees(input.overdue)} is past its due date` : "", value: rupees(Math.abs(balance)) },
  }).draw();
  if (input.advance > 0) page.y += 8 + text(`Advance with the lab, not used on a bill yet: ${rupees(input.advance)}`, M, page.y - 4, { size: 9, color: MUTED, width: inner, align: "right" });

  const count = (many: number, word: string) => `${many} ${word}${many === 1 ? "" : "s"}`;

  if (work.length) {
    const units = work.reduce((sum, row) => sum + row.units, 0);
    heading(page, "Work made", `${count(work.filter((row) => !row.charge).length, "item")} · ${count(units, "unit")}`);
    page.table(
      [
        { label: "Delivered", width: 76 },
        { label: "Patient", width: 80 },
        { label: "Item", width: 0 },
        { label: "Units", width: 40, align: "right" },
        { label: "Bill", width: 84 },
        { label: "Amount", width: 74, align: "right" },
      ],
      [
        ...work.map((row) => {
          const { teeth, rest, warranty } = splitTeeth(row.details);
          return {
            cells: [
              row.delivered ? formatDentalDate(row.date) : "In work",
              row.patientRef ?? "-",
              { text: row.service, sub: [row.orderId, teethWords(teeth), rest].filter(Boolean).join(" · ") || null, note: warranty, strong: true },
              row.charge ? "" : String(row.units),
              row.invoiceNo ?? "Not billed",
              { text: row.amount === null ? "-" : row.amount ? rupees(row.amount) : "Free", strong: true },
            ],
          };
        }),
        { cells: [{ text: "Total", strong: true }, "", "", { text: String(units), strong: true }, "", { text: rupees(work.reduce((sum, row) => sum + (row.amount ?? 0), 0)), strong: true }], highlight: true },
      ],
      { dense: true },
    );
  }

  heading(page, "Bills and payments", "In order of date");
  page.table(
    [
      { label: "Date", width: 88 },
      { label: "Details", width: 0 },
      { label: "Billed", width: 84, align: "right" },
      { label: "Received", width: 84, align: "right" },
      { label: "Balance", width: 90, align: "right" },
    ],
    [
      { cells: [formatDentalDate(input.from), "Brought forward", "", "", { text: rupees(input.opening), strong: true }] },
      ...input.rows.map((row) => ({
        cells: [
          formatDentalDate(row.date),
          { text: row.particulars, sub: row.kind === "payment" ? `For ${row.invoiceNo}` : null },
          row.debit ? rupees(row.debit) : "",
          row.credit ? { text: rupees(row.credit), color: PAID } : "",
          { text: rupees(row.balance), strong: true },
        ],
      })),
    ],
    { dense: true },
  );

  labFoot(page, paper).draw();
  return page.finish();
}

export type DentalReportColumn = { label: string; width: number; align?: "left" | "right" };
export type DentalReportSection = { title: string; columns: DentalReportColumn[]; rows: string[][]; totals?: string[]; empty?: string };

/**
 * A report with the invoice's own look: its period, a row of headline figures, then tables that carry on
 * across pages with their header repeated. Used for the dues and revenue reports.
 */
export function renderDentalReportPdf(input: {
  lab: ClinicRecord;
  title: string;
  /** Under the title: the day or the months it is for. */
  period: string;
  note: string;
  summary: Array<[string, string]>;
  sections: DentalReportSection[];
  ownerEmail: string | null;
  style?: DentalInvoiceStyle;
  logo?: Buffer | null;
}): Promise<Buffer> {
  const page = labPaper({ ...input, style: input.style ?? DEFAULT_DENTAL_INVOICE_STYLE, meta: input.period });
  const { doc, text, M, inner } = page;
  page.y += text(input.note, M, page.y - 2, { size: 9.5, color: MUTED, width: inner }) + 8;

  // The headline figures; the first is the one the report is about.
  const gap = 8;
  const w = (inner - gap * (input.summary.length - 1)) / Math.max(1, input.summary.length);
  input.summary.forEach(([label, value], index) => {
    const x = M + index * (w + gap);
    const main = index === 0;
    doc.roundedRect(x, page.y, w, 48, 6).fill(main ? page.accent : page.tint);
    text(label, x + 10, page.y + 8, { size: 8, bold: true, color: main ? page.onAccent : MUTED, width: w - 20 });
    text(value, x + 10, page.y + 22, { size: value.length > 12 ? 12 : 15, bold: true, color: main ? page.onAccent : INK, width: w - 20 });
  });
  page.y += 62;

  for (const section of input.sections) {
    heading(page, section.title);
    // The first column takes what the others leave.
    const scale = inner / section.columns.reduce((sum, col) => sum + col.width, 0);
    page.table(
      section.columns.map((col, index) => ({ ...col, width: index ? col.width * scale : 0 })),
      [...section.rows.map((cells) => ({ cells })), ...(section.totals ? [{ cells: section.totals.map((value) => (value ? { text: value, strong: true } : "")), highlight: true }] : [])],
      { dense: true, empty: section.empty },
    );
    page.y += 4;
  }
  return page.finish();
}
