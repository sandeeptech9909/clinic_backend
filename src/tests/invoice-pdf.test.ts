import assert from "node:assert/strict";
import { describe, test } from "node:test";
import { renderInvoicePdf } from "../services/clinic/invoice-pdf.service.ts";
import { rupeesInWords } from "../lib/rupees-in-words.ts";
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

  test("a lab receipt uses the font that has the rupee sign, and a long bill carries over", async () => {
    const lab = { kind: "lab", name: "City Lab", gstin: null, gstRatePercent: 0, dateFormat: "DD/MM/YYYY" } as ClinicRecord;
    const appointment = { patientName: "Asha Shah", patientAge: null, doctorName: "Home collection", visitDate: "2026-12-26", tokenNo: 1, paymentStatus: "paid" } as AppointmentRecord;
    const render = (count: number) =>
      renderInvoicePdf({ clinic: lab, appointment, lines: Array.from({ length: count }, (_, i) => ({ description: `Test ${i + 1}`, amountInr: 100 })), totalInr: count * 100, paymentMode: "cash" });
    const pages = (pdf: Buffer) => pdf.toString("latin1").match(/\/Type \/Page\b/g)?.length;
    assert.equal(pages(await render(3)), 1);
    assert.equal(pages(await render(40)), 2);
    // Two weights of the Latin file plus the Devanagari ones the rupee sign needs, though nothing is in Hindi.
    const fonts = new Set((await render(3)).toString("latin1").match(/\/FontName \/\S+/g));
    assert.ok(fonts.size >= 3, [...fonts].join(" "));
  });

  test("amounts in words the way Indian receipts print them", () => {
    assert.equal(rupeesInWords(500), "Rupees Five Hundred only");
    assert.equal(rupeesInWords(125500), "Rupees One Lakh Twenty Five Thousand Five Hundred only");
    assert.equal(rupeesInWords(10000001.5), "Rupees One Crore One and Fifty Paise only");
    assert.equal(rupeesInWords(0), "Rupees Zero only");
  });
});
