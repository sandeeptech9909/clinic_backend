import { hasPermission } from "../../lib/permissions.ts";
import { PLAN_LIMITS, type StaffRecord, planLimitsFor } from "../../domain.ts";
import { clinicOf } from "../../lib/access.ts";
import { addDays, isValidIsoDate } from "../../lib/dates.ts";
import { AppError } from "../../lib/errors.ts";
import { writeAudit } from "../../repositories/audit.repository.ts";
import { findClinicById } from "../../repositories/clinic.repository.ts";
import { listDoctors } from "../../repositories/doctor.repository.ts";
import {
  findIdenticalRecentPayout,
  insertDoctorPayout,
  listDoctorPayouts,
  sumPaidOverlapping,
} from "../../repositories/doctor-payout.repository.ts";
import { periodTotals, visitsForExport } from "../../repositories/report.repository.ts";
import { listTaxDocuments } from "../../repositories/tax-document.repository.ts";
import { collection, mongoOptions } from "../../db/database.ts";

/** Longest range one export or summary covers. */
const MAX_RANGE_DAYS = 366;
/** Pro insights stay recent so Enterprise keeps the long-range / CSV edge. */
const PRO_MAX_RANGE_DAYS = 31;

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

async function ownerClinic(staff: StaffRecord) {
  // The owner, or a login the owner gave Reports to.
  if (staff.role !== "owner" && !((staff.role === "receptionist" || staff.role === "doctor") && hasPermission(staff, "reports"))) {
    throw new AppError(403, "Only the clinic owner can open reports");
  }
  const clinic = await findClinicById(clinicOf(staff));
  if (!clinic) throw new AppError(404, "Clinic not found");
  return clinic;
}

function checkRange(from: string, to: string, maxDays: number) {
  if (!isValidIsoDate(from) || !isValidIsoDate(to) || from > to) throw new AppError(400, "Choose a valid date range");
  if (addDays(from, maxDays) < to) {
    throw new AppError(400, maxDays <= PRO_MAX_RANGE_DAYS ? "Pro reports cover up to 31 days. Upgrade to Enterprise for longer ranges." : "Choose a range of one year or less");
  }
}

export function createReportService() {
  return {
    async summary(staff: StaffRecord, from: string, to: string) {
      const clinic = await ownerClinic(staff);
      const limits = planLimitsFor(clinic);
      if (!limits.allowReports) {
        throw new AppError(403, "Visit insights are part of the Pro and Enterprise plans.");
      }
      checkRange(from, to, limits.allowReportsCsv ? MAX_RANGE_DAYS : PRO_MAX_RANGE_DAYS);
      return periodTotals(clinic.id, from, to);
    },

    /** Every visit in the range as CSV, for the owner's own records or accountant. Audited. */
    async visitsCsv(staff: StaffRecord, from: string, to: string) {
      const clinic = await ownerClinic(staff);
      const limits = planLimitsFor(clinic);
      if (!limits.allowReportsCsv) {
        throw new AppError(403, "CSV export is part of the Enterprise plan.");
      }
      checkRange(from, to, MAX_RANGE_DAYS);
      const rows = await visitsForExport(clinic.id, from, to);
      await writeAudit({ clinicId: clinic.id, actor: staff.id, action: "export_visits", entity: "clinic", entityId: clinic.id });
      const header = COLUMNS.map(([, label]) => label).join(",");
      const body = rows.map((row) => COLUMNS.map(([key]) => cell(row[key])).join(","));
      return { filename: `${clinic.slug}-visits-${from}-to-${to}.csv`, csv: `﻿${[header, ...body].join("\r\n")}\r\n` };
    },

    /** GST invoice + credit note register for the accountant (GSTR-1 style summary). Enterprise. */
    async invoicesCsv(staff: StaffRecord, from: string, to: string) {
      const clinic = await ownerClinic(staff);
      const limits = planLimitsFor(clinic);
      if (!limits.allowReportsCsv) {
        throw new AppError(403, "GST invoice register export is part of the Enterprise plan.");
      }
      checkRange(from, to, MAX_RANGE_DAYS);
      const rows = await listTaxDocuments(clinic.id, from, to);
      await writeAudit({
        clinicId: clinic.id,
        actor: staff.id,
        action: "export_invoices",
        entity: "clinic",
        entityId: clinic.id,
      });
      const columns = [
        ["visitDate", "Date"],
        ["documentNo", "Document no"],
        ["kind", "Type"],
        ["relatesToDocumentNo", "Against invoice"],
        ["patientName", "Patient"],
        ["doctorName", "Doctor"],
        ["totalInr", "Total"],
        ["taxableInr", "Taxable"],
        ["cgstInr", "CGST"],
        ["sgstInr", "SGST"],
        ["gstRatePercent", "GST %"],
        ["gstin", "GSTIN"],
        ["paymentMode", "Payment mode"],
        ["voidedAt", "Voided at"],
      ] as const;
      const header = columns.map(([, label]) => label).join(",");
      const body = rows.map((row) =>
        columns
          .map(([key]) => {
            const value =
              key === "kind"
                ? row.kind === "credit_note"
                  ? "Credit note"
                  : row.kind === "tax_invoice"
                    ? "Tax invoice"
                    : "Receipt"
                : row[key];
            return cell(value);
          })
          .join(","),
      );
      return {
        filename: `${clinic.slug}-gst-register-${from}-to-${to}.csv`,
        csv: `﻿${[header, ...body].join("\r\n")}\r\n`,
      };
    },

    /** Enterprise: doctor (or lab counter) share of collected fees for a period + payout history. */
    async doctorPayouts(staff: StaffRecord, from: string, to: string) {
      const clinic = await ownerClinic(staff);
      const limits = planLimitsFor(clinic);
      if (!limits.allowReportsCsv) {
        throw new AppError(403, "Doctor payout ledger is part of the Enterprise plan.");
      }
      checkRange(from, to, MAX_RANGE_DAYS);
      const isLab = clinic.kind === "lab";
      // Labs settle visit/home counters; OPD clinics settle real doctors only.
      const doctors = (await listDoctors(clinic.id)).filter((row) => (isLab ? Boolean(row.labCounter) : !row.labCounter));
      const collectedByDoctor = await collectedByDoctorId(clinic.id, from, to);
      const doctorsOut = [];
      for (const doctor of doctors) {
        const grossInr = collectedByDoctor.get(doctor.id) ?? 0;
        const shareConfigured = doctor.payoutSharePercent != null;
        const sharePercent = shareConfigured ? doctor.payoutSharePercent! : null;
        const doctorShareInr = shareConfigured ? Math.round((grossInr * sharePercent!) / 100) : 0;
        const alreadyPaidInr = await sumPaidOverlapping(clinic.id, doctor.id, from, to);
        doctorsOut.push({
          doctorId: doctor.id,
          doctorName: doctor.name,
          sharePercent,
          grossInr,
          doctorShareInr,
          alreadyPaidInr: shareConfigured ? alreadyPaidInr : 0,
          balanceInr: shareConfigured ? Math.max(0, doctorShareInr - alreadyPaidInr) : 0,
          shareConfigured,
        });
      }
      doctorsOut.sort((a, b) => b.balanceInr - a.balanceInr || b.grossInr - a.grossInr);
      const history = await listDoctorPayouts(clinic.id, { fromDate: from, toDate: to });
      const historyNamed = history.map((row) => ({
        ...row,
        doctorName: doctors.find((d) => d.id === row.doctorId)?.name ?? (isLab ? "Counter" : "Doctor"),
      }));
      const configured = doctorsOut.filter((row) => row.shareConfigured);
      return {
        from,
        to,
        kind: clinic.kind,
        doctors: doctorsOut,
        history: historyNamed,
        totals: {
          grossInr: doctorsOut.reduce((sum, row) => sum + row.grossInr, 0),
          doctorShareInr: configured.reduce((sum, row) => sum + row.doctorShareInr, 0),
          alreadyPaidInr: configured.reduce((sum, row) => sum + row.alreadyPaidInr, 0),
          balanceInr: configured.reduce((sum, row) => sum + row.balanceInr, 0),
        },
      };
    },

    async markDoctorPayoutPaid(
      staff: StaffRecord,
      input: {
        doctorId: string;
        from: string;
        to: string;
        amountInr?: number | null;
        note?: string | null;
      },
    ) {
      const clinic = await ownerClinic(staff);
      const limits = planLimitsFor(clinic);
      if (!limits.allowReportsCsv) {
        throw new AppError(403, "Doctor payout ledger is part of the Enterprise plan.");
      }
      checkRange(input.from, input.to, MAX_RANGE_DAYS);
      const isLab = clinic.kind === "lab";
      const doctor = (await listDoctors(clinic.id)).find((row) => row.id === input.doctorId);
      if (!doctor) throw new AppError(404, isLab ? "Counter not found" : "Doctor not found");
      if (isLab ? !doctor.labCounter : doctor.labCounter) {
        throw new AppError(404, isLab ? "Counter not found" : "Doctor not found");
      }
      if (doctor.payoutSharePercent == null) {
        throw new AppError(
          409,
          isLab
            ? "Set this counter's payout share % in Counters first."
            : "Set this doctor's payout share % in Doctors first.",
        );
      }
      const collectedByDoctor = await collectedByDoctorId(clinic.id, input.from, input.to);
      const grossInr = collectedByDoctor.get(doctor.id) ?? 0;
      const sharePercent = doctor.payoutSharePercent;
      const doctorShareInr = Math.round((grossInr * sharePercent) / 100);
      // Re-read paid total immediately before insert so a double-click race is less likely to overpay.
      const alreadyPaidInr = await sumPaidOverlapping(clinic.id, doctor.id, input.from, input.to);
      const balance = Math.max(0, doctorShareInr - alreadyPaidInr);
      const amount =
        input.amountInr == null || input.amountInr === undefined
          ? balance
          : Math.round(Number(input.amountInr));
      if (!Number.isFinite(amount) || amount <= 0) throw new AppError(400, "Enter a payout amount greater than 0.");
      if (amount > balance + 0.001) {
        throw new AppError(409, `Only ₹${balance.toLocaleString("en-IN")} is still due for this period.`);
      }
      const identical = await findIdenticalRecentPayout(clinic.id, doctor.id, input.from, input.to, amount);
      if (identical) return { ok: true as const, payout: identical };
      const row = await insertDoctorPayout({
        clinicId: clinic.id,
        doctorId: doctor.id,
        fromDate: input.from,
        toDate: input.to,
        grossInr,
        sharePercent,
        doctorShareInr,
        amountPaidInr: amount,
        note: input.note,
        paidBy: staff.id,
      });
      await writeAudit({
        clinicId: clinic.id,
        actor: staff.id,
        action: "doctor_payout_paid",
        entity: "doctor",
        entityId: doctor.id,
      });
      return { ok: true as const, payout: row };
    },
  };
}

/** Collected fees by doctor id for a period (paid visits only). */
async function collectedByDoctorId(clinicId: string, fromDate: string, toDate: string) {
  const rows = await collection<{
    doctorId: string;
    consultationFee?: number | null;
    paymentStatus?: string | null;
    rescheduledToDate?: string | null;
  }>("appointments")
    .find(
      {
        clinicId,
        visitDate: { $gte: fromDate, $lte: toDate },
        paymentStatus: "paid",
        deletedAt: null,
      },
      mongoOptions(),
    )
    .toArray();
  const map = new Map<string, number>();
  for (const row of rows) {
    if (row.rescheduledToDate) continue;
    const fee = row.consultationFee ?? 0;
    if (fee <= 0) continue;
    map.set(row.doctorId, (map.get(row.doctorId) ?? 0) + fee);
  }
  return map;
}
