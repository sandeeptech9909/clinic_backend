import { randomUUID } from "node:crypto";
import { collection, mongoOptions } from "../db/database.ts";

export type TaxDocumentKind = "tax_invoice" | "receipt" | "credit_note";

export type TaxDocumentLine = { description: string; amountInr: number };

export type TaxDocumentRecord = {
  id: string;
  clinicId: string;
  appointmentId: string;
  kind: TaxDocumentKind;
  documentNo: string;
  relatesToDocumentNo: string | null;
  visitDate: string;
  issuedAt: string;
  patientName: string;
  doctorName: string;
  lines: TaxDocumentLine[];
  totalInr: number;
  taxableInr: number;
  cgstInr: number;
  sgstInr: number;
  gstRatePercent: number;
  gstin: string | null;
  paymentMode: string | null;
  voidedAt: string | null;
};

type TaxDocumentDoc = {
  _id: string;
  clinicId: string;
  appointmentId: string;
  kind: TaxDocumentKind;
  documentNo: string;
  relatesToDocumentNo?: string | null;
  visitDate: string;
  issuedAt: string;
  patientName: string;
  doctorName: string;
  lines: TaxDocumentLine[];
  totalInr: number;
  taxableInr?: number;
  cgstInr?: number;
  sgstInr?: number;
  gstRatePercent?: number;
  gstin?: string | null;
  paymentMode?: string | null;
  voidedAt?: string | null;
};

function map(row: TaxDocumentDoc): TaxDocumentRecord {
  return {
    id: row._id,
    clinicId: row.clinicId,
    appointmentId: row.appointmentId,
    kind: row.kind,
    documentNo: row.documentNo,
    relatesToDocumentNo: row.relatesToDocumentNo ?? null,
    visitDate: row.visitDate,
    issuedAt: row.issuedAt,
    patientName: row.patientName,
    doctorName: row.doctorName,
    lines: Array.isArray(row.lines) ? row.lines : [],
    totalInr: row.totalInr ?? 0,
    taxableInr: row.taxableInr ?? row.totalInr ?? 0,
    cgstInr: row.cgstInr ?? 0,
    sgstInr: row.sgstInr ?? 0,
    gstRatePercent: row.gstRatePercent ?? 0,
    gstin: row.gstin ?? null,
    paymentMode: row.paymentMode ?? null,
    voidedAt: row.voidedAt ?? null,
  };
}

/** Tax-inclusive total → taxable / CGST / SGST (same split as invoice PDF). */
export function splitGst(totalInr: number, rate: number) {
  if (!(rate > 0) || totalInr <= 0) {
    return { taxableInr: totalInr, cgstInr: 0, sgstInr: 0 };
  }
  const taxableInr = Math.round((totalInr / (1 + rate / 100)) * 100) / 100;
  const gstAmount = Math.round((totalInr - taxableInr) * 100) / 100;
  const cgstInr = Math.round((gstAmount / 2) * 100) / 100;
  const sgstInr = Math.round((gstAmount - cgstInr) * 100) / 100;
  return { taxableInr, cgstInr, sgstInr };
}

export function deriveInvoiceNo(prefix: string | null | undefined, visitDate: string, tokenNo: number) {
  const clean = (prefix?.trim() || "INV").replace(/[^A-Za-z0-9-]/g, "").slice(0, 12) || "INV";
  return `${clean}-${visitDate.replaceAll("-", "")}-${tokenNo}`;
}

/** Upsert the visit's tax invoice / receipt snapshot (stable documentNo). */
export async function ensureSaleDocument(input: {
  clinicId: string;
  appointmentId: string;
  documentNo: string;
  kind: "tax_invoice" | "receipt";
  visitDate: string;
  patientName: string;
  doctorName: string;
  lines: TaxDocumentLine[];
  totalInr: number;
  gstRatePercent: number;
  gstin: string | null;
  paymentMode: string | null;
}) {
  const existing = await collection<TaxDocumentDoc>("tax_documents").findOne(
    { clinicId: input.clinicId, appointmentId: input.appointmentId, kind: { $in: ["tax_invoice", "receipt"] } },
    mongoOptions(),
  );
  const rate = input.gstin && input.kind === "tax_invoice" ? input.gstRatePercent : 0;
  const split = splitGst(input.totalInr, rate);
  const id = existing?._id ?? randomUUID();
  // Keep first issue time; refresh lines/totals if the desk corrected the bill after pay.
  const issuedAt = existing?.issuedAt ?? new Date().toISOString();
  await collection<TaxDocumentDoc>("tax_documents").updateOne(
    { _id: id },
    {
      $set: {
        clinicId: input.clinicId,
        appointmentId: input.appointmentId,
        kind: input.kind,
        documentNo: existing?.documentNo || input.documentNo,
        relatesToDocumentNo: null,
        visitDate: input.visitDate,
        issuedAt,
        patientName: input.patientName,
        doctorName: input.doctorName,
        lines: input.lines,
        totalInr: input.totalInr,
        ...split,
        gstRatePercent: rate,
        gstin: input.gstin,
        paymentMode: input.paymentMode,
        voidedAt: null,
      },
    },
    { upsert: true, ...mongoOptions() },
  );
  const row = await collection<TaxDocumentDoc>("tax_documents").findOne({ _id: id }, mongoOptions());
  return row ? map(row) : null;
}

export async function findSaleDocument(clinicId: string, appointmentId: string) {
  const row = await collection<TaxDocumentDoc>("tax_documents").findOne(
    { clinicId, appointmentId, kind: { $in: ["tax_invoice", "receipt"] }, voidedAt: null },
    mongoOptions(),
  );
  return row ? map(row) : null;
}

export async function findCreditNote(clinicId: string, appointmentId: string) {
  const row = await collection<TaxDocumentDoc>("tax_documents").findOne(
    { clinicId, appointmentId, kind: "credit_note", voidedAt: null },
    mongoOptions(),
  );
  return row ? map(row) : null;
}

export async function findTaxDocumentById(clinicId: string, id: string) {
  const row = await collection<TaxDocumentDoc>("tax_documents").findOne({ _id: id, clinicId }, mongoOptions());
  return row ? map(row) : null;
}

/** Issue (or return existing) credit note for a refunded visit. */
export async function ensureCreditNote(input: {
  clinicId: string;
  appointmentId: string;
  documentNo: string;
  relatesToDocumentNo: string | null;
  visitDate: string;
  patientName: string;
  doctorName: string;
  lines: TaxDocumentLine[];
  totalInr: number;
  gstRatePercent: number;
  gstin: string | null;
  paymentMode: string | null;
  reason?: string | null;
}) {
  const existing = await findCreditNote(input.clinicId, input.appointmentId);
  if (existing) return existing;

  const rate = input.gstin && input.gstRatePercent > 0 ? input.gstRatePercent : 0;
  const split = splitGst(Math.abs(input.totalInr), rate);
  const id = randomUUID();
  const lines =
    input.reason?.trim() && input.lines.length === 1
      ? [{ description: `${input.lines[0]!.description} (${input.reason.trim().slice(0, 80)})`, amountInr: -Math.abs(input.lines[0]!.amountInr) }]
      : input.lines.map((line) => ({ ...line, amountInr: -Math.abs(line.amountInr) }));
  await collection<TaxDocumentDoc>("tax_documents").insertOne(
    {
      _id: id,
      clinicId: input.clinicId,
      appointmentId: input.appointmentId,
      kind: "credit_note",
      documentNo: input.documentNo,
      relatesToDocumentNo: input.relatesToDocumentNo,
      visitDate: input.visitDate,
      issuedAt: new Date().toISOString(),
      patientName: input.patientName,
      doctorName: input.doctorName,
      lines,
      totalInr: -Math.abs(input.totalInr),
      taxableInr: -split.taxableInr,
      cgstInr: -split.cgstInr,
      sgstInr: -split.sgstInr,
      gstRatePercent: rate,
      gstin: input.gstin,
      paymentMode: input.paymentMode,
      voidedAt: null,
    },
    mongoOptions(),
  );
  return findTaxDocumentById(input.clinicId, id);
}

export async function voidCreditNote(clinicId: string, appointmentId: string) {
  await collection<TaxDocumentDoc>("tax_documents").updateOne(
    { clinicId, appointmentId, kind: "credit_note", voidedAt: null },
    { $set: { voidedAt: new Date().toISOString() } },
    mongoOptions(),
  );
}

export async function listTaxDocuments(clinicId: string, fromDate: string, toDate: string) {
  const rows = await collection<TaxDocumentDoc>("tax_documents")
    .find(
      {
        clinicId,
        visitDate: { $gte: fromDate, $lte: toDate },
        kind: { $in: ["tax_invoice", "receipt", "credit_note"] },
      },
      { ...mongoOptions(), sort: { visitDate: 1, issuedAt: 1 } },
    )
    .toArray();
  return rows.map(map);
}

/** Next credit-note serial for this clinic (fiscal-style CN-YYYY-####). */
export async function nextCreditNoteSeq(clinicId: string) {
  const clinics = collection<{ _id: string; creditNoteSeq?: number }>("clinics");
  const result = await clinics.findOneAndUpdate(
    { _id: clinicId },
    { $inc: { creditNoteSeq: 1 } },
    { ...mongoOptions(), returnDocument: "after", upsert: false },
  );
  const seq = result?.creditNoteSeq ?? 1;
  return seq;
}

export function formatCreditNoteNo(prefix: string | null | undefined, year: string, seq: number) {
  const clean = (prefix?.trim() || "INV").replace(/[^A-Za-z0-9-]/g, "").slice(0, 12) || "INV";
  return `${clean}-CN-${year}-${String(seq).padStart(4, "0")}`;
}
