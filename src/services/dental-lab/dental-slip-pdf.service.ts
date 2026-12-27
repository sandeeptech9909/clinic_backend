import type { ClinicRecord } from "../../repositories/clinic.repository.ts";
import type { DentalCase, DentalInvoiceStyle } from "../../repositories/dental-lab.repository.ts";
import { letterheadDocument, LINE, MUTED, type Letterhead } from "../shared/letterhead-pdf.ts";
import { teethColumn, teethDrawing } from "./teeth-pdf.ts";
import { teethWords, toothNumber } from "./teeth.ts";
import { formatDentalDate, labAddress, labDetailLines, labEmail } from "./dental-invoice-pdf.service.ts";

/** The lab's own letterhead: its name, tagline, address, phone, email and GSTIN, from its settings. */
export function dentalLabHead(lab: ClinicRecord, style: DentalInvoiceStyle | undefined, ownerEmail: string | null, logo: Buffer | null | undefined): Letterhead {
  return {
    name: lab.legalName?.trim() || lab.name,
    tagline: style?.tagline || "Dental laboratory",
    address: labAddress(lab) || null,
    phone: lab.phone || null,
    email: labEmail(style, ownerEmail),
    extra: [...(lab.gstin ? [`GSTIN ${lab.gstin}`] : []), labDetailLines(style).join("  ·  ")].filter(Boolean),
    logo: logo ?? null,
  };
}

const ARCH_WORDS = { upper: "Upper", lower: "Lower", both: "Both" } as Record<string, string>;
const FAULT_WORDS = { lab: "Lab", clinic: "Clinic", other: "Other" } as const;

/**
 * The order slip that travels with the work through the lab, in the lab's letterhead: the item id
 * large, flags (urgent, remake, item 1 of 2), clinic / doctor / patient ref / dates, the item with
 * material, shade and units, every item of the order, the teeth on the Palmer cross (with their FDI numbers), the clinic's
 * instructions, and a stage checklist for the technicians to sign.
 */
export function renderDentalOrderSlipPdf(input: {
  lab: ClinicRecord;
  caseRow: DentalCase;
  orderId: string;
  clientName: string;
  statusLabel: string;
  ownerEmail: string | null;
  style?: DentalInvoiceStyle;
  logo?: Buffer | null;
  groupId?: string | null;
  /** The price-list id of the item, "CDL-IT-001"; none on work typed by hand. */
  itemCode?: string | null;
  orderItems?: Array<{ id: string; orderId: string; workName: string; material: string | null; teeth: number[]; shade: string | null; units: number; statusLabel: string }>;
}): Promise<Buffer> {
  const row = input.caseRow;
  const items = input.orderItems && input.orderItems.length > 1 ? input.orderItems : [];
  const received = formatDentalDate(row.createdAt.slice(0, 10));
  const page = letterheadDocument({
    title: `Order ${input.orderId}`,
    accent: input.style?.accent,
    head: dentalLabHead(input.lab, input.style, input.ownerEmail, input.logo),
    right: { title: input.orderId, lines: [items.length ? `Item ${row.itemNo ?? 1} of ${items.length} · order ${input.groupId}` : "Order", input.statusLabel] },
    band: { label: "Order slip", meta: `${row.status === "placed" ? "Ordered" : "Received"} ${received}${row.dueDate ? `   ·   Needed by ${formatDentalDate(row.dueDate)}` : ""}` },
    footer: { note: "Keep this slip with the work. Quote the item id for any query or warranty.", line: `${input.lab.name}${input.lab.phone ? ` · ${input.lab.phone}` : ""}`, powered: true },
  });
  const { doc, text } = page;

  // ——— Flags the bench must see first ———
  const claim = row.remakeOf ? { remake: "REMAKE", warranty: "WARRANTY", exchange: "EXCHANGE" }[row.remakeOf.type ?? "remake"] : null;
  const firstId = row.remakeOf ? (row.remakeOf.orderLabel ?? `${input.orderId.split("-")[0]}-${String(row.remakeOf.caseNo).padStart(4, "0")}`) : "";
  const flags = [
    ...(row.urgent ? [{ text: "URGENT", color: "#b91c1c" }] : []),
    ...(row.remakeOf ? [{ text: `${claim} OF ${firstId}`, color: row.remakeOf.type === "warranty" ? "#1d4ed8" : "#b45309" }] : []),
    ...(items.length ? [{ text: `ITEM ${row.itemNo ?? 1} OF ${items.length}` }] : []),
  ];
  page.pills(flags);

  // ——— Who and when ———
  const patient = [row.patientName, row.patientAge ? `${row.patientAge} y` : null, row.patientGender ? row.patientGender[0]!.toUpperCase() + row.patientGender.slice(1) : null].filter(Boolean).join(" · ");
  page.grid([
    [
      { label: "Clinic", value: input.clientName, share: 0.4, strong: true },
      { label: "Doctor", value: row.doctorName ?? "—", share: 0.3 },
      { label: "Patient ref", value: patient, share: 0.3 },
    ],
  ]);

  // ——— The item ———
  page.section("This item", row.warrantyMonths ? `Warranty ${row.warrantyMonths} months from delivery` : null);
  page.table(
    [
      { label: "Item", width: 0 },
      { label: "Material", width: 110 },
      { label: "Shade", width: 60 },
      { label: "Arch", width: 60 },
      { label: "Units", width: 50, align: "right" },
    ],
    [{ cells: [{ text: row.workName, strong: true, sub: input.itemCode ?? null }, row.material ?? "—", row.shade ?? "—", row.arch ? (ARCH_WORDS[row.arch] ?? row.arch) : "—", { text: String(row.units), strong: true }] }],
  );

  // ——— Every item of the order: whoever holds this slip knows what goes out with it ———
  if (items.length) {
    page.section(`All items in order ${input.groupId}`, "Shaded: this slip's item. Each item has its own slip and warranty.");
    page.table(
      [
        { label: "Item id", width: 90 },
        { label: "Item · material", width: 0 },
        { label: "Teeth", width: teethColumn(items.map((item) => item.teeth), 125) || 50, align: "center" },
        { label: "Shade", width: 50 },
        { label: "Units", width: 40, align: "right" },
        { label: "Status", width: 80 },
      ],
      items.map((item) => ({
        highlight: item.id === row.id,
        cells: [{ text: item.orderId, strong: item.id === row.id }, [item.workName, item.material].filter(Boolean).join(" · "), item.teeth.length ? teethDrawing(page, item.teeth) : "—", item.shade ?? "—", String(item.units), item.statusLabel],
      })),
    );
  }

  // ——— Teeth on the chart. The bench may think in either numbering, so this one place gives both. ———
  const milkToo = row.teeth.some((tooth) => tooth > 50);
  page.ensure(milkToo ? 150 : 90);
  page.section("Teeth", row.teeth.length ? `${teethWords(row.teeth)}  (FDI ${row.teeth.join(", ")})` : "No teeth picked");
  const picked = new Set(row.teeth);
  const box = 23;
  const gap = 3;
  const drawRow = (teeth: number[], ry: number) => {
    const half = (teeth.length / 2) * (box + gap);
    const startX = page.M + (page.inner - (2 * half + 14)) / 2;
    teeth.forEach((tooth, index) => {
      const x = startX + index * (box + gap) + (index >= teeth.length / 2 ? 14 : 0);
      const on = picked.has(tooth);
      doc.roundedRect(x, ry, box, box, 5).lineWidth(0.8).fillAndStroke(on ? page.accent : "#ffffff", on ? page.accent : LINE);
      text(toothNumber(tooth), x, ry + 6.5, { size: 8.5, bold: on, color: on ? "#ffffff" : MUTED, width: box, align: "center" });
    });
    return startX + half + 5;
  };
  let y = page.y;
  text("Upper", page.M, y + 7, { size: 8, color: MUTED });
  const midX = drawRow([18, 17, 16, 15, 14, 13, 12, 11, 21, 22, 23, 24, 25, 26, 27, 28], y);
  doc.moveTo(midX, y - 4).lineTo(midX, y + 2 * box + gap + 4).lineWidth(0.8).strokeColor(MUTED).stroke();
  y += box + gap;
  text("Lower", page.M, y + 7, { size: 8, color: MUTED });
  drawRow([48, 47, 46, 45, 44, 43, 42, 41, 31, 32, 33, 34, 35, 36, 37, 38], y);
  const reach = 8 * (box + gap) + 7;
  doc.moveTo(midX - reach, y - gap / 2).lineTo(midX + reach, y - gap / 2).lineWidth(0.8).strokeColor(MUTED).stroke();
  text("Right", midX - reach - 34, y - gap / 2 - 6, { size: 8, color: MUTED, width: 28, align: "right" });
  text("Left", midX + reach + 6, y - gap / 2 - 6, { size: 8, color: MUTED });
  y += box + 10;
  if (milkToo) {
    text("Milk", page.M, y + 7, { size: 8, color: MUTED });
    drawRow([55, 54, 53, 52, 51, 61, 62, 63, 64, 65], y);
    y += box + gap;
    drawRow([85, 84, 83, 82, 81, 71, 72, 73, 74, 75], y);
    y += box + 10;
  }
  page.y = y + 8;

  // ——— Instructions, and the remake's reason ———
  if (row.remakeOf) {
    page.note(
      `${claim} of ${firstId}`,
      `${row.remakeOf.reason} · fault: ${FAULT_WORDS[row.remakeOf.fault]} · ${row.remakeOf.chargeable ? "charged" : "no charge"}`,
      true,
    );
  }
  if (row.notes?.trim()) page.note("Instructions from the clinic", row.notes.trim());
  if (row.files.length) {
    page.ensure(24);
    text(`Files with this order: ${row.files.map((file) => file.fileName).join(", ")}`, page.M, page.y, { size: 8.5, color: MUTED, width: page.inner });
    page.y = doc.y + 10;
  }

  // ——— Stage checklist for the technicians ———
  page.section("Work stages");
  page.table(
    [
      { label: "Stage", width: 0 },
      { label: "Technician", width: 140 },
      { label: "Date", width: 90 },
      { label: "Sign", width: 90 },
    ],
    ["Model / die", "Framework / coping", "Build-up / ceramic", "Trial", "Finishing / glaze", "Quality check", "Dispatch"].map((stage) => ({ cells: [stage, "", "", ""] })),
  );
  return page.finish();
}

/**
 * The delivery challan for one trip, in the lab's letterhead: to whom, how it went, every item
 * grouped under its order with the patient ref, teeth, shade and units (no prices), and lines for
 * whoever hands it over and the clinic's person who takes it.
 */
export function renderDentalTripChallanPdf(input: {
  lab: ClinicRecord;
  ownerEmail: string | null;
  style?: DentalInvoiceStyle;
  logo?: Buffer | null;
  challanId: string;
  clientName: string;
  clientAddress: string | null;
  date: string;
  how: string;
  handedTo: string | null;
  items: Array<{ orderId: string; groupId: string; patientRef: string; workName: string; material: string | null; teeth: number[]; shade: string | null; units: number; warranty: string | null }>;
}): Promise<Buffer> {
  const units = input.items.reduce((sum, item) => sum + item.units, 0);
  const orders = new Set(input.items.map((item) => item.groupId)).size;
  const page = letterheadDocument({
    title: `Challan ${input.challanId}`,
    accent: input.style?.accent,
    head: dentalLabHead(input.lab, input.style, input.ownerEmail, input.logo),
    right: { title: input.challanId, lines: ["Delivery challan", `${orders} order${orders === 1 ? "" : "s"} · ${input.items.length} item${input.items.length === 1 ? "" : "s"}`] },
    band: { label: "Delivery challan", meta: formatDentalDate(input.date) },
    footer: { note: "Check the items on arrival. Quote the item id for any query or warranty.", line: `${input.lab.name}${input.lab.phone ? ` · ${input.lab.phone}` : ""}`, powered: true },
  });
  page.grid([
    [
      { label: "Deliver to", value: [input.clientName, input.clientAddress].filter(Boolean).join("\n"), share: 0.5, strong: true },
      { label: "Sent by", value: input.how, share: 0.3 },
      { label: "Carried by", value: input.handedTo ?? "—", share: 0.2 },
    ],
  ]);
  page.section("Items in this trip", `${input.items.length} items · ${units} units`);
  let last: string | null = null;
  page.table(
    [
      { label: "No.", width: 30 },
      { label: "Item", width: 0 },
      { label: "Teeth", width: teethColumn(input.items.map((item) => item.teeth), 150) || 50, align: "center" },
      { label: "Shade", width: 55 },
      { label: "Units", width: 45, align: "right" },
    ],
    input.items.map((item, index) => {
      const count = input.items.filter((other) => other.groupId === item.groupId).length;
      const band = item.groupId !== last ? `ORDER ${item.groupId}  ·  Ref ${item.patientRef}${count > 1 ? `  ·  ${count} items` : ""}` : null;
      last = item.groupId;
      return {
        band,
        cells: [String(index + 1), { text: item.workName, strong: true, sub: [item.orderId, item.material, item.warranty].filter(Boolean).join(" · ") }, item.teeth.length ? teethDrawing(page, item.teeth) : "—", item.shade ?? "—", { text: String(item.units), strong: true }],
      };
    }),
  );
  page.signatures([{ label: "Handed over by", name: input.handedTo }, { label: "Received by (name, sign, date)" }]);
  return page.finish();
}
