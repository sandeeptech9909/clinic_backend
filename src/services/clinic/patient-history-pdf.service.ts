import { formatClinicDate } from "../../lib/dates.ts";
import type { listMedicalVisits } from "../../repositories/appointment.repository.ts";
import type { ClinicRecord } from "../../repositories/clinic.repository.ts";
import type { PatientRecord } from "../../repositories/patient.repository.ts";
import { letterheadDocument } from "../shared/letterhead-pdf.ts";
import { fetchLogo } from "./rx-pdf.service.ts";

type Visit = Awaited<ReturnType<typeof listMedicalVisits>>[number];

/** "BP 128/84 · Pulse 82 · Weight 71 kg", only what was measured. */
export function vitalsLine(v: Visit["vitals"]) {
  if (!v) return "";
  return [
    v.bpSystolic ? `BP ${v.bpSystolic}/${v.bpDiastolic ?? "—"}` : null,
    v.pulse ? `Pulse ${v.pulse}` : null,
    v.spo2 ? `SpO2 ${v.spo2}%` : null,
    v.temperatureF ? `Temp ${v.temperatureF}°F` : null,
    v.weightKg ? `Weight ${v.weightKg} kg` : null,
  ]
    .filter(Boolean)
    .join("  ·  ");
}

/**
 * A patient's whole story on the clinic's letterhead, to hand over or take to another doctor:
 * who they are, allergies and conditions, then every visit with its diagnosis, medicines and notes.
 */
export async function renderPatientHistoryPdf(input: { clinic: ClinicRecord; patient: PatientRecord; visits: Visit[]; today: string; logo?: Buffer | null }) {
  const { clinic, patient, visits } = input;
  const date = (value: string) => formatClinicDate(value, clinic.dateFormat, { monthStyle: "short" });
  const page = letterheadDocument({
    title: `Patient history — ${patient.name}`,
    head: {
      name: clinic.name,
      tagline: clinic.specialty ?? null,
      address: clinic.address ?? null,
      phone: clinic.phone ?? null,
      logo: input.logo !== undefined ? input.logo : await fetchLogo(clinic.logoUrl),
    },
    band: { label: "Patient history", meta: `As on ${date(input.today)}` },
    footer: { note: "Confidential medical record. Share it only with the patient or their doctor.", line: `${clinic.name}${clinic.phone ? ` · ${clinic.phone}` : ""} · Made with ClinicTurn` },
  });
  const { medical } = patient;
  page.grid([
    [
      { label: "Patient", value: patient.name, share: 0.5, strong: true },
      { label: "Mobile", value: patient.phoneE164 || "—", share: 0.5 },
    ],
    [
      { label: "Age", value: patient.age != null ? `${patient.age} years` : "—", share: 0.25 },
      { label: "Sex", value: patient.gender ? patient.gender[0]!.toUpperCase() + patient.gender.slice(1) : "—", share: 0.25 },
      { label: "Blood group", value: medical.bloodGroup ?? "—", share: 0.25 },
      { label: "Visits here", value: String(visits.filter((visit) => visit.status === "done").length), share: 0.25 },
    ],
    ...(patient.guardianName || patient.address
      ? [[
          { label: "Guardian", value: patient.guardianName || "—", share: 0.35 },
          { label: "Address", value: patient.address || "—", share: 0.65 },
        ]]
      : []),
  ]);
  // Not recorded is not the same as none: the next doctor must be able to tell.
  page.note("Allergies", medical.allergies.length ? medical.allergies.join(", ") : medical.updatedAt ? "None known" : "Not recorded", medical.allergies.length > 0);
  if (medical.conditions.length) page.block("Long-term conditions", medical.conditions.join(", "));
  // Long notes go down in parts, so they carry over to the next page instead of running off it.
  const long = (title: string, body: string) => {
    const parts: string[] = [];
    let part: string[] = [];
    for (const line of body.split(/\r?\n/).flatMap((row) => row.match(/.{1,1800}(?:\s|$)|.{1,1800}/g) ?? [""])) {
      if (part.length && (part.length >= 20 || part.join("\n").length + line.length > 1900)) {
        parts.push(part.join("\n"));
        part = [];
      }
      part.push(line.trimEnd());
    }
    parts.push(part.join("\n"));
    parts.forEach((value, index) => page.block(index ? `${title} (continued)` : title, value));
  };
  if (medical.note) long("Notes about the patient", medical.note);

  if (!visits.length) page.block("Visits", "No visits at this clinic yet.");
  for (const visit of visits) {
    const rx = visit.rx;
    // A tinted bar per visit, never left alone at the foot of a page.
    page.ensure(90);
    page.y += 4;
    page.doc.roundedRect(page.M, page.y, page.inner, 24, 5).fill(page.tint);
    page.text(date(visit.visitDate), page.M + 10, page.y + 6, { size: 11, bold: true, color: page.accentText, width: page.inner / 2 });
    if (visit.doctorName) page.text(visit.doctorName, page.M + page.inner / 2, page.y + 7, { size: 9.5, width: page.inner / 2 - 10, align: "right" });
    page.y += 33;
    const vitals = vitalsLine(visit.vitals);
    if (vitals) page.block("Vitals", vitals);
    if (rx?.complaints?.trim()) long("Complaints", rx.complaints.trim());
    if (rx?.diagnosis?.trim()) long("Diagnosis", rx.diagnosis.trim());
    if (rx?.medicines?.length) {
      page.table(
        [
          { label: "Medicine", width: 0 },
          { label: "Dose", width: 90 },
          { label: "How to take", width: 150 },
          { label: "Duration", width: 80 },
        ],
        rx.medicines.map((medicine) => ({
          cells: [
            { text: medicine.medicineName, strong: true },
            medicine.dosage || "—",
            [medicine.pattern, medicine.instruction].filter(Boolean).join(" · ") || "—",
            medicine.duration || "—",
          ],
        })),
      );
    }
    if (rx?.advice?.trim()) long("Advice", rx.advice.trim());
    if (visit.notes?.trim()) long("Doctor's notes", visit.notes.trim());
    if (!vitals && !rx && !visit.notes) page.block("Record", "Visit completed. Nothing was written down.");
  }
  return page.finish();
}
