/**
 * Specialty tools a clinic sees. Each practice gets the tools its work needs, worked out from the
 * specialties it registered with (a children's clinic gets vaccines, a dental clinic gets
 * treatment plans); the owner can switch any of them on or off in Settings.
 */

export const CARE_TOOLS = ["child", "pregnancy", "plans", "readings", "teleconsult", "insurance", "packages", "pharmacy", "attendance"] as const;
export type CareTool = (typeof CARE_TOOLS)[number];

type Rule = { match: RegExp; tools: CareTool[]; unless?: RegExp };

/** Specialty words (as typed at signup, any case) and the tools that practice uses. */
const RULES: Rule[] = [
  // Children: vaccines and growth; parents buy vaccination packages; many dispense syrups.
  { match: /p(a)?ediatric|child|neonat|paed/i, tools: ["child", "packages", "pharmacy"] },
  // Pregnancy care, scans and maternity packages.
  { match: /gyn|obstet|matern|fertility|ivf|women/i, tools: ["pregnancy", "packages"] },
  // Treatment over several sittings, paid in parts.
  { match: /dent|orthodont|endodont|oral|maxillofacial/i, tools: ["plans", "packages"] },
  { match: /physio|rehab|occupational|chiropract|sports/i, tools: ["plans", "packages"] },
  { match: /derma|skin|cosmet|aesthetic|hair|trich|laser/i, tools: ["plans", "packages"] },
  { match: /psychiat|psycholog|counsel|therap/i, tools: ["plans", "packages"] },
  // Their own medicines and long courses.
  { match: /homo?eo|homeopath/i, tools: ["plans", "pharmacy", "packages", "readings"] },
  { match: /ayurved|unani|siddha|naturo|panchakarma/i, tools: ["plans", "pharmacy", "packages"] },
  // Chronic care: BP, sugar and weight between visits.
  { match: /diabet|endocrin|thyroid/i, tools: ["readings", "packages"] },
  { match: /cardio|heart|hypertens|nephro|kidney/i, tools: ["readings"] },
  { match: /general|family|internal|physician|gp\b|medicine/i, tools: ["readings", "pharmacy", "packages"] },
  { match: /geriat|elder/i, tools: ["readings", "packages"] },
  { match: /obes|weight|nutrition|diet|bariatric/i, tools: ["readings", "plans", "packages"] },
  { match: /pulmon|chest|respir|asthma/i, tools: ["readings"] },
  // Follow-ups that work on a video call.
  { match: /psychiat|psycholog|counsel|derma|skin|general|family|endocrin|diabet|homo?eo|ayurved|nutrition|diet/i, tools: ["teleconsult"] },
  // Procedures that patients often claim on health insurance.
  { match: /surg|ortho|spine|ophthal|\beye\b|gyn|obstet|ivf|fertility|cardio|onco|uro|\bent\b|\bear\b|neuro|nephro|kidney|gastro/i, tools: ["insurance"], unless: /dent|oral/i },
];

/** The tools for these specialties; attendance is for any clinic with staff. */
export function recommendedCareTools(specialty: string | null | undefined, kind?: string | null): CareTool[] {
  if (kind === "lab") return ["attendance"];
  const found = new Set<CareTool>(["attendance"]);
  for (const part of (specialty ?? "").split(/[,;|]/)) {
    for (const rule of RULES) if (rule.match.test(part) && !rule.unless?.test(part)) rule.tools.forEach((tool) => found.add(tool));
  }
  return CARE_TOOLS.filter((tool) => found.has(tool));
}

/** What this clinic shows: the owner's own choice when saved, else what its specialties need. */
export function effectiveCareTools(clinic: { specialty?: string | null; kind?: string | null; careTools?: string[] | null }): CareTool[] {
  if (Array.isArray(clinic.careTools)) return CARE_TOOLS.filter((tool) => clinic.careTools!.includes(tool));
  return recommendedCareTools(clinic.specialty, clinic.kind);
}

export function cleanCareTools(value: string[] | null | undefined): CareTool[] | null {
  if (value == null) return null;
  return CARE_TOOLS.filter((tool) => value.includes(tool));
}
