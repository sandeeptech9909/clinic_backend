export function visitCaseId(sequence: number) {
  return "C-" + String(sequence).padStart(6, "0");
}

export function shortCaseLookup(query: string) {
  const match = /^c[- :]*([0-9]{1,15})$/i.exec(query.trim());
  return match ? visitCaseId(Number(match[1])) : null;
}

/** Canonical UUID or an explicitly prefixed lookup. Never interpret phone numbers as IDs. */
export function caseLookup(query: string) {
  const value = query.trim();
  const prefixed = /^case[-\s:]/i.test(value);
  const hex = value.replace(/^case[-\s:]+/i, "").replace(/[-\s]/g, "").toLowerCase();
  if (!/^[0-9a-f]{8,32}$/.test(hex) || (!prefixed && hex.length !== 32)) return null;
  const key = [hex.slice(0, 8), hex.slice(8, 12), hex.slice(12, 16), hex.slice(16, 20), hex.slice(20)].filter(Boolean).join("-");
  return hex.length === 32 ? key : { $gte: key, $lt: key + "~" };
}
