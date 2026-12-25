import { AppError } from "../../lib/errors.ts";
import type { StaffRecord } from "../../domain.ts";
import { writeAudit } from "../../repositories/audit.repository.ts";
import { findAppointment } from "../../repositories/appointment.repository.ts";
import type { ClinicRecord } from "../../repositories/clinic.repository.ts";
import {
  findLabResults,
  findLabVisit,
  getLabReportDesign,
  listLabTests,
  saveLabReportDesign,
  saveLabResults,
  updateLabTest,
  type LabReportDesign,
  type LabReportParam,
  type LabResultRow,
  type LabTest,
  type LabVisit,
} from "../../repositories/lab.repository.ts";
import { fetchLogo } from "../clinic/rx-pdf.service.ts";
import { defaultFormat, rangeFor } from "./lab-report-formats.ts";
import { renderLabResultPdf, type LabResultSection } from "./lab-result-pdf.service.ts";

type Visit = NonNullable<Awaited<ReturnType<typeof findAppointment>>>;
export type LabResultsInput = {
  sections: Array<{ testId: string | null; title: string; sample?: string | null; note?: string | null; lines: LabResultRow[] }>;
};

const SAMPLE_WORDS: Record<LabTest["sampleType"], string | null> = { blood: "Blood", urine: "Urine", stool: "Stool", swab: "Swab", other: null };
const tidy = (value: string | null | undefined, max: number) => (value ?? "").trim().replace(/\s+/g, " ").slice(0, max);
const formatOf = (test: LabTest) => test.report?.lines ?? defaultFormat(test.name);

/** A range as typed: numbers only, and never upside down. */
function checkRange(name: string, low: number | null, high: number | null) {
  for (const value of [low, high]) if (value !== null && !Number.isFinite(value)) throw new AppError(400, `Check the normal range of ${name}.`);
  if (low !== null && high !== null && low >= high) throw new AppError(400, `In ${name}, the lower limit must be smaller than the upper limit.`);
}

/** One section per test, a package opened into the tests inside it, with rows ready to fill. */
function sectionsFor(visit: Visit, lab: LabVisit, catalogue: LabTest[]) {
  const patient = { age: visit.patientAge ?? null, gender: visit.patientGender ?? null };
  const byName = new Map(catalogue.filter((row) => !row.includes.length).map((row) => [row.name.toLowerCase(), row]));
  return lab.tests
    .flatMap((booked) => (booked.includes?.length ? booked.includes.map((name) => ({ name, test: byName.get(name.toLowerCase()) })) : [{ name: booked.name, test: catalogue.find((row) => row.id === booked.id) }]))
    .map(({ name, test }) => ({
      testId: test?.id ?? null,
      title: name,
      sample: test ? SAMPLE_WORDS[test.sampleType] : null,
      note: null,
      lines: (test ? formatOf(test) : defaultFormat(name)).map((line) => ({ name: line.name, value: "", unit: line.unit, ...rangeFor(line, patient), normal: line.normal, method: line.method })),
    }));
}

export function createLabResults(deps: {
  labFor: (staff: StaffRecord) => Promise<ClinicRecord>;
  /** Saves the PDF, marks the visit ready and sends the patient the link. */
  deliver: (staff: StaffRecord, clinic: ClinicRecord, visit: Visit, lab: LabVisit, file: { fileName: string; data: Buffer }) => Promise<string>;
}) {
  const open = async (staff: StaffRecord, appointmentId: string) => {
    const clinic = await deps.labFor(staff);
    const visit = await findAppointment(clinic.id, appointmentId);
    const lab = await findLabVisit(clinic.id, appointmentId);
    if (!visit || !lab) throw new AppError(404, "Lab visit not found");
    if (visit.status === "cancelled") throw new AppError(409, "This booking was cancelled.");
    return { clinic, visit, lab };
  };

  const render = async (clinic: ClinicRecord, visit: Visit, lab: LabVisit, sections: LabResultSection[], design: LabReportDesign) => {
    const clock = (iso: string) =>
      new Date(iso).toLocaleString("en-IN", { day: "numeric", month: "short", year: "numeric", hour: "numeric", minute: "2-digit", timeZone: clinic.timezone || "Asia/Kolkata" }).replace(/\b(am|pm)\b/, (word) => word.toUpperCase());
    return renderLabResultPdf({
      lab: clinic,
      logo: await fetchLogo(clinic.logoUrl),
      design,
      reportNo: `${visit.visitDate.replace(/-/g, "")}-${visit.id.replace(/-/g, "").slice(0, 6).toUpperCase()}`,
      patient: { name: visit.patientName, age: visit.patientAge ?? null, gender: visit.patientGender ?? null, referredBy: lab.referredBy?.name ?? null },
      collectedAt: lab.collectedAt ? clock(lab.collectedAt) : "—",
      reportedAt: clock(new Date().toISOString()),
      visitDate: visit.visitDate,
      corrected: Boolean(lab.reportId),
      sections,
    });
  };

  /** Only what was filled goes on the page. */
  const filled = (sections: LabResultsInput["sections"]): LabResultSection[] =>
    sections
      .map((section) => ({
        title: section.title,
        sample: section.sample,
        note: section.note,
        lines: section.lines.filter((line) => line.value).map((line) => ({ ...line, rangeText: line.normal })),
      }))
      .filter((section) => section.lines.length);

  const pdfOf = async (staff: StaffRecord, appointmentId: string) => {
    const found = await open(staff, appointmentId);
    const results = await findLabResults(found.clinic.id, appointmentId);
    const sections = filled(results?.sections ?? []);
    if (!results || !sections.length) throw new AppError(400, "Fill at least one result first.");
    return { ...found, results, pdf: await render(found.clinic, found.visit, found.lab, sections, await getLabReportDesign(found.clinic.id)) };
  };

  return {
    /** The visit's result sheet: what was saved, or the tests' formats ready to fill. */
    async results(staff: StaffRecord, appointmentId: string) {
      const { clinic, visit, lab } = await open(staff, appointmentId);
      const [catalogue, saved] = await Promise.all([listLabTests(clinic.id), findLabResults(clinic.id, appointmentId)]);
      return {
        patientName: visit.patientName,
        age: visit.patientAge ?? null,
        gender: visit.patientGender ?? null,
        sampleTaken: lab.sampleStatus !== "booked",
        sent: lab.sampleStatus === "ready",
        savedAt: saved?.savedAt ?? null,
        sections: (saved?.sections ?? sectionsFor(visit, lab, catalogue)).map((section) => ({
          ...section,
          rangesChecked: Boolean(catalogue.find((row) => row.id === section.testId)?.report?.checkedAt),
        })),
      };
    },

    async saveResults(staff: StaffRecord, appointmentId: string, input: LabResultsInput) {
      const { clinic } = await open(staff, appointmentId);
      const sections = input.sections.map((section) => ({
        testId: section.testId,
        title: tidy(section.title, 80) || "Test",
        sample: tidy(section.sample, 40) || null,
        note: tidy(section.note, 500) || null,
        lines: section.lines
          .map((line) => ({ name: tidy(line.name, 80), value: tidy(line.value, 120), unit: tidy(line.unit, 20), low: line.low, high: line.high, normal: tidy(line.normal, 60) || null, method: tidy(line.method, 60) || null }))
          .filter((line) => line.name || line.value),
      }));
      for (const line of sections.flatMap((section) => section.lines)) {
        if (!line.name) throw new AppError(400, `Write the name for the result "${line.value}".`);
        checkRange(line.name, line.low, line.high);
      }
      const savedAt = new Date().toISOString();
      await saveLabResults(clinic.id, appointmentId, { sections, savedAt, savedBy: staff.id });
      return { ok: true as const, savedAt };
    },

    /** The report as the patient will get it, before anything is sent. */
    async previewResults(staff: StaffRecord, appointmentId: string) {
      const { pdf, visit } = await pdfOf(staff, appointmentId);
      return { pdf, fileName: `report-${visit.visitDate}-${visit.tokenNo}.pdf` };
    },

    /** Makes the PDF from the saved results and sends it. Sending again replaces the earlier report. */
    async sendResults(staff: StaffRecord, appointmentId: string, input: { rangesChecked: boolean }) {
      const { clinic, visit, lab, results, pdf } = await pdfOf(staff, appointmentId);
      if (lab.sampleStatus === "booked") throw new AppError(409, "Mark the sample as taken first.");
      const catalogue = await listLabTests(clinic.id);
      const patient = { age: visit.patientAge ?? null, gender: visit.patientGender ?? null };
      const unchecked = results.sections
        .filter((section) => section.lines.some((line) => line.value))
        .map((section) => ({ section, test: catalogue.find((row) => row.id === section.testId) }))
        .filter((row) => !row.test?.report?.checkedAt);
      if (unchecked.length && !input.rangesChecked) throw new AppError(409, `Check that the normal ranges of ${unchecked.map((row) => row.section.title).join(", ")} are your lab's own.`);
      const reportId = await deps.deliver(staff, clinic, visit, lab, { fileName: `${visit.patientName} report.pdf`, data: pdf });
      for (const { section, test } of unchecked) {
        if (!test) continue;
        const lines = formatOf(test);
        // Asked once per test. Not remembered when a range was changed here, or left out for this patient.
        const same = lines.every((line) => {
          const used = section.lines.find((row) => row.name === line.name);
          const range = rangeFor(line, patient);
          return used && used.low === range.low && used.high === range.high && used.normal === line.normal && (line.low === null || range.low !== null) && (line.high === null || range.high !== null);
        });
        if (same) await updateLabTest(clinic.id, test.id, { report: { lines, checkedAt: new Date().toISOString(), checkedBy: staff.name } });
      }
      await writeAudit({ clinicId: clinic.id, actor: staff.id, action: lab.reportId ? "lab_report_corrected" : "lab_report_sent", entity: "appointment", entityId: appointmentId });
      return { ok: true as const, reportId };
    },

    /** A test's report format: the lab's own, or the ready one for its name. */
    async reportFormat(staff: StaffRecord, testId: string) {
      const clinic = await deps.labFor(staff);
      const test = (await listLabTests(clinic.id)).find((row) => row.id === testId);
      if (!test || test.includes.length) throw new AppError(404, "Test not found");
      return { name: test.name, own: Boolean(test.report), checkedAt: test.report?.checkedAt ?? null, lines: formatOf(test), ready: defaultFormat(test.name) };
    },

    /** Saving the format is the lab's word that these ranges are its own. */
    async saveReportFormat(staff: StaffRecord, testId: string, input: LabReportParam[]) {
      const clinic = await deps.labFor(staff);
      const test = (await listLabTests(clinic.id)).find((row) => row.id === testId);
      if (!test || test.includes.length) throw new AppError(404, "Test not found");
      const lines = input
        .map((line) => ({ ...line, name: tidy(line.name, 80), unit: tidy(line.unit, 20), normal: tidy(line.normal, 60) || null, method: tidy(line.method, 60) || null }))
        .filter((line) => line.name);
      if (!lines.length) throw new AppError(400, "Add at least one row to the report.");
      if (new Set(lines.map((line) => line.name.toLowerCase())).size !== lines.length) throw new AppError(400, "Two rows have the same name.");
      for (const line of lines) {
        checkRange(line.name, line.low, line.high);
        checkRange(line.name, line.femaleLow, line.femaleHigh);
      }
      await updateLabTest(clinic.id, testId, { report: { lines, checkedAt: new Date().toISOString(), checkedBy: staff.name } });
      return { ok: true as const };
    },

    async reportDesign(staff: StaffRecord) {
      return getLabReportDesign((await deps.labFor(staff)).id);
    },

    async saveReportDesign(staff: StaffRecord, input: LabReportDesign) {
      if (staff.role !== "owner") throw new AppError(403, "Only the owner changes the report design.");
      const clinic = await deps.labFor(staff);
      const design = cleanDesign(input);
      await saveLabReportDesign(clinic.id, design);
      return design;
    },

    /** A made-up patient's report in the design being edited, before it is saved. */
    async previewDesign(staff: StaffRecord, input: LabReportDesign) {
      const clinic = await deps.labFor(staff);
      const values: Record<string, string> = { Haemoglobin: "11.8", "Total WBC count": "7400", "RBC count": "4.6", "Platelet count": "2.6", "Haematocrit (PCV)": "41", "Glucose, fasting": "112" };
      const patient = { age: 45, gender: "male" };
      const now = new Date().toISOString();
      const section = (title: string, sample: string) => ({
        testId: null,
        title,
        sample,
        lines: defaultFormat(title).map((line) => ({ name: line.name, value: values[line.name] ?? "", unit: line.unit, ...rangeFor(line, patient), normal: line.normal, method: line.method ?? "Your method" })),
      });
      return render(
        clinic,
        { id: "SAMPLE", visitDate: now.slice(0, 10), patientName: "Sample Patient", patientAge: 45, patientGender: "male" } as Visit,
        { collectedAt: now, reportId: null } as LabVisit,
        filled([section("Complete blood count (CBC)", "Blood"), section("Fasting blood sugar", "Blood")]),
        cleanDesign(input),
      );
    },
  };
}

function cleanDesign(input: LabReportDesign): LabReportDesign {
  const accent = input.accent?.trim().toLowerCase() || null;
  if (accent) {
    if (!/^#[0-9a-f]{6}$/.test(accent)) throw new AppError(400, "Choose a colour.");
    const [r, g, b] = [1, 3, 5].map((index) => {
      const channel = parseInt(accent.slice(index, index + 2), 16) / 255;
      return channel <= 0.04045 ? channel / 12.92 : ((channel + 0.055) / 1.055) ** 2.4;
    });
    // White words sit on this colour, and it prints: a pale one cannot be read.
    if (r! * 0.2126 + g! * 0.7152 + b! * 0.0722 > 0.3) throw new AppError(400, "Choose a darker colour, so the white words on it can be read.");
  }
  return {
    accent,
    tagline: tidy(input.tagline, 80) || null,
    rangeBar: input.rangeBar !== false,
    showMethod: input.showMethod === true,
    headerLines: (input.headerLines ?? []).map((line) => tidy(line, 80)).filter(Boolean).slice(0, 2),
    footerNote: tidy(input.footerNote, 120) || null,
    signatories: (input.signatories ?? []).map((row) => ({ name: tidy(row.name, 60), role: tidy(row.role, 80) })).filter((row) => row.name || row.role).slice(0, 3),
  };
}
