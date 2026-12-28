import { drawPoweredBy } from "./powered-by.ts";
import PDFDocument from "pdfkit";
import { BOLD, FONTS, scriptRuns } from "./pdf-fonts.ts";

/**
 * One house style for every document a ClinicTurn account hands out (the prescription's look):
 * a thin colour bar, the account's own letterhead (logo or monogram, name, what it is, address and
 * phone), a title band with the document's number and date, bordered detail grids, clean tables
 * that carry across pages with their header, and a footer band with page numbers on every page.
 * The colour, name and details all come from the account: a clinic, a diagnostic lab or a dental lab.
 */

export const INK = "#0f2a27";
export const MUTED = "#5b6f6a";
export const LINE = "#dbe7e3";
const DEFAULT_ACCENT = "#0f766e";

/** A lighter shade of a colour: 0 = the colour, 1 = white. */
export function shade(hex: string, amount: number) {
  const value = /^#[0-9a-f]{6}$/i.test(hex) ? hex : DEFAULT_ACCENT;
  const channel = (index: number) => {
    const c = parseInt(value.slice(1 + index * 2, 3 + index * 2), 16);
    return Math.round(c + (255 - c) * amount)
      .toString(16)
      .padStart(2, "0");
  };
  return `#${channel(0)}${channel(1)}${channel(2)}`;
}

export type Letterhead = {
  /** The account: "City Dental Lab", "Sunrise Clinic", "Pathcare Diagnostics". */
  name: string;
  /** What it is, in the accent colour: "Dental laboratory", "General Physician · Pediatrics". */
  tagline?: string | null;
  address?: string | null;
  phone?: string | null;
  email?: string | null;
  /** Extra lines under the contact, like a GSTIN or NABL number. */
  extra?: string[];
  logo?: Buffer | null;
  /** The widest a logo may print. Most logos are a wide name; without this they shrink into a square. */
  logoWidth?: number;
  /** Logo and name in the middle of the page. */
  centered?: boolean;
};

export type Cell = { label: string; value: string; share: number; strong?: boolean; tone?: string };
export type Column = { label: string; width: number; align?: "left" | "right" | "center" };
/** A cell that draws itself: it says how high it is, and gets its place and width. */
export type CellDrawing = { height: number; draw: (x: number, y: number, width: number) => void };
export type TableRow = { cells: Array<string | { text: string; sub?: string | null; /** One more line under it, in the paper's colour. */ note?: string | null; strong?: boolean; color?: string } | CellDrawing>; band?: string | null; /** At the right end of the band. */ bandRight?: string | null; highlight?: boolean };

const W = 595.28;
const H = 841.89;
const M = 40;
const FOOTER = 50;

/** How light a #rrggbb colour is: 0 is black, 1 is white. */
export function luminanceOf(hex: string) {
  const [r, g, b] = [1, 3, 5].map((index) => {
    const channel = parseInt(hex.slice(index, index + 2), 16) / 255;
    return channel <= 0.04045 ? channel / 12.92 : ((channel + 0.055) / 1.055) ** 2.4;
  });
  return r! * 0.2126 + g! * 0.7152 + b! * 0.0722;
}

/** A colour dark enough to read as words on white: a light one is mixed toward black until it is. */
function readable(hex: string) {
  let color = hex;
  for (let step = 1; step < 10 && luminanceOf(color) > 0.2; step += 1) {
    color = `#${[1, 3, 5].map((index) => Math.round(parseInt(hex.slice(index, index + 2), 16) * (1 - step / 10)).toString(16).padStart(2, "0")).join("")}`;
  }
  return color;
}

export function letterheadDocument(input: {
  title: string;
  prescription?: { date: string; number?: string };
  accent?: string | null;
  head: Letterhead;
  /** Right of the letterhead: the document's big id and lines under it (doctor, status…). */
  right?: { title: string; titleColor?: "accent" | "ink"; titleSize?: number; lines?: string[]; /** Its part of the page width; 0.36 by default. */ share?: number } | null;
  /** The band under the letterhead: "TEST ORDER" on the left, "No. … · date" on the right. */
  band: { label: string; meta?: string | null };
  /** powered: "Powered by ClinicTurn" with its mark, in place of words in the line. */
  footer: { note?: string | null; line: string; powered?: boolean };
  /** White page and thin lines; tables have a coloured head. The caller draws the top of the first page itself. */
  plain?: boolean;
}) {
  const accent = input.accent && /^#[0-9a-f]{6}$/i.test(input.accent) ? input.accent : DEFAULT_ACCENT;
  // Contrasting text for custom prescription backgrounds; leave other documents alone.
  const luminance = luminanceOf(accent);
  const onAccent = input.prescription && luminance > 0.18 ? "#000000" : input.plain && luminance > 0.4 ? INK : "#ffffff";
  const accentText = input.prescription && luminance > 0.14 ? INK : input.plain ? readable(accent) : accent;
  const tint = shade(accent, 0.93);
  const strongTint = shade(accent, 0.85);
  const doc = new PDFDocument({ size: "A4", margin: 0, bufferPages: true, info: { Title: input.title, Author: input.head.name } });
  const chunks: Buffer[] = [];
  const done = new Promise<Buffer>((resolve, reject) => {
    doc.on("data", (chunk: Buffer) => chunks.push(chunk));
    doc.on("end", () => resolve(Buffer.concat(chunks)));
    doc.on("error", reject);
  });
  for (const [name, file] of Object.entries(FONTS)) doc.registerFont(name, file);
  for (const [name, file] of Object.entries(BOLD)) doc.registerFont(`${name}-bold`, file);
  const inner = W - M * 2;

  /** Text in any script (Latin, Hindi, Gujarati) at a point; returns the height used. */
  const text = (value: string, x: number, y: number, opts: { size?: number; color?: string; bold?: boolean; width?: number; align?: "left" | "right" | "center" } = {}) => {
    // The rupee sign is only in the Devanagari file of the font.
    const runs = scriptRuns(value || " ").flatMap((run) =>
      run.script !== "latin" ? [run] : run.text.split(/(₹)/).filter(Boolean).map((part) => ({ script: part === "₹" ? ("devanagari" as const) : run.script, text: part })),
    );
    doc.fontSize(opts.size ?? 10).fillColor(opts.color ?? INK);
    // Mixed fonts on one aligned line: PDFKit cannot align continued runs, so place each by its width.
    if (runs.length > 1 && opts.width && opts.align && opts.align !== "left") {
      const font = (script: string) => (opts.bold ? `${script}-bold` : script);
      const widths = runs.map((run) => doc.font(font(run.script)).widthOfString(run.text));
      const total = widths.reduce((sum, w) => sum + w, 0);
      if (total <= opts.width) {
        let cx = opts.align === "right" ? x + opts.width - total : x + (opts.width - total) / 2;
        runs.forEach((run, index) => {
          doc.font(font(run.script)).text(run.text, cx, y, { lineBreak: false });
          cx += widths[index]!;
        });
        doc.y = y + doc.currentLineHeight(true);
        return doc.y - y;
      }
    }
    runs.forEach((run, index) => {
      doc.font(opts.bold ? `${run.script}-bold` : run.script);
      if (index === 0) doc.text(run.text, x, y, { width: opts.width, align: opts.align, continued: index < runs.length - 1, lineGap: 1.5 });
      else doc.text(run.text, { continued: index < runs.length - 1 });
    });
    return doc.y - y;
  };
  const heightOf = (value: string, size: number, width: number, bold = false) => {
    doc.font(bold ? "latin-bold" : "latin").fontSize(size);
    return doc.heightOfString(value || " ", { width, lineGap: 1.5 });
  };
  const label = (value: string, x: number, y: number, width?: number, color = MUTED) => text(value.toUpperCase(), x, y, { size: input.prescription ? 9 : 7.5, color, bold: true, width });

  // ——— Letterhead ———
  const plain = Boolean(input.plain);
  doc.rect(0, 0, W, 6).fill(accent);
  let y = plain ? 32 : 28;
  let textX = M;
  const logoSize = 56;
  const centered = Boolean(input.head.centered) && !input.prescription;
  let drewLogo = false;
  let logoW = logoSize;
  if (input.head.logo) {
    try {
      const image = (doc as unknown as { openImage(src: Buffer): { width: number; height: number } }).openImage(input.head.logo);
      if (input.head.logoWidth) logoW = Math.max(28, Math.min(input.head.logoWidth, (logoSize * image.width) / image.height));
      doc.image(input.head.logo, centered ? (W - logoW) / 2 : M, y, { fit: [logoW, logoSize], valign: "center" });
      drewLogo = true;
    } catch {
      drewLogo = false;
      logoW = logoSize;
    }
  }
  if (!drewLogo) {
    // No logo: a monogram in the account's colour, so the page never looks bare.
    const initials =
      input.head.name
        .split(/\s+/)
        .filter((word) => /^[A-Za-z0-9]/.test(word))
        .slice(0, 2)
        .map((word) => word[0]!.toUpperCase())
        .join("") || "+";
    const markX = centered ? (W - logoSize) / 2 : M;
    doc.roundedRect(markX, y, logoSize, logoSize, 12).fill(accent);
    text(initials, markX, y + 17, { size: 18, bold: true, color: onAccent, width: logoSize, align: "center" });
  }
  textX = M + logoW + 14;
  if (plain) {
    // Only the mark: the document writes its own top around it.
    y += logoSize;
  } else if (input.prescription) {
    const metaWidth = 134;
    const metaX = W - M - metaWidth;
    const contentWidth = metaX - textX - 12;
    const top = y;
    text("PRESCRIPTION", metaX, top, { size: 10, bold: true, color: accentText, width: metaWidth, align: "right" });
    text(input.prescription.date, metaX, top + 17, { size: 12, bold: true, width: metaWidth, align: "right" });
    if (input.prescription.number) text(input.prescription.number, metaX, top + 36, { size: 10, color: MUTED, width: metaWidth, align: "right" });
    text(input.right?.title || input.head.name, textX, top - 2, { size: 20, bold: true, width: contentWidth });
    text(input.head.name, textX, doc.y + 3, { size: 12, bold: true, color: accentText, width: contentWidth });
    const credentials = input.right?.lines?.join("  ·  ");
    if (credentials) text(credentials, textX, doc.y + 2, { size: 10, color: MUTED, width: contentWidth });
    y = Math.max(doc.y, top + logoSize);
    const contact = [input.head.address, input.head.phone].filter(Boolean).join("  ·  ");
    if (contact) y += 8 + text(contact, M, y + 8, { size: 10.5, color: MUTED, width: inner });
    y += 14;
  } else {
    if (centered) {
      let cy = y + logoSize + 8;
      const line = (value: string, size: number, color: string, bold = false) => {
        text(value, M, cy, { size, color, bold, width: inner, align: "center" });
        cy += heightOf(value, size, inner, bold) + 1;
      };
      line(input.head.name, 18, INK, true);
      if (input.head.tagline) line(input.head.tagline, 9, accent);
      if (input.head.address) line(input.head.address, 8.5, MUTED);
      const reach = [input.head.phone ? `Phone ${input.head.phone}` : null, input.head.email, ...(input.head.extra ?? [])].filter(Boolean).join("  ·  ");
      if (reach) line(reach, 8.5, MUTED);
      y = cy + 10;
    } else {
    const rightW = input.right ? inner * (input.right.share ?? 0.36) : 0;
    const leftW = inner - (textX - M) - rightW - 10;
    text(input.head.name, textX, y - 2, { size: 17, bold: true, width: leftW });
    let ly = doc.y + 1;
    if (input.head.tagline) {
      text(input.head.tagline, textX, ly, { size: 9, color: accent, width: leftW });
      ly = doc.y + 1;
    }
    const contact = [input.head.address, [input.head.phone ? `Phone ${input.head.phone}` : null, input.head.email].filter(Boolean).join(" · "), ...(input.head.extra ?? [])].filter(Boolean).join("\n");
    if (contact) {
      text(contact, textX, ly, { size: 8.5, color: MUTED, width: leftW });
      ly = doc.y;
    }
    let ry = y;
    if (input.right) {
      const rx = W - M - rightW;
      text(input.right.title, rx, y - 2, { size: input.right.titleSize ?? (input.right.title.length > 14 ? 15 : 18), bold: true, color: input.right.titleColor === "ink" ? INK : accent, width: rightW, align: "right" });
      ry = doc.y + 1;
      for (const line of input.right.lines ?? []) {
        text(line, rx, ry, { size: 8.5, color: MUTED, width: rightW, align: "right" });
        ry = doc.y;
      }
    }
    y = Math.max(ly, ry, 28 + logoSize) + 12;
    }
    doc.moveTo(M, y).lineTo(W - M, y).lineWidth(1).strokeColor(LINE).stroke();
    y += 12;

    // ——— Title band ———
    doc.rect(M, y, inner, 26).fill(accent);
    text(input.band.label.toUpperCase(), M + 12, y + 8, { size: 10, bold: true, color: "#ffffff", width: inner / 2 });
    if (input.band.meta) text(input.band.meta, M + inner / 3, y + 8.5, { size: 9, color: shade(accent, 0.85), width: (inner * 2) / 3 - 12, align: "right" });
    y += 36;

  }

  const bottom = H - FOOTER - (plain ? 2 : 14);
  const state = { y };
  /** Room for `height` more on this page, or a new page. Returns true when a page was added. */
  const ensure = (height: number) => {
    if (state.y + height <= bottom) return false;
    doc.addPage();
    doc.rect(0, 0, W, 6).fill(accent);
    text(`${input.head.name} · ${input.band.label}${input.band.meta ? ` · ${input.band.meta}` : ""} (continued)`, M, 18, { size: 8, color: MUTED, width: inner });
    state.y = 40;
    return true;
  };

  /** Rows of bordered label/value cells; each row's shares add up to 1. */
  const grid = (rows: Cell[][]) => {
    const valueSize = input.prescription ? 11.5 : 10;
    for (const row of rows) {
      const patientRow = input.prescription && row[0]?.label === "Patient name";
      const size = patientRow ? 14 : valueSize;
      const heights = row.map((cell) => heightOf(cell.value, size, inner * cell.share - 16, cell.strong));
      const rowH = Math.max(32, 18 + Math.max(...heights) + (input.prescription ? 14 : 6));
      ensure(rowH);
      if (input.prescription) doc.rect(M, state.y, inner, rowH).fill(tint);
      let x = M;
      for (const cell of row) {
        const w = inner * cell.share;
        if (!input.prescription) doc.rect(x, state.y, w, rowH).lineWidth(0.7).strokeColor(LINE).stroke();
        label(cell.label, x + (input.prescription ? 12 : 8), state.y + (input.prescription ? 8 : 6), w - 16);
        text(cell.value || "—", x + (input.prescription ? 12 : 8), state.y + (input.prescription ? 21 : 16), { size, bold: cell.strong, color: cell.tone ?? INK, width: w - 16 });
        x += w;
      }
      state.y += rowH;
      if (patientRow) doc.moveTo(M + 10, state.y).lineTo(W - M - 10, state.y).lineWidth(0.7).strokeColor(LINE).stroke();
    }
    state.y += 10;
  };

  /** A small heading for the next block. */
  const section = (title: string, right?: string | null) => {
    if (input.prescription) {
      ensure(95);
      const treatment = title === "Treatment plan";
      if (treatment) {
        doc.font("Times-BoldItalic").fontSize(25).fillColor(accentText).text("R", M, state.y - 2, { lineBreak: false });
        doc.font("Times-BoldItalic").fontSize(16).text("x", M + 16, state.y + 10, { lineBreak: false });
      }
      text(title, M + (treatment ? 34 : 0), state.y, { size: 16, bold: true });
      if (right) text(right, W - M - 100, state.y + 4, { size: 10, color: MUTED, width: 100, align: "right" });
      state.y += 33;
      return;
    }
    ensure(40);
    label(title, M, state.y, inner / 2);
    if (right) text(right, M + inner / 2, state.y - 1, { size: 8, color: MUTED, width: inner / 2, align: "right" });
    state.y += 13;
  };

  /** A labelled paragraph. */
  const block = (title: string, body: string) => {
    const size = input.prescription ? 12 : 10.5;
    ensure(38 + heightOf(body, size, inner));
    label(title, M, state.y);
    const offset = input.prescription ? 16 : 11;
    state.y += offset + text(body, M, state.y + offset, { size, width: inner }) + (input.prescription ? 17 : 9);
  };

  /** A tinted box for instructions the reader must not miss. */
  const note = (title: string, body: string, strong = false) => {
    const h = heightOf(body, 10, inner - 24) + 30;
    ensure(h + 8);
    doc.roundedRect(M, state.y, inner, h, 5).fill(strong ? strongTint : tint);
    label(title, M + 12, state.y + 9, inner - 24, accent);
    text(body, M + 12, state.y + 21, { size: 10, width: inner - 24 });
    state.y += h + 10;
  };

  /** A bordered table; its header repeats on a new page. A row's `band` starts a group (an order). */
  const table = (columns: Column[], rows: TableRow[], options: { empty?: string; dense?: boolean; /** On a plain page: a line under the head, not a filled one. */ quiet?: boolean } = {}) => {
    const cellSize = input.prescription ? 11.5 : 9.5;
    const strongSize = input.prescription ? 12 : 10;
    const pad = input.prescription ? 10 : options.dense ? 4 : 7;
    const headerHeight = input.prescription ? 32 : 22;
    // A plain table has no box: its outer text keeps a little more off the page's edges.
    const gutter = (index: number) => (plain && index === 0 ? 10 : 6);
    const cellW = (index: number) => widths[index]! - gutter(index) - (plain && index === columns.length - 1 ? 10 : 6);
    const filled = plain && !options.quiet;
    const headText = filled || input.prescription ? onAccent : MUTED;
    const widths = columns.map((column) => column.width);
    const flex = widths.findIndex((width) => width === 0);
    if (flex >= 0) widths[flex] = inner - widths.reduce((sum, width) => sum + width, 0);
    const head = () => {
      if (filled) doc.roundedRect(M, state.y, inner, headerHeight, 5).fill(accent);
      else if (plain) doc.moveTo(M, state.y + headerHeight).lineTo(W - M, state.y + headerHeight).lineWidth(1).strokeColor(INK).stroke();
      else {
        doc.rect(M, state.y, inner, headerHeight).fill(input.prescription ? accent : tint);
        doc.rect(M, state.y, inner, headerHeight).lineWidth(0.7).strokeColor(LINE).stroke();
      }
      let x = M;
      columns.forEach((column, index) => {
        text(column.label, x + gutter(index), state.y + (input.prescription ? 10 : 7), { size: input.prescription ? 10 : 8, bold: true, color: headText, width: cellW(index), align: column.align });
        x += widths[index]!;
      });
      state.y += headerHeight;
    };
    ensure(60);
    head();
    if (!rows.length) {
      doc.rect(M, state.y, inner, 28).lineWidth(0.7).strokeColor(LINE).stroke();
      text(options.empty ?? "Nothing here", M + 8, state.y + 9, { size: 10, color: MUTED });
      state.y += 28;
    }
    let rowIndex = 0;
    for (const row of rows) {
      const cellHeights = row.cells.map((cell, index) => {
        const width = cellW(index);
        if (typeof cell === "string") return heightOf(cell, cellSize, width);
        if ("draw" in cell) return cell.height;
        return heightOf(cell.text, strongSize, width, cell.strong) + (cell.sub ? heightOf(cell.sub, 8, width) + 1 : 0) + (cell.note ? heightOf(cell.note, 8, width, true) + 1 : 0);
      });
      const rowH = Math.max(...cellHeights) + pad * 2;
      // Long names in a band wrap; the band grows with them.
      const rightW = row.bandRight ? inner * 0.5 : 0;
      const bandText = row.band ? Math.max(heightOf(row.band, 8.5, inner - 20 - rightW, true), row.bandRight ? heightOf(row.bandRight, 8, rightW - 10) : 0) : 0;
      const bandH = row.band ? (bandText > 18 ? bandText + 8 : 20) : 0;
      if (ensure(rowH + bandH)) head();
      if (row.band) {
        if (!plain) {
          doc.rect(M, state.y, inner, bandH).fill(shade(accent, 0.96));
          doc.rect(M, state.y, inner, bandH).lineWidth(0.7).strokeColor(LINE).stroke();
        }
        else doc.rect(M, state.y, inner, bandH).fill(tint);
        text(row.band, M + (plain ? 10 : 8), state.y + (plain ? 4 : 6), { size: 8.5, bold: true, color: plain ? accentText : accent, width: inner - 20 - rightW });
        if (row.bandRight) text(row.bandRight, M + inner - rightW, state.y + (plain ? 4.5 : 6.5), { size: 8, color: MUTED, width: rightW - 10, align: "right" });
        state.y += bandH;
      }
      if (input.prescription && rowIndex++ % 2) doc.rect(M, state.y, inner, rowH).fill("#f7f9fb");
      if (row.highlight) doc.rect(M, state.y, inner, rowH).fill(tint);
      let x = M;
      row.cells.forEach((cell, index) => {
        const width = cellW(index);
        const left = x + gutter(index);
        const align = columns[index]!.align;
        if (typeof cell === "string") text(cell, left, state.y + pad, { size: cellSize, width, align });
        // In the middle of the row, whatever the other cells hold.
        else if ("draw" in cell) cell.draw(left, state.y + (rowH - cell.height) / 2, width);
        else {
          text(cell.text, left, state.y + pad, { size: strongSize, bold: cell.strong, color: cell.color ?? INK, width, align });
          if (cell.sub) text(cell.sub, left, doc.y + 1, { size: 8, color: MUTED, width, align });
          if (cell.note) text(cell.note, left, doc.y + 1, { size: 8, bold: true, color: plain ? accentText : accent, width, align });
        }
        x += widths[index]!;

      });
      if (input.prescription || plain) doc.moveTo(M, state.y + rowH).lineTo(W - M, state.y + rowH).lineWidth(0.6).strokeColor(LINE).stroke();
      else doc.rect(M, state.y, inner, rowH).lineWidth(0.7).strokeColor(LINE).stroke();
      state.y += rowH;
    }
    state.y += 12;
  };

  /** Coloured pills in a row, like URGENT or ITEM 1 OF 2. */
  const pills = (items: Array<{ text: string; color?: string }>, x = M, at?: number) => {
    let px = x;
    const py = at ?? state.y;
    for (const item of items) {
      doc.font("latin-bold").fontSize(8);
      const w = doc.widthOfString(item.text) + 16;
      doc.roundedRect(px, py, w, 18, 9).fill(item.color ?? accent);
      text(item.text, px + 8, py + 4.5, { size: 8, bold: true, color: "#ffffff" });
      px += w + 6;
    }
    if (at === undefined && items.length) state.y += 26;
  };

  /** Lines to sign, side by side, above the footer. */
  const signatures = (labels: Array<{ label: string; name?: string | null }>) => {
    ensure(70);
    state.y = Math.max(state.y + 24, Math.min(bottom - 40, state.y + 40));
    const w = (inner - (labels.length - 1) * 40) / labels.length;
    labels.forEach((sign, index) => {
      const x = M + index * (w + 40);
      doc.moveTo(x, state.y).lineTo(x + w, state.y).lineWidth(0.8).strokeColor(INK).stroke();
      if (sign.name) text(sign.name, x, state.y + 5, { size: 10, bold: true, width: w, align: "center" });
      text(sign.label, x, sign.name ? doc.y : state.y + 6, { size: 8, color: MUTED, width: w, align: "center" });
    });
    state.y += 40;
  };

  /** The footer band and "Page n of N" on every page; then the PDF. */
  const finish = () => {
    const range = doc.bufferedPageRange();
    for (let index = range.start; index < range.start + range.count; index += 1) {
      doc.switchToPage(index);
      if (plain) doc.moveTo(M, H - FOOTER + 6).lineTo(W - M, H - FOOTER + 6).lineWidth(0.7).strokeColor(LINE).stroke();
      else doc.rect(0, H - FOOTER, W, FOOTER).fill(tint);
      let fy = H - FOOTER + 9;
      if (input.footer.note) {
        // One line of note at most: a long note is cut, so it never runs into the line under it.
        doc.font("latin").fontSize(7.5).fillColor(MUTED).text(input.footer.note, M, fy, { width: inner - (input.footer.powered ? 190 : 80), height: 11, ellipsis: true, lineBreak: false });
        fy += 15;
      } else fy += 8;
      text(input.footer.line, M, fy, { size: 7.5, color: MUTED, width: inner - 80 });
      // In the middle of a plain page; over the page number where the foot has lines of its own.
      if (input.footer.powered) drawPoweredBy(doc, plain ? W / 2 : W - M, H - FOOTER + (plain ? 15 : 8), { align: plain ? "center" : "right" });
      text(`Page ${index - range.start + 1} of ${range.count}`, W - M - 70, H - FOOTER + (input.footer.powered && !plain ? 28 : 18), { size: 7.5, color: MUTED, width: 70, align: "right" });
    }
    doc.end();
    return done;
  };

  return {
    doc,
    text,
    heightOf,
    label,
    grid,
    section,
    block,
    note,
    table,
    pills,
    signatures,
    ensure,
    finish,
    accent,
    accentText,
    onAccent,
    /** Room left on this page. */
    get room() {
      return bottom - state.y;
    },
    tint,
    strongTint,
    M,
    W,
    H,
    /** The logo's box at the top left, or in the middle when centred. */
    mark: { width: logoW, height: logoSize, top: plain ? 32 : 28 },
    inner,
    get y() {
      return state.y;
    },
    set y(value: number) {
      state.y = value;
    },
  };
}
