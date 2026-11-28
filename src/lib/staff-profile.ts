import { addDays, isValidIsoDate } from "./dates.ts";
import { AppError } from "./errors.ts";
import { clinicLocation, type ClinicLocation } from "./location.ts";

/**
 * Everything the clinic keeps about a reception login besides its email and password: how to
 * reach them, who to call in an emergency, their address and ID, when they joined, their shift and
 * pay. Only the owner reads or changes it.
 */
export const ID_PROOF_TYPES = ["aadhaar", "pan", "voter", "driving"] as const;
export type IdProofType = (typeof ID_PROOF_TYPES)[number];
export const GENDERS = ["female", "male", "other"] as const;

export type StaffProfile = {
  mobile: string;
  altContactName: string | null;
  altContactPhone: string | null;
  dob: string | null;
  gender: (typeof GENDERS)[number] | null;
  location: ClinicLocation | null;
  joinedOn: string;
  idProofType: IdProofType | null;
  /** Aadhaar is never kept whole: only "XXXX XXXX 1234". Other IDs are kept as typed (owner only). */
  idProofNumber: string | null;
  shift: string | null;
  /** Shift times "HH:MM" and the weekdays (0 = Sunday) they work; attendance checks late and early against these. */
  shiftStart?: string | null;
  shiftEnd?: string | null;
  workDays?: number[] | null;
  salary: number | null;
  photoUrl: string | null;
};

export type StaffProfileInput = {
  mobile: string;
  altContactName?: string | null;
  altContactPhone?: string | null;
  dob?: string | null;
  gender?: StaffProfile["gender"];
  location?: { addressLine: string; city: string; state: string; pincode: string } | null;
  joinedOn: string;
  idProofType?: IdProofType | null;
  idProofNumber?: string | null;
  shift?: string | null;
  shiftStart?: string | null;
  shiftEnd?: string | null;
  workDays?: number[] | null;
  salary?: number | null;
};

const tidy = (value: string | null | undefined) => (value ?? "").replace(/\s+/g, " ").trim();

/** "+91 98765 43210", "098765-43210" → "+919876543210"; null when it is not an Indian mobile. */
export function indianMobile(value: string | null | undefined): string | null {
  let digits = (value ?? "").replace(/\D/g, "");
  if (digits.length === 12 && digits.startsWith("91")) digits = digits.slice(2);
  if (digits.length === 11 && digits.startsWith("0")) digits = digits.slice(1);
  return /^[6-9]\d{9}$/.test(digits) ? `+91${digits}` : null;
}

function idNumber(type: IdProofType, raw: string) {
  const value = raw.replace(/[\s-]/g, "").toUpperCase();
  if (type === "aadhaar") {
    if (!/^[2-9]\d{11}$/.test(value)) throw new AppError(400, "Enter the 12-digit Aadhaar number.");
    // Only the last four are kept, like on a masked Aadhaar.
    return `XXXX XXXX ${value.slice(-4)}`;
  }
  if (type === "pan") {
    if (!/^[A-Z]{5}\d{4}[A-Z]$/.test(value)) throw new AppError(400, "Enter the PAN like ABCDE1234F.");
    return value;
  }
  if (type === "voter") {
    if (!/^[A-Z]{3}\d{7}$/.test(value)) throw new AppError(400, "Enter the Voter ID like ABC1234567.");
    return value;
  }
  if (!/^[A-Z]{2}\d{2}[A-Z0-9]{9,13}$/.test(value)) throw new AppError(400, "Enter the driving licence number like GJ0120190012345.");
  return value;
}

/**
 * Checks and tidies the details. `keepIdNumber` is the stored masked number, so saving the form
 * again (which shows the mask) does not ask for the full Aadhaar every time.
 */
export function cleanStaffProfile(input: StaffProfileInput, today: string, keep?: { idProofType: IdProofType | null; idProofNumber: string | null }): Omit<StaffProfile, "photoUrl"> {
  const mobile = indianMobile(input.mobile);
  if (!mobile) throw new AppError(400, "Enter their 10-digit mobile number, starting with 6, 7, 8 or 9.");

  const altContactName = tidy(input.altContactName).slice(0, 80) || null;
  const altRaw = tidy(input.altContactPhone);
  const altContactPhone = altRaw ? indianMobile(altRaw) : null;
  if (altRaw && !altContactPhone) throw new AppError(400, "Enter the emergency contact's 10-digit mobile number.");
  if (altContactPhone && altContactPhone === mobile) throw new AppError(400, "The emergency contact needs a different number from theirs.");
  if (altContactPhone && !altContactName) throw new AppError(400, "Add the emergency contact's name.");

  const dob = input.dob ? input.dob : null;
  if (dob && (!isValidIsoDate(dob) || dob > addDays(today, -16 * 365) || dob < addDays(today, -90 * 365))) {
    throw new AppError(400, "Enter a date of birth for someone between 16 and 90 years old.");
  }

  if (!input.joinedOn || !isValidIsoDate(input.joinedOn)) throw new AppError(400, "Enter the date they joined.");
  if (input.joinedOn > addDays(today, 60)) throw new AppError(400, "The joining date can be at most two months ahead.");
  if (input.joinedOn < "1980-01-01") throw new AppError(400, "Check the joining date.");

  let location: ClinicLocation | null = null;
  const loc = input.location;
  if (loc && (tidy(loc.addressLine) || tidy(loc.city) || tidy(loc.pincode))) {
    try {
      location = clinicLocation(loc);
    } catch (error) {
      // The shared check speaks of the clinic; this is a person's home.
      if (error instanceof AppError) throw new AppError(400, error.message.replace(/the clinic's /gi, "their "));
      throw error;
    }
  }

  const idProofType = input.idProofType ?? null;
  let idProofNumber: string | null = null;
  const rawId = tidy(input.idProofNumber);
  if (idProofType) {
    if (!rawId) throw new AppError(400, "Enter the ID proof number, or choose no ID proof.");
    // The form shows the stored mask back; saving it unchanged keeps the stored value.
    idProofNumber = keep && keep.idProofType === idProofType && keep.idProofNumber === rawId ? keep.idProofNumber : idNumber(idProofType, rawId);
  }

  const clock = (value: string | null | undefined) => (value && /^([01]\d|2[0-3]):[0-5]\d$/.test(value) ? value : null);
  const shiftStart = clock(input.shiftStart);
  const shiftEnd = clock(input.shiftEnd);
  if ((input.shiftStart && !shiftStart) || (input.shiftEnd && !shiftEnd)) throw new AppError(400, "Enter shift times like 09:00.");
  if ((shiftStart && !shiftEnd) || (!shiftStart && shiftEnd)) throw new AppError(400, "Enter both the shift start and end.");
  if (shiftStart && shiftEnd && shiftEnd <= shiftStart) throw new AppError(400, "The shift must end after it starts.");
  const workDays = Array.isArray(input.workDays) ? [...new Set(input.workDays.filter((day) => Number.isInteger(day) && day >= 0 && day <= 6))].sort() : null;
  if (workDays && workDays.length === 0) throw new AppError(400, "Choose at least one working day.");

  const salary = input.salary == null ? null : Math.round(input.salary);
  if (salary !== null && (salary < 0 || salary > 10_000_000)) throw new AppError(400, "Check the monthly salary.");

  return {
    mobile,
    altContactName,
    altContactPhone,
    dob,
    gender: input.gender ?? null,
    location,
    joinedOn: input.joinedOn,
    idProofType,
    idProofNumber,
    shift: tidy(input.shift).slice(0, 120) || null,
    shiftStart,
    shiftEnd,
    workDays,
    salary,
  };
}
