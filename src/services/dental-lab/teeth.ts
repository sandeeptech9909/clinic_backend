/**
 * Teeth are stored by their FDI numbers (11 to 48; 51 to 85 for milk teeth) and shown to people as 1 to 32:
 * 1 is the upper right wisdom tooth, on to 16 at the upper left, 17 at the lower left and 32 at the lower right.
 * Milk teeth are A to T. Written with "#", so "#11" is never read as the FDI tooth 11.
 */
export function toothNumber(fdi: number): string {
  const quadrant = Math.floor(fdi / 10);
  const tooth = fdi % 10;
  if (quadrant <= 4) return String([9 - tooth, 8 + tooth, 25 - tooth, 24 + tooth][quadrant - 1]);
  return String.fromCharCode(64 + [6 - tooth, 5 + tooth, 16 - tooth, 15 + tooth][quadrant - 5]!);
}

const order = (label: string) => Number(label) || label.charCodeAt(0);

/** "#8, #9": in the order they sit in the mouth. */
export function teethText(teeth: number[]) {
  return teeth
    .map(toothNumber)
    .sort((a, b) => order(a) - order(b))
    .map((label) => `#${label}`)
    .join(", ");
}
