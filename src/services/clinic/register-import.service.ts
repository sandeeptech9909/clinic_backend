import type { StaffRecord } from "../../domain.ts";
import { clinicOf } from "../../lib/access.ts";
import { MAX_AI_PDF_PAGES, aiStatus, pdfPageCount, recordAiUsage, refundAiCredits, spendAiCredits } from "../../lib/ai/access.ts";
import { claudeJson } from "../../lib/ai/claude.ts";
import { AppError } from "../../lib/errors.ts";
import { toE164 } from "../../lib/phone.ts";
import { writeAudit } from "../../repositories/audit.repository.ts";
import { findClinicById } from "../../repositories/clinic.repository.ts";
import { findPatientsByPhone } from "../../repositories/patient.repository.ts";

export const REGISTER_FILE_TYPES = ["application/pdf", "image/jpeg", "image/png", "image/webp"] as const;
export const MAX_REGISTER_FILE_BYTES = 5 * 1024 * 1024;
export const MAX_IMPORT_ROWS = 100;

const SYSTEM = `You copy patient entries from a photo or scan of a clinic's paper register in India. Pages may be handwritten, in English, Hindi or Gujarati, with columns such as serial number, date, name, age, sex, mobile number, address, complaint or fee.
Return one row per patient entry, top to bottom, copying only what is written:
- name: the patient's name in English letters (transliterate Hindi or Gujarati names)
- phone: the mobile number digits as written, or "" if none
- age: the age in years as digits, or "" if none
- gender: male, female, other or unknown (M/F, पु/स्त्री, Mr/Mrs/Smt/Kumari hints)
- lastVisit: the visit date for that row as YYYY-MM-DD, or "" if none or unclear
- note: the complaint or remark on that row in a few words, or ""
- unsure: true when the handwriting of the name or the number is hard to read
Do not guess digits you cannot read; leave them out and mark unsure. Skip headings, totals and blank lines.`;

const SCHEMA = {
  type: "object",
  properties: {
    rows: {
      type: "array",
      items: {
        type: "object",
        properties: {
          name: { type: "string" },
          phone: { type: "string" },
          age: { type: "string" },
          gender: { type: "string", enum: ["male", "female", "other", "unknown"] },
          lastVisit: { type: "string" },
          note: { type: "string" },
          unsure: { type: "boolean" },
        },
        required: ["name", "phone", "age", "gender", "lastVisit", "note", "unsure"],
        additionalProperties: false,
      },
    },
  },
  required: ["rows"],
  additionalProperties: false,
};

type CreatePatient = (
  staff: StaffRecord,
  input: { name: string; phone: string; age?: number | null; gender?: "male" | "female" | "other" | null; guardianName?: string | null },
) => Promise<{ id: string; name: string; existing?: boolean }>;

function assertDesk(staff: StaffRecord) {
  if (staff.role !== "owner" && staff.role !== "receptionist") throw new AppError(403, "The owner or reception imports patients");
  return clinicOf(staff);
}

/**
 * Old paper registers into the patient list (beta, AI add-on). A page is read into rows for the
 * desk to check and correct; nothing is saved until they choose the rows and add them, through the
 * same checks as adding a patient by hand. The photo is never stored.
 */
export function createRegisterImportService(createPatient: CreatePatient) {
  return {
    async read(staff: StaffRecord, input: { mimeType: string; dataBase64: string }) {
      const clinicId = assertDesk(staff);
      const clinic = await findClinicById(clinicId);
      if (!clinic || !aiStatus(clinic.ai).ready) throw new AppError(402, "Importing from paper needs the AI assistant (Settings → AI assistant).");
      if (!(REGISTER_FILE_TYPES as readonly string[]).includes(input.mimeType)) throw new AppError(400, "Upload a photo (JPG, PNG or WebP) or a PDF of the page");
      const data = Buffer.from(input.dataBase64, "base64");
      if (!data.length) throw new AppError(400, "The file is empty");
      if (data.length > MAX_REGISTER_FILE_BYTES) throw new AppError(400, "The file is larger than 5 MB");
      if (input.mimeType === "application/pdf" && pdfPageCount(data) > MAX_AI_PDF_PAGES.registerScan)
        throw new AppError(400, `Upload up to ${MAX_AI_PDF_PAGES.registerScan} register pages at a time.`);
      if (!(await spendAiCredits(clinicId, "registerScan"))) throw new AppError(402, "Not enough AI credits to read a page.");
      const base64 = data.toString("base64");
      const block =
        input.mimeType === "application/pdf"
          ? { type: "document" as const, source: { type: "base64" as const, media_type: "application/pdf" as const, data: base64 } }
          : { type: "image" as const, source: { type: "base64" as const, media_type: input.mimeType as "image/jpeg" | "image/png" | "image/webp", data: base64 } };
      let raw: Array<{ name: string; phone: string; age: string; gender: string; lastVisit: string; note: string; unsure: boolean }>;
      try {
        const result = await claudeJson({ system: SYSTEM, user: [block, { type: "text", text: "Copy the patient entries on this register page." }], schema: SCHEMA, maxTokens: 8000 });
        raw = ((result.data as { rows?: typeof raw }).rows ?? []).slice(0, MAX_IMPORT_ROWS);
        await recordAiUsage({ clinicId, feature: "registerScan", outcome: raw.length ? "read" : "no_rows", inputTokens: result.inputTokens, outputTokens: result.outputTokens, model: result.model, costUsd: result.costUsd });
      } catch {
        await refundAiCredits(clinicId, "registerScan");
        await recordAiUsage({ clinicId, feature: "registerScan", outcome: "error", refunded: true });
        throw new AppError(502, "The page could not be read. Try a clearer photo, taken straight on and in good light.");
      }

      const rows = [];
      for (const [index, row] of raw.entries()) {
        const name = (row.name ?? "").replace(/\s+/g, " ").trim().slice(0, 120);
        const digits = (row.phone ?? "").replace(/\D/g, "");
        let phone: string | null = null;
        try {
          phone = digits.length >= 10 ? toE164(digits.slice(-10), "IN") : null;
        } catch {
          phone = null;
        }
        const age = /^\d{1,3}$/.test((row.age ?? "").trim()) ? Math.min(120, Number(row.age)) : null;
        const gender = row.gender === "male" || row.gender === "female" || row.gender === "other" ? row.gender : null;
        const issues: string[] = [];
        if (name.length < 2) issues.push("Name missing");
        if (!phone) issues.push(digits ? "Mobile number looks wrong" : "No mobile number");
        if (row.unsure) issues.push("Hard to read: please check");
        if (age != null && age < 18) issues.push("Under 18: add a guardian name");
        const known = phone ? await findPatientsByPhone(clinicId, phone) : [];
        const same = known.find((patient) => patient.name.trim().toLowerCase() === name.toLowerCase());
        rows.push({
          index,
          name,
          phone: phone ?? digits,
          phoneValid: Boolean(phone),
          age,
          gender,
          lastVisit: /^\d{4}-\d{2}-\d{2}$/.test(row.lastVisit ?? "") ? row.lastVisit : null,
          note: (row.note ?? "").trim().slice(0, 120) || null,
          // Already on file with this name and number: adding it again only refreshes details.
          existing: same ? { id: same.id, name: same.name } : null,
          issues,
        });
      }
      await writeAudit({ clinicId, actor: staff.id, action: "register_page_read", entity: "clinic", entityId: clinicId });
      return { rows };
    },

    /** Adds the rows the desk checked, one by one, with the usual patient checks. */
    async save(staff: StaffRecord, rows: Array<{ name: string; phone: string; age?: number | null; gender?: "male" | "female" | "other" | null; guardianName?: string | null }>) {
      const clinicId = assertDesk(staff);
      if (rows.length === 0) throw new AppError(400, "Choose at least one row");
      if (rows.length > MAX_IMPORT_ROWS) throw new AppError(400, `Add ${MAX_IMPORT_ROWS} rows or fewer at a time`);
      let created = 0;
      let existing = 0;
      const failed: Array<{ index: number; name: string; error: string }> = [];
      for (const [index, row] of rows.entries()) {
        try {
          const result = await createPatient(staff, { name: row.name, phone: row.phone, age: row.age ?? null, gender: row.gender ?? null, guardianName: row.guardianName ?? null });
          if (result.existing) existing += 1;
          else created += 1;
        } catch (error) {
          failed.push({ index, name: row.name, error: error instanceof AppError ? error.message : "Could not add" });
        }
      }
      await writeAudit({ clinicId, actor: staff.id, action: "register_import", entity: "clinic", entityId: clinicId });
      return { ok: true as const, created, existing, failed };
    },
  };
}
