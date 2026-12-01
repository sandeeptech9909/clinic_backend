import assert from "node:assert/strict";
import { describe, test } from "node:test";
import { renderSettlementPdf } from "../services/clinic/settlement-pdf.service.ts";
import type { ClinicRecord } from "../repositories/clinic.repository.ts";

describe("Doctor settlement PDF", () => {
  test("renders doctor-wise desk vs online totals", async () => {
    const clinic = {
      name: "City Clinic",
      address: "Ashram Road, Ahmedabad",
      dateFormat: "DD/MM/YYYY",
    } as ClinicRecord;

    const pdf = await renderSettlementPdf({
      clinic,
      date: "2026-11-20",
      totals: {
        collected: 1500,
        deskTotal: 1000,
        onlineTotal: 500,
        pending: { amount: 200 },
        expectedCash: 700,
        refundOnlineOpen: 300,
        refundDeskOpen: 0,
      },
      doctors: [
        {
          doctorName: "Dr Mehta",
          visits: 3,
          collected: 1000,
          desk: 700,
          online: 300,
          pending: 0,
          refundOpen: 300,
        },
        {
          doctorName: "Dr Shah",
          visits: 1,
          collected: 500,
          desk: 300,
          online: 200,
          pending: 200,
          refundOpen: 0,
        },
      ],
    });

    assert.equal(pdf.subarray(0, 5).toString(), "%PDF-");
    assert.ok(pdf.length > 800);
  });
});
