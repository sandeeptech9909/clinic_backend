import type { ClinicRecord } from "../../repositories/clinic.repository.ts";
import type { LabTest, LabVisit } from "../../repositories/lab.repository.ts";
import { formatClinicDate } from "../../lib/dates.ts";
import { letterheadDocument } from "../shared/letterhead-pdf.ts";
import { preparationLine } from "./lab-messages.ts";

const SAMPLE_WORDS: Record<string, string> = { blood: "Blood", urine: "Urine", stool: "Stool", swab: "Swab", other: "Other" };
const STATUS_WORDS: Record<string, string> = { booked: "To collect", collected: "Collected", processing: "Processing", ready: "Report ready" };
const rupees = (value: number) => `₹${Math.round(value).toLocaleString("en-IN")}`;

/**
 * The test order a diagnostic lab hands the patient (and keeps with the sample), in the lab's
 * letterhead: the token and visit, the patient, who referred them, where the sample is taken, every
 * test with its sample, fasting and report time, the bill, and how to prepare.
 */
export function renderLabTestOrderPdf(input: {
  lab: ClinicRecord;
  logo?: Buffer | null;
  appointment: { tokenNo: number; visitDate: string; timeSlot?: string | null; patientName: string; patientAge: number | null; patientGender?: string | null; phoneMasked: string | null; paymentStatus: string; paymentMode?: string | null };
  visit: LabVisit;
  catalog: LabTest[];
}): Promise<Buffer> {
  const { lab, appointment, visit } = input;
  const byId = new Map(input.catalog.map((test) => [test.id, test]));
  const date = formatClinicDate(appointment.visitDate, lab.dateFormat, { monthStyle: "short" });
  const orderNo = `${appointment.visitDate.replace(/-/g, "")}-${String(appointment.tokenNo).padStart(3, "0")}`;
  const home = visit.collection === "home";
  const page = letterheadDocument({
    title: `Test order ${orderNo}`,
    head: {
      name: lab.name,
      tagline: lab.specialty || "Diagnostic laboratory",
      address: lab.address || null,
      phone: lab.phone || null,
      logo: input.logo ?? null,
    },
    right: { title: `Token #${appointment.tokenNo}`, titleColor: "ink", lines: [date + (appointment.timeSlot ? ` · ${appointment.timeSlot}` : ""), home ? "Home collection" : "Sample at the lab", STATUS_WORDS[visit.sampleStatus] ?? visit.sampleStatus] },
    band: { label: "Test order", meta: `No. ${orderNo}   ·   ${date}` },
    footer: {
      note: "Keep this slip. The report comes to your WhatsApp when ready, or collect it at the lab with this order number.",
      line: `${lab.name}${lab.phone ? ` · ${lab.phone}` : ""} · Test order made with ClinicTurn`,
    },
  });

  const gender = appointment.patientGender ? appointment.patientGender[0]!.toUpperCase() + appointment.patientGender.slice(1) : "—";
  page.grid([
    [
      { label: "Patient name", value: appointment.patientName, share: 0.42, strong: true },
      { label: "Age", value: appointment.patientAge != null ? `${appointment.patientAge} years` : "—", share: 0.16 },
      { label: "Sex", value: gender, share: 0.14 },
      { label: "Phone", value: appointment.phoneMasked ?? "—", share: 0.28 },
    ],
    [
      { label: "Referred by", value: visit.referredBy ? [visit.referredBy.name, visit.referredBy.phone].filter(Boolean).join(" · ") : "Self", share: 0.42 },
      {
        label: home ? "Collect at" : "Collection",
        value: home && visit.address ? [visit.address.line, visit.address.landmark, visit.address.pincode].filter(Boolean).join(", ") : "At the lab",
        share: 0.58,
      },
    ],
  ]);

  // ——— The tests ———
  const fasting = Math.max(visit.fastingHours ?? 0, ...visit.tests.map((test) => byId.get(test.id)?.fastingHours ?? 0));
  page.section("Tests", `${visit.tests.length} test${visit.tests.length === 1 ? "" : "s"}`);
  page.table(
    [
      { label: "No.", width: 30 },
      { label: "Test", width: 0 },
      { label: "Sample", width: 60 },
      { label: "Fasting", width: 60 },
      { label: "Report", width: 85 },
      { label: "Price", width: 70, align: "right" },
    ],
    visit.tests.map((test, index) => {
      const known = byId.get(test.id);
      return {
        cells: [
          String(index + 1),
          { text: test.name, strong: true, sub: test.includes?.length ? `Includes ${test.includes.join(", ")}` : null },
          known ? (SAMPLE_WORDS[known.sampleType] ?? known.sampleType) : "—",
          known?.fastingHours ? `${known.fastingHours} h` : "No",
          known?.reportTime || "—",
          { text: rupees(test.price), strong: true },
        ],
      };
    }),
    { empty: "Tests as advised at the lab" },
  );

  // ——— The bill, on the right ———
  const subtotal = visit.subtotal ?? visit.tests.reduce((sum, test) => sum + test.price, 0);
  const lines: Array<[string, string, boolean?]> = [
    ["Tests", rupees(subtotal)],
    ...(visit.homeCharge ? ([["Home collection", rupees(visit.homeCharge)]] as Array<[string, string]>) : []),
    ...(visit.discount?.amount ? ([[`Discount${visit.discount.reason ? ` (${visit.discount.reason})` : ""}`, `− ${rupees(visit.discount.amount)}`]] as Array<[string, string]>) : []),
    ["Total", rupees(visit.total), true],
  ];
  const boxW = 220;
  const boxX = page.M + page.inner - boxW;
  const boxH = lines.length * 18 + 34;
  page.ensure(boxH + 10);
  const top = page.y;
  page.doc.roundedRect(boxX, top, boxW, boxH, 5).fill(page.tint);
  lines.forEach(([name, value, strong], index) => {
    const ly = top + 10 + index * 18;
    page.text(name, boxX + 12, ly, { size: strong ? 10.5 : 9.5, bold: strong, width: boxW - 100 });
    page.text(value, boxX + boxW - 92, ly, { size: strong ? 10.5 : 9.5, bold: strong, width: 80, align: "right" });
  });
  const paid = appointment.paymentStatus === "paid";
  page.text(paid ? `Paid${appointment.paymentMode ? ` · ${appointment.paymentMode.toUpperCase()}` : ""}` : "Payment pending", boxX + 12, top + boxH - 20, {
    size: 9,
    bold: true,
    color: paid ? page.accent : "#b45309",
    width: boxW - 24,
  });
  // How to prepare, on the left of the bill.
  page.doc.roundedRect(page.M, top, page.inner - boxW - 14, boxH, 5).lineWidth(0.8).strokeColor(page.accent).stroke();
  page.label("Before the sample", page.M + 12, top + 10, page.inner - boxW - 38, page.accent);
  page.text(
    [preparationLine(fasting), home ? "Keep this slip ready for the collector, with any earlier reports." : "Bring this slip, any earlier reports and the doctor's note."].join(" "),
    page.M + 12,
    top + 23,
    { size: 9.5, width: page.inner - boxW - 38 },
  );
  page.y = top + boxH + 14;
  return page.finish();
}
