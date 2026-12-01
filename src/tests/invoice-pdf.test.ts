import assert from "node:assert/strict";
import { describe, test } from "node:test";
import { renderInvoicePdf } from "../services/clinic/invoice-pdf.service.ts";
import type { ClinicRecord } from "../repositories/clinic.repository.ts";
import type { AppointmentRecord } from "../repositories/appointment.repository.ts";

describe("GST invoice PDF", () => {
  test("renders a tax invoice with GSTIN and CGST/SGST lines", async () => {
    const clinic = {
      name: "City Clinic",
      legalName: "City Clinic LLP",
      gstin: "24AAAAA0000A1Z5",
      invoicePrefix: "INV",
      gstRatePercent: 18,
      address: "Ashram Road, Ahmedabad",
      phone: "+919876543210",
      dateFormat: "DD/MM/YYYY",
    } as ClinicRecord;
    const appointment = {
      patientName: "Ravi Patel",
      patientAge: 34,
      doctorName: "Dr Mehta",
      visitDate: "2026-11-20",
      tokenNo: 12,
      paymentMode: "upi",
    } as AppointmentRecord;

    const pdf = await renderInvoicePdf({
      clinic,
      appointment,
      lines: [{ description: "Consultation fee", amountInr: 500 }],
      totalInr: 500,
      paymentMode: "upi",
    });
    assert.ok(pdf.subarray(0, 5).toString() === "%PDF-");
    assert.ok(pdf.length > 800);
  });

  test("renders a credit note against an invoice", async () => {
    const clinic = {
      name: "City Clinic",
      gstin: "24AAAAA0000A1Z5",
      invoicePrefix: "INV",
      gstRatePercent: 18,
      dateFormat: "DD/MM/YYYY",
    } as ClinicRecord;
    const appointment = {
      patientName: "Ravi Patel",
      patientAge: 34,
      doctorName: "Dr Mehta",
      visitDate: "2026-11-20",
      tokenNo: 12,
      paymentMode: "cash",
    } as AppointmentRecord;

    const pdf = await renderInvoicePdf({
      clinic,
      appointment,
      lines: [{ description: "Refund / cancellation", amountInr: 500 }],
      totalInr: 500,
      paymentMode: "cash",
      kind: "credit_note",
      documentNo: "INV-CN-2026-0001",
      relatesToDocumentNo: "INV-20261120-12",
    });
    assert.equal(pdf.subarray(0, 5).toString(), "%PDF-");
    assert.ok(pdf.length > 800);
  });
});
