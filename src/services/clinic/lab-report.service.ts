import type { StaffRecord } from "../../domain.ts";
import { clinicOf } from "../../lib/access.ts";
import { MAX_AI_PDF_PAGES, aiStatus, pdfPageCount, recordAiUsage, refundAiCredits, spendAiCredits } from "../../lib/ai/access.ts";
import { claudeJson } from "../../lib/ai/claude.ts";
import { AppError } from "../../lib/errors.ts";
import { writeAudit } from "../../repositories/audit.repository.ts";
import { findClinicById } from "../../repositories/clinic.repository.ts";
import { deleteLabReport, findLabReport, insertLabReport, listLabReports, saveLabReading, type LabValue } from "../../repositories/lab-report.repository.ts";
import { findPatient } from "../../repositories/patient.repository.ts";
import { recordPatientView } from "./patient-privacy.service.ts";

export const LAB_FILE_TYPES = ["application/pdf", "image/jpeg", "image/png", "image/webp"] as const;
export const MAX_LAB_FILE_BYTES = 5 * 1024 * 1024;
const MAX_VALUES = 80;

const SYSTEM = `You read Indian lab reports (blood, urine, thyroid, lipid, kidney, liver, sugar and similar tests) for a clinic's records.
Copy every test result you can read exactly as printed: the test name, the result value, its unit, and the reference range. Set flag to high or low when the report marks it or the value is outside the printed range, normal when it is inside, and unknown when there is no range. Also give the report or sample date as YYYY-MM-DD if printed, and the lab name.
Do not interpret, diagnose or add any result that is not printed. If the page is not a lab report, return no results.`;

const SCHEMA = {
  type: "object",
  properties: {
    reportDate: { type: "string" },
    labName: { type: "string" },
    results: {
      type: "array",
      items: {
        type: "object",
        properties: {
          test: { type: "string" },
          value: { type: "string" },
          unit: { type: "string" },
          range: { type: "string" },
          flag: { type: "string", enum: ["high", "low", "normal", "unknown"] },
        },
        required: ["test", "value", "unit", "range", "flag"],
        additionalProperties: false,
      },
    },
  },
  required: ["reportDate", "labName", "results"],
  additionalProperties: false,
};

function assertClinicStaff(staff: StaffRecord) {
  if (staff.role !== "owner" && staff.role !== "receptionist" && staff.role !== "doctor") throw new AppError(403, "Sign in to the clinic desk to do that");
  return clinicOf(staff);
}

/**
 * Lab reports on a patient's file. Anyone at the desk can add one; with the AI add-on on, it is
 * read into values (high and low marked) that the doctor sees in the patient summary. The AI only
 * copies what is printed, and the original file is always one tap away.
 */
const tooLong = (mimeType: string, data: Buffer) => mimeType === "application/pdf" && pdfPageCount(data) > MAX_AI_PDF_PAGES.reportRead;

export function createLabReportService() {
  async function read(clinicId: string, reportId: string) {
    const clinic = await findClinicById(clinicId);
    if (!clinic || !aiStatus(clinic.ai).ready) return null;
    const found = await findLabReport(clinicId, reportId);
    if (!found) return null;
    if (tooLong(found.report.mimeType, found.data)) return null;
    if (!(await spendAiCredits(clinicId, "reportRead"))) return null;
    const data = found.data.toString("base64");
    const block =
      found.report.mimeType === "application/pdf"
        ? { type: "document" as const, source: { type: "base64" as const, media_type: "application/pdf" as const, data } }
        : { type: "image" as const, source: { type: "base64" as const, media_type: found.report.mimeType as "image/jpeg" | "image/png" | "image/webp", data } };
    try {
      const result = await claudeJson({ system: SYSTEM, user: [block, { type: "text", text: "Read this lab report." }], schema: SCHEMA, maxTokens: 6000, job: "report" });
      const payload = result.data as { reportDate?: string; labName?: string; results?: LabValue[] };
      const results = (payload.results ?? [])
        .filter((row) => row && typeof row.test === "string" && row.test.trim() && typeof row.value === "string" && row.value.trim())
        .slice(0, MAX_VALUES)
        .map((row) => ({
          test: row.test.trim().slice(0, 80),
          value: row.value.trim().slice(0, 40),
          unit: row.unit?.trim().slice(0, 20) || null,
          range: row.range?.trim().slice(0, 60) || null,
          flag: (["high", "low", "normal"] as const).find((flag) => flag === row.flag) ?? ("unknown" as const),
        }));
      const reportDate = /^\d{4}-\d{2}-\d{2}$/.test(payload.reportDate ?? "") ? payload.reportDate! : null;
      const reading = { status: "read" as const, reportDate, labName: payload.labName?.trim().slice(0, 80) || null, results };
      await saveLabReading(clinicId, reportId, reading);
      await recordAiUsage({ clinicId, feature: "reportRead", outcome: results.length ? "read" : "no_values", inputTokens: result.inputTokens, outputTokens: result.outputTokens, model: result.model, costUsd: result.costUsd });
      return { ...found.report, ...reading };
    } catch {
      await refundAiCredits(clinicId, "reportRead");
      await recordAiUsage({ clinicId, feature: "reportRead", outcome: "error", refunded: true });
      await saveLabReading(clinicId, reportId, { status: "failed", reportDate: null, labName: null, results: [] });
      return null;
    }
  }

  return {
    async list(staff: StaffRecord, patientId: string) {
      const clinicId = assertClinicStaff(staff);
      if (!(await findPatient(clinicId, patientId))) throw new AppError(404, "Patient not found");
      const clinic = await findClinicById(clinicId);
      return { aiReady: Boolean(clinic && aiStatus(clinic.ai).ready), reports: await listLabReports(clinicId, patientId) };
    },

    async upload(staff: StaffRecord, patientId: string, input: { fileName: string; mimeType: string; dataBase64: string }) {
      const clinicId = assertClinicStaff(staff);
      if (!(await findPatient(clinicId, patientId))) throw new AppError(404, "Patient not found");
      if (!(LAB_FILE_TYPES as readonly string[]).includes(input.mimeType)) throw new AppError(400, "Upload a PDF or a photo (JPG, PNG or WebP)");
      const data = Buffer.from(input.dataBase64, "base64");
      if (data.length === 0) throw new AppError(400, "The file is empty");
      if (data.length > MAX_LAB_FILE_BYTES) throw new AppError(400, "The file is larger than 5 MB");
      const report = await insertLabReport({
        clinicId,
        patientId,
        fileName: input.fileName.replace(/[^\w .()-]/g, "").slice(0, 80) || "report",
        mimeType: input.mimeType,
        size: data.length,
        uploadedAt: new Date().toISOString(),
        uploadedBy: staff.name,
        data,
      });
      await writeAudit({ clinicId, actor: staff.id, action: "lab_report_added", entity: "patient", entityId: patientId });
      // Read at once when the AI add-on is on; otherwise it waits on the file until it is.
      return (await read(clinicId, report.id)) ?? report;
    },

    async readAgain(staff: StaffRecord, patientId: string, reportId: string) {
      const clinicId = assertClinicStaff(staff);
      const clinic = await findClinicById(clinicId);
      if (!clinic || !aiStatus(clinic.ai).ready) throw new AppError(402, "Turn on the AI assistant (Settings) to read reports.");
      const found = await findLabReport(clinicId, reportId);
      if (!found || found.report.patientId !== patientId) throw new AppError(404, "Report not found");
      if (tooLong(found.report.mimeType, found.data)) throw new AppError(400, `AI reads reports of up to ${MAX_AI_PDF_PAGES.reportRead} pages. The file is kept; open it to see the values.`);
      const done = await read(clinicId, reportId);
      if (!done) throw new AppError(502, "The report could not be read. Try again, or open the file.");
      return done;
    },

    async file(staff: StaffRecord, patientId: string, reportId: string) {
      const clinicId = assertClinicStaff(staff);
      const found = await findLabReport(clinicId, reportId);
      if (!found || found.report.patientId !== patientId) throw new AppError(404, "Report not found");
      await recordPatientView(staff, patientId);
      return { mimeType: found.report.mimeType, fileName: found.report.fileName, data: found.data };
    },

    async remove(staff: StaffRecord, patientId: string, reportId: string) {
      const clinicId = assertClinicStaff(staff);
      if (staff.role === "doctor") throw new AppError(403, "The owner or reception removes reports");
      const found = await findLabReport(clinicId, reportId);
      if (!found || found.report.patientId !== patientId) throw new AppError(404, "Report not found");
      await deleteLabReport(clinicId, reportId);
      await writeAudit({ clinicId, actor: staff.id, action: "lab_report_removed", entity: "patient", entityId: patientId });
      return { ok: true as const };
    },
  };
}
