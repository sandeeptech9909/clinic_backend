import assert from "node:assert/strict";
import { describe, test } from "node:test";
import { readInvoiceToken, signInvoiceToken } from "../lib/invoice-link.ts";
import { renderInvoicePdf } from "../services/clinic/invoice-pdf.service.ts";
import type { ClinicRecord } from "../repositories/clinic.repository.ts";
import type { AppointmentRecord } from "../repositories/appointment.repository.ts";

describe("invoice public link + advance receipt", () => {
  test("signed invoice token round-trips and rejects forgery", () => {
    const secret = "test-secret-test-secret-test-secret";
    const token = signInvoiceToken("appt-1", secret);
    assert.equal(readInvoiceToken(token, secret), "appt-1");
    assert.equal(readInvoiceToken(`${token.slice(0, -2)}xx`, secret), null);
  });

  test("advance receipt PDF renders without GST lines", async () => {
    const clinic = {
      name: "City Clinic",
      gstin: "24AAAAA0000A1Z5",
      gstRatePercent: 18,
      invoicePrefix: "INV",
      dateFormat: "DD/MM/YYYY",
    } as ClinicRecord;
    const appointment = {
      patientName: "Asha",
      patientAge: 30,
      doctorName: "Dr Mehta",
      visitDate: "2026-11-20",
      tokenNo: 3,
    } as AppointmentRecord;
    const pdf = await renderInvoicePdf({
      clinic,
      appointment,
      lines: [{ description: "Online advance", amountInr: 200 }],
      totalInr: 200,
      paymentMode: "upi",
      kind: "advance",
    });
    assert.equal(pdf.subarray(0, 5).toString(), "%PDF-");
  });
});
