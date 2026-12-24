/**
 * A CSV cell. A leading = + - @ is neutralised so spreadsheets never run it as a formula; a plain
 * international number ("+15551234567") is safe and stays as it is, so the file can be imported again.
 */
export function csvCell(value: unknown) {
  let text = value === null || value === undefined ? "" : String(value);
  if (/^[=+\-@\t\r]/.test(text) && !/^\+\d{7,15}$/.test(text)) text = `'${text}`;
  return /[",\n\r]/.test(text) ? `"${text.replace(/"/g, '""')}"` : text;
}

export function csvLine(values: unknown[]) {
  return `${values.map(csvCell).join(",")}\r\n`;
}

/** Tells Excel the file is UTF-8, so Hindi and Gujarati names open correctly. */
export const CSV_BOM = "\uFEFF";
