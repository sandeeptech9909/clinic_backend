import { ageFromBirthDate, isValidIsoDate, kolkataToday } from "./dates.ts";
import { toE164 } from "./phone.ts";

/** One line of a clinic's old patient list, as text, before anything is checked. */
export type ImportRowInput = {
  name?: string;
  lastName?: string;
  phone?: string;
  gender?: string;
  age?: string;
  birthDate?: string;
  guardianName?: string;
  address?: string;
  bloodGroup?: string;
  allergies?: string;
  conditions?: string;
  lastVisit?: string;
  note?: string;
};

export type ImportPatient = {
  name: string;
  phone: string;
  gender: "male" | "female" | "other" | null;
  age: number | null;
  birthDate: string | null;
  guardianName: string | null;
  address: string | null;
  bloodGroup: string | null;
  allergies: string[];
  conditions: string[];
  note: string | null;
};

const BLOOD_GROUPS = ["A+", "A-", "B+", "B-", "AB+", "AB-", "O+", "O-"];
const MONTHS = ["jan", "feb", "mar", "apr", "may", "jun", "jul", "aug", "sep", "oct", "nov", "dec"];
const BLANK = /^(?:-+|n\/?a|nil|none|null|no|nka|nkda|undefined|0)$/i;

const clean = (value: string | undefined, max: number) => (value ?? "").replace(/\s+/g, " ").trim().slice(0, max);
/** Text that says something: "NA", "nil" and "-" in an old sheet mean empty. */
const filled = (value: string | undefined, max: number) => {
  const text = clean(value, max);
  return text && !BLANK.test(text) ? text : null;
};

/** The first good mobile in a cell: "98250 11122 / 079-2658", "9.825011122E9", "9825011122.0". */
export function readImportPhone(raw: string | undefined): string | null {
  let text = (raw ?? "").trim().replace(/^'/, "");
  if (/^\d(?:\.\d+)?E\+?\d+$/i.test(text)) text = String(Math.round(Number(text)));
  text = text.replace(/\.0+$/, "");
  for (const candidate of text.split(/[/,;|\n]|\bor\b/i)) {
    // "079-26581234" is a landline: it would pass as a mobile, but WhatsApp never reaches it.
    if (!candidate.trim() || /^\s*\(?0\d{2,3}\)?[-\s]+\d{6,8}\s*$/.test(candidate)) continue;
    try {
      const phone = toE164(candidate, "IN");
      // toE164 takes any length after a "+"; an Indian number must be exactly 10 digits.
      if (phone.startsWith("+91") && phone.length !== 13) continue;
      return phone;
    } catch {
      // Not a mobile: try the next part.
    }
  }
  return null;
}

/** Dates as Indian clinics write them: 05/03/1990, 5-3-90, 1990-03-05, 5 Mar 1990, or an Excel day number. */
export function readImportDate(raw: string | undefined, today = kolkataToday()): string | null {
  const text = (raw ?? "").trim();
  if (!text) return null;
  const iso = (y: number, m: number, d: number) => {
    const value = `${String(y).padStart(4, "0")}-${String(m).padStart(2, "0")}-${String(d).padStart(2, "0")}`;
    return isValidIsoDate(value) && value <= today && y >= 1900 ? value : null;
  };
  // A two-digit year is the latest one that is not in the future.
  const year = (value: string) => {
    if (value.length === 4) return Number(value);
    const now = Number(today.slice(0, 4));
    const century = Math.floor(now / 100) * 100 + Number(value);
    return century > now ? century - 100 : century;
  };
  if (/^\d{5}(?:\.\d+)?$/.test(text)) {
    // Excel counts days from 30 Dec 1899.
    const value = new Date(Date.UTC(1899, 11, 30) + Math.floor(Number(text)) * 86_400_000).toISOString().slice(0, 10);
    return value <= today ? value : null;
  }
  let match = /^(\d{4})[-/.](\d{1,2})[-/.](\d{1,2})(?:[T\s].*)?$/.exec(text);
  if (match) return iso(Number(match[1]), Number(match[2]), Number(match[3]));
  match = /^(\d{1,2})[-/.](\d{1,2})[-/.](\d{4}|\d{2})(?:\s.*)?$/.exec(text);
  if (match) return iso(year(match[3]!), Number(match[2]), Number(match[1]));
  match = /^(\d{1,2})[-\s]+([A-Za-z]{3,9})[-,\s]+(\d{4}|\d{2})$/.exec(text);
  if (match) {
    const month = MONTHS.indexOf(match[2]!.slice(0, 3).toLowerCase());
    return month >= 0 ? iso(year(match[3]!), month + 1, Number(match[1])) : null;
  }
  return null;
}

/** "45", "45 yrs", "45/M"; a baby written in months, weeks or days is 0. */
export function readImportAge(raw: string | undefined): number | null {
  const match = /^(\d{1,3})(?:\.\d+)?\s*([a-z]*)/i.exec((raw ?? "").trim());
  if (!match) return null;
  const unit = match[2]!.toLowerCase();
  const value = Number(match[1]);
  if (/^(?:mo|mth|month|w|wk|week|d|day)/.test(unit)) return /^(?:mo|mth)/.test(unit) ? Math.min(120, Math.floor(value / 12)) : 0;
  return value <= 120 ? value : null;
}

export function readImportGender(raw: string | undefined): ImportPatient["gender"] {
  const text = (raw ?? "").trim().toLowerCase().replace(/\.$/, "");
  if (["m", "male", "man", "boy", "mr", "पुरुष", "पु", "પુરુષ"].includes(text)) return "male";
  if (["f", "female", "woman", "girl", "mrs", "ms", "miss", "महिला", "स्त्री", "સ્ત્રી", "મહિલા"].includes(text)) return "female";
  if (["o", "other", "others", "transgender", "t"].includes(text)) return "other";
  return null;
}

function readBloodGroup(raw: string | undefined) {
  const text = (raw ?? "")
    .toUpperCase()
    .replace(/\s+/g, "")
    .replace(/\(?(?:POSITIVE|POS|\+VE|\+)\)?$/, "+")
    .replace(/\(?(?:NEGATIVE|NEG|-VE|-)\)?$/, "-");
  return BLOOD_GROUPS.includes(text) ? text : null;
}

function readList(raw: string | undefined) {
  const seen = new Set<string>();
  const list: string[] = [];
  for (const part of (raw ?? "").split(/[,;|\n]/)) {
    const value = filled(part, 60);
    if (!value || seen.has(value.toLowerCase())) continue;
    seen.add(value.toLowerCase());
    list.push(value.charAt(0).toUpperCase() + value.slice(1));
    if (list.length >= 20) break;
  }
  return list;
}

/** Reads one row, or says in plain words why it cannot be added. */
export function readImportRow(row: ImportRowInput, today = kolkataToday()): { patient: ImportPatient } | { problem: string } {
  const name = clean([clean(row.name, 120), clean(row.lastName, 80)].filter(Boolean).join(" "), 120);
  if (name.length < 2 || !/\p{L}/u.test(name)) return { problem: "Name missing" };
  const phone = readImportPhone(row.phone);
  if (!phone) return { problem: (row.phone ?? "").trim() ? "Mobile number looks wrong" : "No mobile number" };
  const birthDate = readImportDate(row.birthDate, today);
  const age = ageFromBirthDate(birthDate, today);
  const lastVisit = readImportDate(row.lastVisit, today);
  const oldNote = filled(row.note, 460);
  const note = [lastVisit ? `Last visit before ClinicTurn: ${lastVisit.split("-").reverse().join("/")}.` : null, oldNote].filter(Boolean).join(" ").slice(0, 500);
  return {
    patient: {
      name,
      phone,
      gender: readImportGender(row.gender),
      // A birth date outside 0-120 years is a typing slip: keep the age column instead.
      birthDate: age === null ? null : birthDate,
      age: age ?? readImportAge(row.age),
      guardianName: filled(row.guardianName, 120),
      address: filled(row.address, 240),
      bloodGroup: readBloodGroup(row.bloodGroup),
      allergies: readList(row.allergies),
      conditions: readList(row.conditions),
      note: note || null,
    },
  };
}
