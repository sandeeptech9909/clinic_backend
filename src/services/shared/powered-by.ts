const GREEN = "#0f766e";
const DARK = "#102f2b";
const SITE = "https://clinicturn.com";

/** "Powered by ClinicTurn" with its mark, one line that opens the site. Returns its width. */
export function drawPoweredBy(doc: PDFKit.PDFDocument, x: number, y: number, options: { align?: "left" | "center" | "right"; size?: number; /** The bold font as this document named it. */ font?: string } = {}) {
  const size = options.size ?? 8.5;
  const mark = size * 1.65;
  const parts = [
    { text: "Powered by ", font: "latin", color: DARK },
    { text: "ClinicTurn", font: options.font ?? "latin-bold", color: GREEN },
    { text: "   clinicturn.com", font: "latin", color: "#5b6f6a" },
  ].map((part) => ({ ...part, width: doc.font(part.font).fontSize(size).widthOfString(part.text) }));
  const width = mark + 5 + parts.reduce((sum, part) => sum + part.width, 0);
  const left = options.align === "center" ? x - width / 2 : options.align === "right" ? x - width : x;
  // The mark, from public/brand/clinicturn-mark.svg.
  doc.save().translate(left, y).scale(mark / 64);
  doc.roundedRect(0, 0, 64, 64, 18).fill(GREEN);
  doc.translate(6, 6).scale(0.8125);
  doc.path("M27 10h10v17h17v10H37v17H27V37H10V27h17V10Z").fill("#ffffff");
  doc.path("M43 10h11v11M54 10 42 22M21 54H10V43M10 54l12-12").lineWidth(4).lineCap("round").lineJoin("round").strokeColor("#9af3d4").stroke();
  doc.restore();
  let at = left + mark + 5;
  for (const part of parts) {
    doc.font(part.font).fontSize(size).fillColor(part.color).text(part.text, at, y + (mark - size * 1.36) / 2, { lineBreak: false });
    at += part.width;
  }
  doc.link(left, y, width, mark, SITE);
  return width;
}
