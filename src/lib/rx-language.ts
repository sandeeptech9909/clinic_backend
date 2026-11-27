import type { PrescriptionItem, RxLanguage, RxTiming } from "../domain.ts";

/**
 * A medicine's dose in the patient's own language, built from the structured dose the doctor
 * picked (pattern, timing, days), so nothing is machine-translated: "1-0-1, after food, 5 days"
 * becomes "सुबह 1 · रात 1 — खाने के बाद — 5 दिन". Returns null when there is nothing structured.
 */
const WORDS: Record<Exclude<RxLanguage, "en">, {
  slots: [string, string, string, string];
  sos: string;
  timing: Record<RxTiming, string>;
  days: (n: number) => string;
  unit: Record<string, string>;
}> = {
  hi: {
    slots: ["सुबह", "दोपहर", "शाम", "रात"],
    sos: "ज़रूरत होने पर",
    timing: { after_food: "खाने के बाद", before_food: "खाने से पहले", empty_stomach: "खाली पेट", bedtime: "सोने से पहले", with_food: "खाने के साथ" },
    days: (n) => `${n} दिन`,
    unit: { tab: "गोली", tablet: "गोली", cap: "कैप्सूल", capsule: "कैप्सूल", ml: "ml", drop: "बूंद", drops: "बूंद", puff: "पफ", sachet: "पाउच", apply: "लगाएं" },
  },
  gu: {
    slots: ["સવારે", "બપોરે", "સાંજે", "રાત્રે"],
    sos: "જરૂર પડે ત્યારે",
    timing: { after_food: "જમ્યા પછી", before_food: "જમ્યા પહેલાં", empty_stomach: "ખાલી પેટે", bedtime: "સૂતા પહેલાં", with_food: "જમવા સાથે" },
    days: (n) => `${n} દિવસ`,
    unit: { tab: "ગોળી", tablet: "ગોળી", cap: "કેપ્સ્યુલ", capsule: "કેપ્સ્યુલ", ml: "ml", drop: "ટીપાં", drops: "ટીપાં", puff: "પફ", sachet: "પાઉચ", apply: "લગાડો" },
  },
};

/** "1 Tab" -> "1 गोली", "½ Tab" -> "½ गोली", "10 ml" stays. */
function localQty(dosage: string, unit: Record<string, string>) {
  const match = dosage.trim().match(/^([\d.½¼¾/]+)\s*([A-Za-z]+)\.?$/);
  if (!match) return dosage.trim();
  const word = unit[match[2]!.toLowerCase()];
  return word ? `${match[1]} ${word}` : dosage.trim();
}

/** Slots with doses: "1-0-1" -> morning 1, night 1; three parts are morning, afternoon, night. */
function slotsOf(pattern: string, slots: [string, string, string, string]) {
  const parts = pattern.split("-").map((part) => part.trim());
  if (!parts.length || parts.some((part) => !/^[\d.½¼¾]+$/.test(part))) return null;
  const names = parts.length === 3 ? [slots[0], slots[1], slots[3]] : parts.length === 4 ? slots : parts.length === 2 ? [slots[0], slots[3]] : null;
  if (!names) return null;
  return parts
    .map((count, index) => (count === "0" ? null : `${names[index]} ${count}`))
    .filter(Boolean)
    .join(" · ");
}

export function localDoseLine(item: PrescriptionItem, language: RxLanguage | undefined): string | null {
  if (!language || language === "en") return null;
  const words = WORDS[language];
  const pieces: string[] = [];
  const pattern = item.pattern?.trim();
  if (pattern) {
    if (/^sos$/i.test(pattern)) pieces.push(words.sos);
    else {
      const slots = slotsOf(pattern, words.slots);
      if (slots) pieces.push(slots);
    }
  }
  if (item.timing && words.timing[item.timing]) pieces.push(words.timing[item.timing]);
  if (item.days && item.days > 0) pieces.push(words.days(item.days));
  if (!pieces.length) return null;
  const qty = item.dosage?.trim() ? localQty(item.dosage, words.unit) : "";
  return [qty, ...pieces].filter(Boolean).join(" — ");
}
