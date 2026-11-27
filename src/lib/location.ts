import { AppError } from "./errors.ts";
import { pincodeStateMismatch, stateForPincode } from "./pincode.ts";

/** India's 28 states and 8 union territories. The clinic app's dropdown uses the same names. */
export const INDIAN_STATES = [
  "Andaman and Nicobar Islands",
  "Andhra Pradesh",
  "Arunachal Pradesh",
  "Assam",
  "Bihar",
  "Chandigarh",
  "Chhattisgarh",
  "Dadra and Nagar Haveli and Daman and Diu",
  "Delhi",
  "Goa",
  "Gujarat",
  "Haryana",
  "Himachal Pradesh",
  "Jammu and Kashmir",
  "Jharkhand",
  "Karnataka",
  "Kerala",
  "Ladakh",
  "Lakshadweep",
  "Madhya Pradesh",
  "Maharashtra",
  "Manipur",
  "Meghalaya",
  "Mizoram",
  "Nagaland",
  "Odisha",
  "Puducherry",
  "Punjab",
  "Rajasthan",
  "Sikkim",
  "Tamil Nadu",
  "Telangana",
  "Tripura",
  "Uttar Pradesh",
  "Uttarakhand",
  "West Bengal",
] as const;

export type ClinicLocationInput = { addressLine: string; city: string; state: string; pincode: string };
export type ClinicLocation = ClinicLocationInput & { address: string };

const tidy = (text: string) => text.replace(/\s+/g, " ").trim();

/** A 6-digit Indian PIN code; the first digit is never 0. */
export const isIndianPincode = (pincode: string) => /^[1-9]\d{5}$/.test(pincode);

/**
 * Checks a clinic's location and builds the one line patients see on WhatsApp, the token slip,
 * and the prescription: "12 MG Road, Navrangpura, Ahmedabad, Gujarat 380009".
 */
export function clinicLocation(input: ClinicLocationInput): ClinicLocation {
  const addressLine = tidy(input.addressLine);
  const city = tidy(input.city);
  const pincode = input.pincode.replace(/\s/g, "");
  const state = INDIAN_STATES.find((name) => name.toLowerCase() === tidy(input.state).toLowerCase());
  if (addressLine.length < 5) throw new AppError(400, "Enter the clinic's address: building, street, and area.");
  if (city.length < 2) throw new AppError(400, "Enter the clinic's city or town.");
  if (!state) throw new AppError(400, "Choose the clinic's state from the list.");
  if (!isIndianPincode(pincode)) throw new AppError(400, "Enter the 6-digit PIN code, like 380009.");
  if (pincodeStateMismatch(pincode, state)) {
    throw new AppError(400, `PIN ${pincode} is in ${stateForPincode(pincode)}, not ${state}. Check the PIN code or the state.`);
  }
  const lower = addressLine.toLowerCase();
  // People often type the city into the street line too; do not repeat it.
  const parts = [addressLine, lower.includes(city.toLowerCase()) ? null : city, `${state} ${pincode}`].filter(Boolean);
  return { addressLine, city, state, pincode, address: parts.join(", ") };
}
