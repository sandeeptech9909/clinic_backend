import type { CellDrawing, letterheadDocument } from "../shared/letterhead-pdf.ts";
import { teethByQuarter, toothNumber } from "./teeth.ts";

type Page = ReturnType<typeof letterheadDocument>;
const SIZE = 9;
const ROW = 13;
const PAD = 4;
const INK = "#102f2b";

const halves = (teeth: number[]) => {
  const by = teethByQuarter(teeth);
  return { by, right: Math.max(by.UR.length, by.LR.length), left: Math.max(by.UL.length, by.LL.length) };
};
const stepFor = (count: number, room: number) => Math.min(9, count ? (room - 4 * PAD) / count : 9);

/** How wide a table's teeth column must be; 0 when no row has teeth. */
export function teethColumn(rows: number[][], most: number) {
  const widest = Math.max(0, ...rows.map((teeth) => (teeth.length ? (({ right, left }) => right + left)(halves(teeth)) : 0)));
  return widest ? Math.min(most, Math.max(48, widest * 9 + 4 * PAD + 12)) : 0;
}

/** Teeth on the Palmer cross in a table cell: upper over the line, lower under it, the patient's right on the left. */
export function teethDrawing(page: Page, teeth: number[]): CellDrawing {
  const { by, right, left } = halves(teeth);
  const upper = by.UR.length + by.UL.length > 0;
  const lower = by.LR.length + by.LL.length > 0;
  return {
    height: ROW * (Number(upper) + Number(lower)),
    draw: (x, y, width) => {
      const { doc, text } = page;
      const step = stepFor(right + left, width);
      const size = Math.min(SIZE, step + 1);
      const rightW = right ? right * step + 2 * PAD : 0;
      const leftW = left ? left * step + 2 * PAD : 0;
      const start = x + (width - rightW - leftW) / 2;
      const midX = start + rightW;
      const midY = upper ? y + ROW : y;
      const row = (quarter: number[], from: number, top: number) =>
        quarter.forEach((tooth, index) => text(toothNumber(tooth), from + index * step - 4, top + (ROW - size * 1.36) / 2, { size, bold: true, width: step + 8, align: "center" }));
      row(by.UR, midX - PAD - by.UR.length * step, y);
      row(by.UL, midX + PAD, y);
      row(by.LR, midX - PAD - by.LR.length * step, midY);
      row(by.LL, midX + PAD, midY);
      doc.lineWidth(0.8).strokeColor(INK);
      doc.moveTo(midX, y).lineTo(midX, y + ROW * (Number(upper) + Number(lower))).stroke();
      doc.moveTo(start, midY).lineTo(midX + leftW, midY).stroke();
    },
  };
}
