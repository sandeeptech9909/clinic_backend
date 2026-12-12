export { BOLD, FONTS, scriptRuns } from "../shared/pdf-fonts.ts";
import type { ClinicRecord } from "../../repositories/clinic.repository.ts";
import type { AppointmentRecord } from "../../repositories/appointment.repository.ts";
import type { DigitalRx } from "../../domain.ts";
import { formatClinicDate } from "../../lib/dates.ts";
import { letterheadDocument } from "../shared/letterhead-pdf.ts";

const INK = "#0f2a27";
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
  appointment: AppointmentRecord;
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
    band: { label: "Prescription", meta: `${rxNo}   ·   ${dateLabel}` },
    footer: {
      note: "Take the medicines as written and finish the full course. Contact the clinic if symptoms get worse.",
      line: `${clinic.name}${clinic.phone ? ` · ${clinic.phone}` : ""} · Prescription made with ClinicTurn`,
    },
  });
  const { doc, text, M, inner } = page;

  // ——— The patient ———
  const gender = appointment.patientGender ? appointment.patientGender[0]!.toUpperCase() + appointment.patientGender.slice(1) : "—";
  const abhaLine = [input.abha?.number, input.abha?.address].filter(Boolean).join(" · ");
  page.grid([
    [
      { label: "Patient name", value: appointment.patientName, share: 0.46, strong: true },
      { label: "Age", value: appointment.patientAge != null ? `${appointment.patientAge} years` : "—", share: 0.18 },
      { label: "Sex", value: gender, share: 0.16 },
      { label: "Token", value: `#${appointment.tokenNo}`, share: 0.2 },
    ],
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
    const y = page.y;
    for (const [name, value] of vitals) {
      doc.font("latin-bold").fontSize(8);
      const nameW = doc.widthOfString(name);
      doc.font("latin").fontSize(10);
      const w = nameW + doc.widthOfString(value) + 24;
      if (x + w > M + inner) break;
      doc.roundedRect(x, y, w, 22, 11).fill(page.tint);
      text(name, x + 10, y + 7, { size: 8, bold: true, color: page.accent });
      text(value, x + 14 + nameW, y + 5.5, { size: 10 });
      x += w + 6;
    }
    page.y = y + 32;
  }

  if (rx.complaints?.trim()) page.block("Chief complaints", rx.complaints.trim());
  if (rx.diagnosis?.trim()) page.block("Diagnosis", rx.diagnosis.trim());

  // ——— Medicines: morning / noon / night, when, how long ———
  page.section("Medicines", rx.medicines.length ? `${rx.medicines.length} medicine${rx.medicines.length === 1 ? "" : "s"}` : null);
  const doseCell = (slot: string) => (slot === "—" ? { text: "—", color: "#b4c2be" } : { text: slot, strong: true });
  page.table(
    [
      { label: "No.", width: 30 },
      { label: "Medicine", width: 0 },
      { label: "Morning", width: 52, align: "center" },
      { label: "Noon", width: 44, align: "center" },
      { label: "Night", width: 44, align: "center" },
      { label: "When", width: 80 },
      { label: "Duration", width: 70 },
    ],
    rx.medicines.map((medicine, index) => {
      // Morning / noon / night from "1-0-1"; a four-dose or SOS pattern is written out under Morning.
      const parts = (medicine.pattern ?? "").split("-").map((part) => part.trim());
      const three = parts.length === 3 ? parts.map((part) => (part === "0" ? "—" : part)) : null;
      const slots = three ?? [medicine.pattern?.trim() || "—", "", ""];
      const sub = [medicine.dosage?.trim(), medicine.instruction?.trim()].filter(Boolean).join(" · ");
      return {
        cells: [
          { text: String(index + 1), color: MUTED },
          { text: medicine.medicineName, strong: true, sub: sub || null },
          doseCell(slots[0]!),
          three ? doseCell(slots[1]!) : "",
          three ? doseCell(slots[2]!) : "",
          medicine.timing ? (TIMING[medicine.timing] ?? medicine.timing) : "—",
          medicine.days ? `${medicine.days} days` : medicine.duration || "—",
        ],
      };
    }),
    { empty: "As advised at the clinic" },
  );

  // ——— Advice as points ———
  if (rx.advice?.trim()) {
    page.section("Advice");
    const points = rx.advice
      .split(/(?<=[.!?])\s+|\n+/)
      .map((point) => point.trim())
      .filter(Boolean);
    for (const point of points) {
      page.ensure(18);
      doc.circle(M + 3, page.y + 6, 1.8).fill(page.accent);
      page.y += text(point, M + 12, page.y, { size: 10, width: inner - 12 }) + 3;
    }
    page.y += 6;
  }

  // ——— Next visit on the left, the doctor's signature on the right ———
  page.ensure(70);
  const rowY = Math.max(page.y + 10, page.y);
  if (rx.followUpDays && rx.followUpDays > 0) {
    const due = new Date(`${appointment.visitDate}T00:00:00Z`);
    due.setUTCDate(due.getUTCDate() + rx.followUpDays);
    const dueLabel = formatClinicDate(due.toISOString().slice(0, 10), clinic.dateFormat, { monthStyle: "short" });
    doc.roundedRect(M, rowY, inner * 0.5, 36, 5).fill(page.tint);
    doc.roundedRect(M, rowY, 4, 36, 2).fill(page.accent);
    text("Next visit", M + 14, rowY + 12, { size: 9, bold: true, color: page.accent });
    text(`${dueLabel}  (after ${rx.followUpDays} days)`, M + 78, rowY + 11, { size: 10.5, bold: true, width: inner * 0.5 - 88 });
  }
  const signY = rowY + 24;
  doc.moveTo(M + inner - 170, signY).lineTo(M + inner, signY).lineWidth(0.8).strokeColor(INK).stroke();
  text(doctorName, M + inner - 170, signY + 6, { size: 10, bold: true, width: 170, align: "center" });
  if (input.doctor?.registrationNumber) text(`Reg. No. ${input.doctor.registrationNumber}`, M + inner - 170, doc.y, { size: 8, color: MUTED, width: 170, align: "center" });
  page.y = signY + 40;
  return page.finish();
}
