import { INDIAN_STATES } from "./location.ts";

type State = (typeof INDIAN_STATES)[number];

/**
 * India Post PIN codes start with the postal region: the first three digits fix the state (with a
 * few small territories inside a bigger circle). Used to fill the state from the PIN and to catch a
 * PIN typed for the wrong state.
 */
const BY_THREE: Record<string, State> = {
  "160": "Chandigarh",
  "194": "Ladakh",
  "403": "Goa",
  "396": "Dadra and Nagar Haveli and Daman and Diu",
  "605": "Puducherry",
  "533": "Andhra Pradesh",
  "609": "Tamil Nadu",
  "682": "Kerala",
  "737": "Sikkim",
  "744": "Andaman and Nicobar Islands",
  "790": "Arunachal Pradesh",
  "791": "Arunachal Pradesh",
  "792": "Arunachal Pradesh",
  "793": "Meghalaya",
  "794": "Meghalaya",
  "795": "Manipur",
  "796": "Mizoram",
  "797": "Nagaland",
  "798": "Nagaland",
  "799": "Tripura",
  // Uttarakhand sits inside the Uttar Pradesh range.
  "244": "Uttarakhand",
  "246": "Uttarakhand",
  "247": "Uttarakhand",
  "248": "Uttarakhand",
  "249": "Uttarakhand",
  "262": "Uttarakhand",
  "263": "Uttarakhand",
  // Jharkhand sits inside the Bihar range.
  "813": "Jharkhand",
  "814": "Jharkhand",
  "815": "Jharkhand",
  "816": "Jharkhand",
  "822": "Jharkhand",
  "825": "Jharkhand",
  "826": "Jharkhand",
  "827": "Jharkhand",
  "828": "Jharkhand",
  "829": "Jharkhand",
  "831": "Jharkhand",
  "832": "Jharkhand",
  "833": "Jharkhand",
  "834": "Jharkhand",
  "835": "Jharkhand",
  // Telangana: 500–509.
  "500": "Telangana",
  "501": "Telangana",
  "502": "Telangana",
  "503": "Telangana",
  "504": "Telangana",
  "505": "Telangana",
  "506": "Telangana",
  "507": "Telangana",
  "508": "Telangana",
  "509": "Telangana",
};

const BY_TWO: Record<string, State> = {
  "11": "Delhi",
  "12": "Haryana",
  "13": "Haryana",
  "14": "Punjab",
  "15": "Punjab",
  "16": "Punjab",
  "17": "Himachal Pradesh",
  "18": "Jammu and Kashmir",
  "19": "Jammu and Kashmir",
  "20": "Uttar Pradesh",
  "21": "Uttar Pradesh",
  "22": "Uttar Pradesh",
  "23": "Uttar Pradesh",
  "24": "Uttar Pradesh",
  "25": "Uttar Pradesh",
  "26": "Uttar Pradesh",
  "27": "Uttar Pradesh",
  "28": "Uttar Pradesh",
  "30": "Rajasthan",
  "31": "Rajasthan",
  "32": "Rajasthan",
  "33": "Rajasthan",
  "34": "Rajasthan",
  "36": "Gujarat",
  "37": "Gujarat",
  "38": "Gujarat",
  "39": "Gujarat",
  "40": "Maharashtra",
  "41": "Maharashtra",
  "42": "Maharashtra",
  "43": "Maharashtra",
  "44": "Maharashtra",
  "45": "Madhya Pradesh",
  "46": "Madhya Pradesh",
  "47": "Madhya Pradesh",
  "48": "Madhya Pradesh",
  "49": "Chhattisgarh",
  "51": "Andhra Pradesh",
  "52": "Andhra Pradesh",
  "53": "Andhra Pradesh",
  "56": "Karnataka",
  "57": "Karnataka",
  "58": "Karnataka",
  "59": "Karnataka",
  "60": "Tamil Nadu",
  "61": "Tamil Nadu",
  "62": "Tamil Nadu",
  "63": "Tamil Nadu",
  "64": "Tamil Nadu",
  "67": "Kerala",
  "68": "Kerala",
  "69": "Kerala",
  "70": "West Bengal",
  "71": "West Bengal",
  "72": "West Bengal",
  "73": "West Bengal",
  "74": "West Bengal",
  "75": "Odisha",
  "76": "Odisha",
  "77": "Odisha",
  "78": "Assam",
  "80": "Bihar",
  "81": "Bihar",
  "82": "Bihar",
  "83": "Jharkhand",
  "84": "Bihar",
  "85": "Bihar",
};

/** The state a PIN code belongs to, or null for a PIN outside the known ranges. */
export function stateForPincode(pincode: string): State | null {
  if (!/^[1-9]\d{5}$/.test(pincode)) return null;
  // Lakshadweep is 682551–682559 inside Kerala's 682.
  if (/^68255\d$/.test(pincode)) return "Lakshadweep";
  return BY_THREE[pincode.slice(0, 3)] ?? BY_TWO[pincode.slice(0, 2)] ?? null;
}

/** States whose PIN ranges overlap a neighbour at the edges: a mismatch there is not proof of a typo. */
const SHARED_EDGES = new Set<State>(["Uttarakhand", "Uttar Pradesh", "Jharkhand", "Bihar", "Telangana", "Andhra Pradesh", "Chandigarh", "Punjab", "Haryana", "Goa", "Maharashtra", "Puducherry", "Tamil Nadu", "Dadra and Nagar Haveli and Daman and Diu", "Gujarat"]);

/** True when the PIN clearly belongs to another state than the one chosen. */
export function pincodeStateMismatch(pincode: string, state: string) {
  const fromPin = stateForPincode(pincode);
  if (!fromPin || fromPin === state) return false;
  if (SHARED_EDGES.has(fromPin) && SHARED_EDGES.has(state as State)) return false;
  return true;
}

type Lookup = { pincode: string; state: State | null; city: string | null; district: string | null; areas: string[] };
const cache = new Map<string, { at: number; value: Lookup }>();
const DAY = 24 * 60 * 60 * 1000;

/**
 * City, district and post-office areas for a PIN from India Post's public directory, with the state
 * from the PIN's range when that service is slow or down. Only the PIN leaves the server.
 */
export async function lookupPincode(pincode: string, fetcher: typeof fetch = fetch): Promise<Lookup> {
  const fallback: Lookup = { pincode, state: stateForPincode(pincode), city: null, district: null, areas: [] };
  if (!fallback.state) return fallback;
  const hit = cache.get(pincode);
  if (hit && Date.now() - hit.at < DAY) return hit.value;
  try {
    const response = await fetcher(`https://api.postalpincode.in/pincode/${pincode}`, { signal: AbortSignal.timeout(3500) });
    const body = (await response.json()) as Array<{ Status?: string; PostOffice?: Array<{ Name?: string; District?: string; State?: string; Block?: string }> | null }>;
    const offices = body[0]?.Status === "Success" ? (body[0].PostOffice ?? []) : [];
    if (offices.length === 0) return fallback;
    const stateName = offices[0]?.State ?? "";
    const state = INDIAN_STATES.find((name) => name.toLowerCase() === stateName.toLowerCase()) ?? fallback.state;
    const district = offices[0]?.District?.trim() || null;
    const block = offices.find((office) => office.Block && office.Block !== "NA")?.Block?.trim() || null;
    const value: Lookup = {
      pincode,
      state,
      city: district ?? block,
      district,
      areas: [...new Set(offices.map((office) => office.Name?.trim()).filter((name): name is string => Boolean(name)))].slice(0, 20),
    };
    cache.set(pincode, { at: Date.now(), value });
    return value;
  } catch {
    return fallback;
  }
}
