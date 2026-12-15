export { BOLD, FONTS, scriptRuns } from "../shared/pdf-fonts.ts";
import { maskPhone } from "../../lib/phone.ts";
import type { ClinicRecord } from "../../repositories/clinic.repository.ts";
import type { AppointmentRecord } from "../../repositories/appointment.repository.ts";
import type { DigitalRx } from "../../domain.ts";
import { formatClinicDate } from "../../lib/dates.ts";
import { letterheadDocument } from "../shared/letterhead-pdf.ts";

const MUTED = "#5b6f6a";

const TIMING: Record<string, string> = {
  after_food: "After food",
  before_food: "Before food",
  empty_stomach: "Empty stomach",
  bedtime: "At bedtime",
  with_food: "With food",
};

/**
 * Whether the server may fetch this logo URL: public https only, never this machine or a private
 * network. The URL comes from clinic settings, so it must not become a way to reach internal hosts.
 */
export function isSafeLogoUrl(raw: string | null | undefined) {
  if (!raw) return false;
  let url: URL;
  try {
    url = new URL(raw);
  } catch {
    return false;
  }
  if (url.protocol !== "https:" || url.username || url.password) return false;
  const host = url.hostname.toLowerCase().replace(/^\[|\]$/g, "");
  if (host === "localhost" || host.endsWith(".localhost") || host.endsWith(".internal") || host.endsWith(".local")) return false;
  // Any IP literal is refused (private, loopback, metadata ranges and the rest): logos live on named hosts.
  if (/^\d{1,3}(\.\d{1,3}){3}$/.test(host) || host.includes(":")) return false;
  return true;
}

const MAX_LOGO_BYTES = 2 * 1024 * 1024;

/** The clinic's logo as image bytes PDFKit can draw (PNG or JPEG), or null. Never blocks the PDF for long. */
export async function fetchLogo(url: string | null | undefined): Promise<Buffer | null> {
  if (!isSafeLogoUrl(url)) return null;
  try {
    const response = await fetch(url!, { signal: AbortSignal.timeout(2500), redirect: "error" });
    if (!response.ok) return null;
    const length = Number(response.headers.get("content-length") ?? 0);
    if (length > MAX_LOGO_BYTES) return null;
    const bytes = Buffer.from(await response.arrayBuffer());
    if (bytes.length > MAX_LOGO_BYTES) return null;
    const png = bytes.subarray(0, 4).equals(Buffer.from([0x89, 0x50, 0x4e, 0x47]));
    const jpg = bytes[0] === 0xff && bytes[1] === 0xd8;
    return png || jpg ? bytes : null;
  } catch {
    return null;
  }
}

export type RxDoctor = { name: string; qualification?: string | null; registrationNumber?: string | null; specialty?: string | null };

/**
 * The prescription a patient keeps: the clinic's letterhead with its logo, the doctor's
 * qualifications and registration, the patient and visit, vitals, the medicines as a table with
 * the dose in the patient's language, advice, follow-up date, and the doctor's signature line.
 */
export async function renderPrescriptionPdf(input: {
  clinic: ClinicRecord;
  appointment: Pick<AppointmentRecord, "visitDate" | "tokenNo" | "patientGender" | "patientAge" | "patientName" | "doctorName" | "vitals"> & Partial<Pick<AppointmentRecord, "id" | "caseId" | "rxAddress" | "patientPhone" | "patientBirthDate" | "patientGuardian">>;
  preview?: boolean;
  rx: DigitalRx;
  /** The patient's ABHA number or address, printed under the name when known. */
  abha?: { number: string | null; address: string | null } | null;
  doctor?: RxDoctor | null;
  /** Logo bytes already loaded (tests, samples); otherwise read from the clinic's logo URL. */
  logo?: Buffer | null;
}): Promise<Buffer> {
  const { clinic, appointment, rx } = input;
  const logo = input.logo !== undefined ? input.logo : await fetchLogo(clinic.logoUrl);
  const doctorName = input.doctor?.name ?? rx.doctorName ?? appointment.doctorName;
  const rxNo = `No. ${appointment.visitDate.replace(/-/g, "")}-${String(appointment.tokenNo).padStart(3, "0")}`;
  const dateLabel = formatClinicDate(appointment.visitDate, clinic.dateFormat, { monthStyle: "short" });
  const page = letterheadDocument({
    accent: rx.accentColor || "#536409",
    prescription: { date: input.preview ? "SAMPLE ONLY" : dateLabel, number: input.preview ? undefined : rxNo },
    title: `Prescription — ${appointment.patientName}`,
    head: {
      name: clinic.name,
      tagline: clinic.specialty ?? null,
      address: clinic.address ?? null,
      phone: clinic.phone ?? null,
      logo,
    },
    right: {
      title: doctorName,
      titleColor: "ink",
      titleSize: 14,
      lines: [input.doctor?.qualification, input.doctor?.specialty, input.doctor?.registrationNumber ? `Reg. No. ${input.doctor.registrationNumber}` : null].filter(Boolean) as string[],
    },
    band: input.preview ? { label: "Prescription preview", meta: "SAMPLE ONLY" } : { label: "Prescription", meta: `${rxNo}   ·   ${dateLabel}` },
    footer: {
      note: input.preview ? "Preview only. Not valid for treatment or dispensing." : "Take the medicines as written and finish the full course. Contact the clinic if symptoms get worse.",
      line: `${clinic.name}${clinic.phone ? ` · ${clinic.phone}` : ""} · Prescription made with ClinicTurn`,
    },
  });
  const { doc, text, M, inner } = page;

  // ——— The patient ———
  const gender = appointment.patientGender ? appointment.patientGender[0]!.toUpperCase() + appointment.patientGender.slice(1) : "—";
  const abhaLine = [input.abha?.number, input.abha?.address].filter(Boolean).join(" · ");
  page.grid([
    [
      { label: "Patient name", value: appointment.patientName, share: 0.8, strong: true },
      { label: "Token", value: input.preview ? "—" : `#${appointment.tokenNo}`, share: 0.2, strong: true },
    ],
    [
      { label: "Case ID", value: appointment.caseId || "—", share: 0.28, strong: true, tone: page.accentText },
      { label: "Mobile", value: appointment.patientPhone ? maskPhone(appointment.patientPhone) : "—", share: 0.27 },
      { label: "Age", value: appointment.patientAge != null ? `${appointment.patientAge} years` : "—", share: 0.25 },
      { label: "Sex", value: gender, share: 0.2 },
    ],
    ...(!input.preview && appointment.rxAddress ? [[
      { label: "Patient address", value: appointment.rxAddress, share: 1 },
    ]] : []),
    ...(!input.preview && (appointment.patientBirthDate || appointment.patientGuardian) ? [[
      { label: "Date of birth", value: appointment.patientBirthDate || "—", share: 0.4 },
      { label: "Guardian", value: appointment.patientGuardian || "—", share: 0.6 },
    ]] : []),
    ...(abhaLine ? [[{ label: "ABHA", value: abhaLine, share: 1 }]] : []),
  ]);

  // ——— Vitals as chips on one line ———
  const v = appointment.vitals;
  const vitals = (
    v
      ? [
          v.bpSystolic ? ["BP", `${v.bpSystolic}/${v.bpDiastolic ?? "—"} mmHg`] : null,
          v.pulse ? ["Pulse", `${v.pulse}/min`] : null,
          v.spo2 ? ["SpO2", `${v.spo2}%`] : null,
          v.temperatureF ? ["Temp", `${v.temperatureF}°F`] : null,
          v.weightKg ? ["Weight", `${v.weightKg} kg`] : null,
        ]
      : []
  ).filter(Boolean) as Array<[string, string]>;
  if (vitals.length) {
    page.section("Vitals");
    let x = M;
    let y = page.y;
    for (const [name, value] of vitals) {
      doc.font("latin-bold").fontSize(8);
      const nameW = doc.widthOfString(name);
      doc.font("latin").fontSize(10);
      const w = nameW + doc.widthOfString(value) + 24;
      if (x + w > M + inner) { y += 28; x = M; }
      doc.roundedRect(x, y, w, 22, 11).fill(page.tint);
      text(name, x + 10, y + 7, { size: 8, bold: true, color: page.accentText });
      text(value, x + 14 + nameW, y + 5.5, { size: 10 });
      x += w + 6;
    }
    page.y = y + 32;
  }

  // Keep labels aligned and leave all the remaining width for long clinical notes.
  function paragraph(label: string, value: string, indent: number, bold = false) {
    const width = inner - indent;
    const size = 11.5;
    const lines: string[] = [];
    for (const line of value.split(/\r?\n/)) {
      // Bound each measurement and split even very long unbroken strings.
      let remaining = line;
      while (remaining.length > 360) {
        const chunk = Array.from(remaining.slice(0, 360)).slice(0, 180).join("");
        const space = chunk.lastIndexOf(" ");
        const end = space >= 100 ? space : chunk.length;
        lines.push(remaining.slice(0, end));
        remaining = remaining.slice(end).trimStart();
      }
      lines.push(remaining);
    }
    let first = true;
    for (const line of lines) {
      const height = page.heightOf(line, size, width, bold);
      page.ensure(height + 12);
      if (first && label) text(label, M, page.y, { size: 10.5, bold: true, color: MUTED, width: indent - 8 });
      const written = text(line || " ", M + indent, page.y, { size, bold, width });
      if (!label) doc.rect(M, page.y, 2.5, written + 2).fill(page.accent);
      page.y += written + 3;
      first = false;
    }
    page.y += 7;
  }
  page.y += 6;
  if (rx.complaints?.trim()) paragraph("Chief complaints", rx.complaints.trim(), 126);
  if (rx.diagnosis?.trim()) paragraph("Diagnosis", rx.diagnosis.trim(), 126, true);
  page.y += 8;

  // Preserve the entered schedule verbatim, including non-daily patterns.
  page.section("Treatment plan", rx.medicines.length === 1 ? "1 medicine" : rx.medicines.length + " medicines");
  page.table(
    [
      { label: "Medicine", width: 132 },
      { label: "Dose", width: 76 },
      { label: "Frequency", width: 88 },
      { label: "Usage", width: 0 },
      { label: "Duration", width: 86 },
    ],
    rx.medicines.map((medicine) => {
      const timing = medicine.timing ? TIMING[medicine.timing] ?? medicine.timing : "";
      const instruction = medicine.instruction?.trim() || "";
      const usage = [instruction, timing && !instruction.toLowerCase().includes(timing.toLowerCase()) ? timing : ""].filter(Boolean).join(" · ");
      return { cells: [
        { text: medicine.medicineName, strong: true },
        medicine.dosage || "—",
        medicine.pattern || "—",
        usage || "—",
        medicine.duration || (medicine.days ? `${medicine.days} day${medicine.days === 1 ? "" : "s"}` : "—"),
      ] };
    }),
    { empty: "No medicines listed" },
  );

  if (rx.advice?.trim()) {
    page.y += 7;
    page.section("Advice & recommendations");
    paragraph("", rx.advice.trim(), 13);
  }

  const signatureW = 185;
  page.ensure(85 + page.heightOf(doctorName, 11, signatureW, true));
  const rowY = page.y + 20;
  doc.moveTo(M, page.y + 5).lineTo(M + inner, page.y + 5).lineWidth(0.7).strokeColor("#d7dfe6").stroke();
  const days = rx.followUpDays;
  const interval = days ? `In ${days} day${days === 1 ? "" : "s"}` : "Not scheduled";
  let followUp = interval;
  if (days && !input.preview) {
    const due = new Date(appointment.visitDate + "T00:00:00Z");
    due.setUTCDate(due.getUTCDate() + days);
    followUp = formatClinicDate(due.toISOString().slice(0, 10), clinic.dateFormat, { monthStyle: "short" }) + "  ·  " + interval;
  }
  doc.roundedRect(M, rowY, 238, 49, 5).fill(page.tint);
  text("NEXT FOLLOW-UP", M + 12, rowY + 8, { size: 9, bold: true, color: page.accentText });
  text(followUp, M + 12, rowY + 23, { size: 11.5, bold: true, width: 215 });
  const signX = M + inner - signatureW;
  doc.moveTo(signX, rowY + 20).lineTo(M + inner, rowY + 20).lineWidth(0.8).strokeColor(MUTED).stroke();
  text(doctorName, signX, rowY + 25, { size: 11, bold: true, width: signatureW, align: "center" });
  text("Doctor’s signature", signX, doc.y + 2, { size: 9, color: MUTED, width: signatureW, align: "center" });
  return page.finish();
}
