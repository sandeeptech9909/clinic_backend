import { formatClinicDate } from "../../lib/dates.ts";
import type { ClinicRecord } from "../../repositories/clinic.repository.ts";
import type { LabVisit } from "../../repositories/lab.repository.ts";

/** The tests in a message: every name, or the first three and a count when the list is long. */
export function testNames(lab: LabVisit) {
  const names = lab.tests.map((row) => row.name);
  const text = names.join(", ");
  return text.length > 120 ? `${names.slice(0, 3).join(", ")} and ${names.length - 3} more` : text;
}

/** "Fast for 10 hours…" or a plain "nothing special" line. */
export function preparationLine(fastingHours: number) {
  return fastingHours > 0 ? `Fast for ${fastingHours} hours before the sample. Water is fine.` : "No special preparation is needed.";
}

/** Where the sample is taken: the home address, or the lab's. */
export function whereLine(clinic: Pick<ClinicRecord, "name" | "address">, lab: LabVisit) {
  return lab.collection === "home" && lab.address
    ? `Home collection · ${lab.address.line}, ${lab.address.pincode}`
    : `At the lab · ${clinic.address ?? clinic.name}`;
}

/** The time of a lab visit: the booked window's start, or queue order. */
export function timeLine(lab: LabVisit, timeSlot: string | null | undefined) {
  const start = timeSlot?.split(" - ")[0]?.trim();
  if (start) return lab.collection === "home" ? `${start} (collector window: ${timeSlot})` : start;
  return "Any time, in queue order";
}

/** "Fri 20 Nov · 9:00 AM" for a day message. */
export function whenLine(clinic: Pick<ClinicRecord, "dateFormat">, visitDate: string, timeSlot: string | null | undefined) {
  const day = formatClinicDate(visitDate, clinic.dateFormat, { monthStyle: "short" });
  const start = timeSlot?.split(" - ")[0]?.trim();
  return `${day} · ${start || "any time, in queue order"}`;
}
