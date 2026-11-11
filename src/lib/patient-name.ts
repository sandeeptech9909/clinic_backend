/**
 * Display-safe comparable name: lowercase NFC, titles stripped, keep letters/marks/digits/spaces.
 * Combining marks (\p{M}) stay so Devanagari vowel signs are not dropped.
 */
export function normalizePatientNameKey(name: string | null | undefined): string {
  return (name ?? "")
    .normalize("NFC")
    .toLowerCase()
    .replace(/\b(?:dr|mr|mrs|ms)\b\.?/g, " ")
    .replace(/[^\p{L}\p{M}\p{N}\s]/gu, " ")
    .replace(/\s+/g, " ")
    .trim();
}

/** Compact form without spaces — equality for "Ravi Kumar" vs "ravikumar". */
export function compactPatientNameKey(name: string | null | undefined): string {
  return normalizePatientNameKey(name).replace(/\s+/g, "");
}

/** Stored Mongo nameKey: trimmed, lowercased, collapsed whitespace. */
export function patientNameKey(name: string): string {
  return name.trim().toLowerCase().replace(/\s+/g, " ");
}

/**
 * True when two names very likely describe the same person.
 * Uses whole-token matching (not substring), so "Ravi" ≠ "Ravina", "Ram" ≠ "Ramesh".
 * "Ravi" still matches "Ravi Kumar"; "Dr. Ravi" still matches "Ravi Kumar".
 */
export function namesLikelySame(a: string | null | undefined, b: string | null | undefined): boolean {
  const left = normalizePatientNameKey(a);
  const right = normalizePatientNameKey(b);
  if (!left || !right) return false;
  if (left === right || compactPatientNameKey(left) === compactPatientNameKey(right)) return true;

  const leftTokens = left.split(" ").filter((token) => token.length >= 2);
  const rightTokens = right.split(" ").filter((token) => token.length >= 2);
  if (leftTokens.length === 0 || rightTokens.length === 0) return false;

  const [shorter, longer] =
    leftTokens.length <= rightTokens.length ? [leftTokens, rightTokens] : [rightTokens, leftTokens];
  // Every token of the shorter name must appear as a whole token in the longer name.
  if (!shorter.every((token) => longer.includes(token))) return false;
  // Avoid merging two short ambiguous tokens ("Al" alone); need a solid token or 2+ tokens.
  return shorter.some((token) => token.length >= 3) || shorter.length >= 2;
}

export function isMongoDuplicateKey(err: unknown): boolean {
  return Boolean(err && typeof err === "object" && "code" in err && (err as { code: number }).code === 11000);
}
