import { createRequire } from "node:module";

const require = createRequire(import.meta.url);
const fontFile = (pkg: string, file: string) => require.resolve(`@fontsource/${pkg}/files/${file}`);

/** The built-in PDF fonts only cover Latin, and patient names are often in Hindi or Gujarati. */
export const FONTS = {
  latin: fontFile("noto-sans-devanagari", "noto-sans-devanagari-latin-400-normal.woff"),
  devanagari: fontFile("noto-sans-devanagari", "noto-sans-devanagari-devanagari-400-normal.woff"),
  gujarati: fontFile("noto-sans-gujarati", "noto-sans-gujarati-gujarati-400-normal.woff"),
};
type Script = keyof typeof FONTS;

export function scriptOf(char: string): Script | null {
  if (/[\u0900-\u097F]/.test(char)) return "devanagari";
  if (/[\u0A80-\u0AFF]/.test(char)) return "gujarati";
  if (/\s/.test(char)) return null;
  // Commas and digits exist only in the Latin file, so they must not stay with Indian-script text.
  return "latin";
}

/** Splits text at script changes. Spaces stay with the text before them. */
export function scriptRuns(text: string): Array<{ script: Script; text: string }> {
  const runs: Array<{ script: Script; text: string }> = [];
  for (const char of text) {
    const script = scriptOf(char);
    const last = runs[runs.length - 1];
    if (last && (script === null || script === last.script)) last.text += char;
    else runs.push({ script: script ?? "latin", text: char });
  }
  return runs;
}

export const BOLD = {
  latin: fontFile("noto-sans-devanagari", "noto-sans-devanagari-latin-700-normal.woff"),
  devanagari: fontFile("noto-sans-devanagari", "noto-sans-devanagari-devanagari-700-normal.woff"),
  gujarati: fontFile("noto-sans-gujarati", "noto-sans-gujarati-gujarati-700-normal.woff"),
};
