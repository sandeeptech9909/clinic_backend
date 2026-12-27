/**
 * Teeth are stored by their FDI numbers (11 to 48; 51 to 85 for milk teeth) and shown the Palmer way:
 * 1 to 8 (A to E for milk teeth) counted from the middle of the mouth, in one of four quarters.
 * On a page the quarters are drawn as a cross. In a line of text each tooth carries its quarter:
 * UR1 is the first tooth of the patient's upper right, LL6 the sixth of the lower left.
 * The desk has the same (features/dental-lab/teeth.ts).
 */
const QUARTERS = ["UR", "UL", "LL", "LR"] as const;
export type Quarter = (typeof QUARTERS)[number];
const quarterOf = (fdi: number): Quarter => QUARTERS[(Math.floor(fdi / 10) - 1) % 4]!;

/** The tooth without its quarter: "1" to "8", or "A" to "E" for a milk tooth. */
export function toothNumber(fdi: number): string {
  return fdi > 50 ? String.fromCharCode(64 + (fdi % 10)) : String(fdi % 10);
}

/** The teeth of each quarter in the order they sit on the cross, the patient's right on the left. */
export function teethByQuarter(teeth: number[]): Record<Quarter, number[]> {
  const pick = (quarter: Quarter) => {
    const out = teeth.filter((tooth) => quarterOf(tooth) === quarter).sort((a, b) => (a % 10) - (b % 10) || a - b);
    return quarter.endsWith("R") ? out.reverse() : out;
  };
  return { UR: pick("UR"), UL: pick("UL"), LR: pick("LR"), LL: pick("LL") };
}

/** "UR1, UL1": in the order they sit in the mouth, upper jaw first. */
export function teethText(teeth: number[]) {
  const by = teethByQuarter(teeth);
  return (["UR", "UL", "LR", "LL"] as const).flatMap((quarter) => by[quarter].map((tooth) => `${quarter}${toothNumber(tooth)}`)).join(", ");
}

const SIDES = { UR: "Upper right", UL: "Upper left", LR: "Lower right", LL: "Lower left" } as const;

/** In words, for whoever reads the bill: "Upper right 2, 1 · Upper left 1". A whole jaw is said once. */
export function teethWords(teeth: number[]) {
  const by = teethByQuarter(teeth);
  const say = (jaw: string, right: "UR" | "LR", left: "UL" | "LL") => {
    const both = [...by[right], ...by[left]];
    if (both.length === 16 && both.every((tooth) => tooth < 50)) return [`All ${jaw} teeth`];
    if (both.length === 10 && both.every((tooth) => tooth > 50)) return [`All ${jaw} milk teeth`];
    return [right, left].filter((quarter) => by[quarter].length).map((quarter) => `${SIDES[quarter]} ${by[quarter].map(toothNumber).join(", ")}`);
  };
  return [...say("upper", "UR", "UL"), ...say("lower", "LR", "LL")].join(" · ");
}

/** The FDI number of a tooth as a saved bill has it: "UR1" now, "#8" or "#A" (1 to 32, A to T) or a plain FDI "11" on older ones. */
function readTooth(word: string): number | undefined {
  const palmer = /^(UR|UL|LL|LR)([1-8A-E])$/.exec(word);
  if (palmer) {
    const quadrant = QUARTERS.indexOf(palmer[1] as Quarter) + 1;
    return /\d/.test(palmer[2]!) ? quadrant * 10 + Number(palmer[2]) : (quadrant + 4) * 10 + palmer[2]!.charCodeAt(0) - 64;
  }
  const milk = /^#([A-T])$/.exec(word);
  if (milk) {
    const at = milk[1]!.charCodeAt(0) - 64;
    return at <= 5 ? 56 - at : at <= 10 ? 55 + at : at <= 15 ? 86 - at : 65 + at;
  }
  const universal = Number(/^#(\d{1,2})$/.exec(word)?.[1] ?? 0);
  if (universal >= 1 && universal <= 32) return universal <= 8 ? 19 - universal : universal <= 16 ? 12 + universal : universal <= 24 ? 55 - universal : 16 + universal;
  return /^([1-4][1-8]|[5-8][1-5])$/.test(word) ? Number(word) : undefined;
}

/** A bill line's details with its teeth taken out, to draw them. A part that cannot be read stays as it is written. */
export function splitTeeth(details: string | null | undefined): { teeth: number[]; rest: string; warranty: string | null } {
  const teeth: number[] = [];
  let warranty: string | null = null;
  const rest = (details ?? "").split(" · ").filter((part) => {
    // "Warranty 1 year, till 5 Dec 2027" is told apart; "Warranty replacement of ..." is not one.
    if (/^Warranty (?:\d|till )/.test(part)) {
      warranty = part;
      return false;
    }
    const words = /^(?:Teeth|Tooth) (.+)$/.exec(part)?.[1]?.split(", ").map(readTooth);
    if (!words?.length || words.includes(undefined)) return Boolean(part);
    teeth.push(...(words as number[]));
    return false;
  });
  return { teeth, rest: rest.join(" · "), warranty };
}
