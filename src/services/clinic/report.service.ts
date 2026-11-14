import { PLAN_LIMITS, type StaffRecord } from "../../domain.ts";
import { clinicOf } from "../../lib/access.ts";
import { addDays, isValidIsoDate } from "../../lib/dates.ts";
import { AppError } from "../../lib/errors.ts";
import { writeAudit } from "../../repositories/audit.repository.ts";
import { findClinicById } from "../../repositories/clinic.repository.ts";
import { periodTotals, visitsForExport } from "../../repositories/report.repository.ts";

/** Longest range one export or summary covers. */
const MAX_RANGE_DAYS = 366;

const COLUMNS = [
  ["date", "Date"],
  ["token", "Token"],
  ["patient", "Patient"],
  ["phone", "Phone"],
  ["doctor", "Doctor"],
  ["status", "Status"],
  ["bookedVia", "Booked via"],
  ["fee", "Fee"],
  ["payment", "Payment"],
  ["paymentMode", "Payment mode"],
  ["arrivedAt", "Arrived at"],
  ["startedAt", "Started at"],
  ["completedAt", "Completed at"],
] as const;

/** A CSV cell. A leading = + - @ is neutralised so spreadsheets never run it as a formula. */
function cell(value: unknown) {
  let text = value === null || value === undefined ? "" : String(value);
  if (/^[=+\-@\t\r]/.test(text)) text = `'${text}`;
  return /[",\n\r]/.test(text) ? `"${text.replace(/"/g, '""')}"` : text;
}

async function enterpriseOwnerClinic(staff: StaffRecord) {
  if (staff.role !== "owner") throw new AppError(403, "Only the clinic owner can open reports");
  const clinic = await findClinicById(clinicOf(staff));
  if (!clinic) throw new AppError(404, "Clinic not found");
  if (!PLAN_LIMITS[clinic.plan || "starter"].allowReports) {
    throw new AppError(403, "Reports and exports are part of the Enterprise plan.");
  }
  return clinic;
}

function checkRange(from: string, to: string) {
  if (!isValidIsoDate(from) || !isValidIsoDate(to) || from > to) throw new AppError(400, "Choose a valid date range");
  if (addDays(from, MAX_RANGE_DAYS) < to) throw new AppError(400, "Choose a range of one year or less");
}

export function createReportService() {
  return {
    async summary(staff: StaffRecord, from: string, to: string) {
      checkRange(from, to);
      const clinic = await enterpriseOwnerClinic(staff);
      return periodTotals(clinic.id, from, to);
    },

    /** Every visit in the range as CSV, for the owner's own records or accountant. Audited. */
    async visitsCsv(staff: StaffRecord, from: string, to: string) {
      checkRange(from, to);
      const clinic = await enterpriseOwnerClinic(staff);
      const rows = await visitsForExport(clinic.id, from, to);
      await writeAudit({ clinicId: clinic.id, actor: staff.id, action: "export_visits", entity: "clinic", entityId: clinic.id });
      const header = COLUMNS.map(([, label]) => label).join(",");
      const body = rows.map((row) => COLUMNS.map(([key]) => cell(row[key])).join(","));
      return { filename: `${clinic.slug}-visits-${from}-to-${to}.csv`, csv: `﻿${[header, ...body].join("\r\n")}\r\n` };
    },
  };
}
