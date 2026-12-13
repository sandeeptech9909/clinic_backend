import type { PrescriptionItem, RxTiming, StaffRecord } from "../../domain.ts";
import { clinicOf } from "../../lib/access.ts";
import { aiStatus, recordAiUsage, refundAiCredits, spendAiCredits } from "../../lib/ai/access.ts";
import { claudeJson } from "../../lib/ai/claude.ts";
import { AppError } from "../../lib/errors.ts";
import { findAppointment } from "../../repositories/appointment.repository.ts";
import { findClinicById } from "../../repositories/clinic.repository.ts";
import { findPatient } from "../../repositories/patient.repository.ts";
import { doctorForStaff } from "./queue/shared.ts";

export const MAX_DICTATION_CHARS = 2000;
const MAX_MEDICINES = 15;

export const RX_DRAFT_SYSTEM = `You turn an Indian doctor's spoken prescription into a draft for the doctor to check. The doctor spoke in English, Hindi or a mix (Hinglish); speech-to-text may have misspelled drug names.
Write only what the doctor said. Never add a medicine, dose, test or advice the doctor did not say, and never suggest a diagnosis. If something is unclear, leave that field empty.
For each medicine: the name with its strength or form as said (fix obvious speech-to-text spelling of well-known Indian brand or generic names, e.g. "dolo six fifty" → "Dolo 650").
pattern: morning-afternoon-night counts like "1-0-1", "1-1-1", "0-0-1", "1-1-1-1", or "SOS" for "when needed / jarurat padne par". Half a tablet is 0.5 (e.g. "half tablet raat ko" → "0-0-0.5"). "Teen baar" is "1-1-1", "do baar" is "1-0-1".
timing: only when said: after_food ("khane ke baad"), before_food ("khane se pehle", "naashte se pehle"), empty_stomach ("khali pet"), bedtime ("sone se pehle"), with_food. "Raat ko" alone is the night dose in the pattern, not bedtime. Else empty.
days: a number when a duration was said ("paanch din" = 5, "one week" = 7, "ek mahina" = 30), else 0.
instruction: only what the pattern, timing and days do not already say (e.g. "with warm water", "5 ml"). Do not repeat the timing or the dose. Else empty.
Also give complaints in plain English medical words (translate Hindi: "sir dard" = headache, "pet dard" = abdominal pain, "bukhaar" = fever, "khansi" = cough, "ulti" = vomiting, "chakkar" = dizziness), diagnosis only if the doctor named one, advice (diet, rest, tests to do) and follow-up days (0 if none was said). Write in English.`;

export const RX_DRAFT_SCHEMA = {
  type: "object",
  properties: {
    complaints: { type: "string" },
    diagnosis: { type: "string" },
    advice: { type: "string" },
    followUpDays: { type: "integer" },
    medicines: {
      type: "array",
      items: {
        type: "object",
        properties: {
          name: { type: "string" },
          pattern: { type: "string" },
          timing: { type: "string", enum: ["after_food", "before_food", "empty_stomach", "bedtime", "with_food", ""] },
          days: { type: "integer" },
          instruction: { type: "string" },
        },
        required: ["name", "pattern", "timing", "days", "instruction"],
        additionalProperties: false,
      },
    },
  },
  required: ["complaints", "diagnosis", "advice", "followUpDays", "medicines"],
  additionalProperties: false,
};

const TIMING_WORDS: Record<RxTiming, string> = {
  after_food: "After food",
  before_food: "Before food",
  empty_stomach: "Empty stomach",
  bedtime: "At bedtime",
  with_food: "With food",
};

/** "1-0-1", "1-1-1-1" or "SOS"; anything else is dropped so the doctor picks it. */
function cleanPattern(value: string): string | null {
  const text = value.trim().toUpperCase().replace(/\s+/g, "");
  if (text === "SOS") return "SOS";
  // At least one dose that is not zero ("0-0-0.5" is half a tablet at night).
  if (!/^[0-4](\.5)?(-[0-4](\.5)?){2,3}$/.test(text) || !/[1-9]/.test(text)) return null;
  // Written as on paper: "0-0-½", "1½-0-1".
  return text.split("-").map((part) => part.replace(/^0\.5$/, "½").replace(/\.5$/, "½")).join("-");
}

const whole = (value: unknown, max: number) => (Number.isInteger(value) && (value as number) > 0 && (value as number) <= max ? (value as number) : null);
const text = (value: unknown, max: number) => (typeof value === "string" ? value.replace(/\s+/g, " ").trim().slice(0, max) : "");

type RawDraft = { complaints?: string; diagnosis?: string; advice?: string; followUpDays?: number; medicines?: Array<{ name?: string; pattern?: string; timing?: string; days?: number; instruction?: string }> };

/** The AI's answer made safe for the editor: known patterns and timings only, sane days, no repeats. */
export function cleanRxDraft(raw: RawDraft) {
  const seen = new Set<string>();
  const medicines: PrescriptionItem[] = [];
  for (const row of raw.medicines ?? []) {
    const name = text(row.name, 80);
    if (!name || seen.has(name.toLowerCase())) continue;
    seen.add(name.toLowerCase());
    const pattern = cleanPattern(row.pattern ?? "");
    const timing = (Object.keys(TIMING_WORDS) as RxTiming[]).find((key) => key === row.timing) ?? null;
    const days = whole(row.days, 365);
    medicines.push({
      medicineName: name,
      dosage: pattern ?? "",
      duration: days ? `${days} day${days === 1 ? "" : "s"}` : "",
      instruction: [timing ? TIMING_WORDS[timing] : "", text(row.instruction, 120)].filter(Boolean).join(". "),
      pattern,
      timing,
      days,
    });
    if (medicines.length >= MAX_MEDICINES) break;
  }
  return {
    complaints: text(raw.complaints, 300) || null,
    diagnosis: text(raw.diagnosis, 200) || null,
    advice: text(raw.advice, 500) || null,
    followUpDays: whole(raw.followUpDays, 365),
    medicines,
  };
}

/** The user turn sent to the AI: the patient's age and sex (never name or phone) and the words. */
export function rxDraftPrompt(spoken: string, who: string) {
  return `${who ? `Patient: ${who}.\n` : ""}Doctor said:\n"""${spoken}"""`;
}

/**
 * Voice prescription (AI add-on): the doctor speaks, the browser turns it into text, and this
 * turns the text into a draft prescription. Nothing is saved here: the draft fills the editor,
 * and the doctor checks every line and saves as usual. Only the doctor of the visit (or the
 * owner) can ask, and only the dictated words and the patient's age and sex go to the AI.
 */
export function createRxDraftService() {
  return {
    async draft(staff: StaffRecord, appointmentId: string, input: { text: string }) {
      if (staff.role !== "doctor" && staff.role !== "owner") throw new AppError(403, "Only the doctor writes the prescription");
      const clinicId = clinicOf(staff);
      const visit = await findAppointment(clinicId, appointmentId);
      if (!visit) throw new AppError(404, "Visit not found");
      await doctorForStaff(staff, visit.doctorId);
      const spoken = text(input.text, MAX_DICTATION_CHARS);
      if (spoken.length < 4) throw new AppError(400, "Say the prescription first, then fill it.");
      const clinic = await findClinicById(clinicId);
      if (!clinic || !aiStatus(clinic.ai).ready) throw new AppError(402, "Voice prescription needs the AI assistant (Settings → AI assistant).");
      if (!(await spendAiCredits(clinicId, "voiceRx"))) throw new AppError(402, "Not enough AI credits for a voice prescription.");
      const patient = visit.patientId ? await findPatient(clinicId, visit.patientId) : undefined;
      const who = [patient?.age ? `${patient.age} years` : null, patient?.gender ?? null].filter(Boolean).join(", ");
      let raw: RawDraft;
      try {
        const result = await claudeJson({
          system: RX_DRAFT_SYSTEM,
          user: rxDraftPrompt(spoken, who),
          schema: RX_DRAFT_SCHEMA,
          maxTokens: 2000,
        });
        raw = result.data as typeof raw;
        await recordAiUsage({ clinicId, feature: "voiceRx", outcome: raw.medicines?.length ? "drafted" : "no_medicines", inputTokens: result.inputTokens, outputTokens: result.outputTokens, model: result.model, costUsd: result.costUsd });
      } catch {
        await refundAiCredits(clinicId, "voiceRx");
        await recordAiUsage({ clinicId, feature: "voiceRx", outcome: "error", refunded: true });
        throw new AppError(502, "The prescription could not be filled. Try again, or write it in.");
      }

      return cleanRxDraft(raw);
    },
  };
}
