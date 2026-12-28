import type { ClinicLocationInput } from "../lib/location.ts";
import { randomBytes } from "node:crypto";
import { Binary } from "mongodb";
import { collection, mongoOptions } from "../db/database.ts";

/**
 * A dental lab's work for clinics: the clinics it serves, its price list, the cases (orders) and the
 * invoices. All of it is the lab's own: clinics on ClinicTurn never see it.
 */

export type DentalCaseStatus = "placed" | "received" | "in_progress" | "trial" | "dispatched" | "delivered" | "rework" | "cancelled";

export const DENTAL_CASE_STATUSES: DentalCaseStatus[] = ["placed", "received", "in_progress", "trial", "dispatched", "delivered", "rework", "cancelled"];

export type DentalArch = "upper" | "lower" | "both";

/** A clinic the lab works for and bills. The lab's own record: never tied to a clinic account. */
export type DentalLabClient = {
  id: string;
  labId: string;
  name: string;
  doctorName: string | null;
  phone: string | null;
  email: string | null;
  /** One line, as it prints on bills. */
  address: string | null;
  /** The same address in parts. Clinics saved before these were asked have only the line. */
  location?: ClinicLocationInput | null;
  /** Who the lab talks to there, when it is not the doctor. */
  contactPerson?: string | null;
  /** A second number to call, such as the reception's landline. Nothing is sent to it. */
  otherPhone?: string | null;
  /** Prints on its bills. */
  gstin?: string | null;
  /** Days it has to pay a bill with no due date of its own. Unset: the lab's usual. */
  paymentDays?: number | null;
  /** For the lab only: never on a bill or in a message. */
  notes?: string | null;
  /** Rates for this clinic instead of the price list's: rate id → rupees per unit. */
  rateOverrides: Record<string, number>;
  active: boolean;
  /** The secret in this clinic's order link and QR code. Whoever has it can send the lab orders for this clinic. */
  orderKey?: string | null;
  createdAt: string;
  createdBy: string;
};

/** One line of the lab's price list, e.g. Zirconia crown, ₹1,800 per unit. */
export type DentalLabRate = {
  id: string;
  labId: string;
  name: string;
  material: string | null;
  /** What one unit is: a tooth, an arch, a set. */
  unit: "tooth" | "arch" | "set" | "piece";
  rate: number;
  active: boolean;
  /** How long the lab guarantees this work after delivery, in months (none if null). */
  warrantyMonths?: number | null;
  /** The item's number in this lab, printed as "CDL-IT-001". It never changes, even if the item is renamed. */
  itemNo?: number | null;
  /** A ready item the lab has not priced yet: it can be ordered, but not billed until it has a price. */
  needsPrice?: boolean;
  createdAt: string;
};

export type DentalCaseFile = { id: string; fileName: string; contentType: string; size: number; uploadedAt: string };

export type DentalCaseEvent = { status: DentalCaseStatus; at: string; by: string; byName: string; note: string | null };

export type DentalRemakeFault = "lab" | "clinic" | "other";
/** remake: made again; warranty: replaced free under the work's warranty; exchange: returned for different work. */
export type DentalRemakeType = "remake" | "warranty" | "exchange";

/** A case made again: which case it replaces, why, whose fault, and whether the clinic pays. */
export type DentalRemake = {
  type?: DentalRemakeType;
  caseId: string;
  caseNo: number;
  /** The first item's id as shown ("CDL-0042-2"), kept so a remake of one item of a bigger order names it right. */
  orderLabel?: string;
  reason: string;
  fault: DentalRemakeFault;
  chargeable: boolean;
};

/** How the finished work left the lab: one trip (challan) can carry many items, of many orders, to one clinic. */
export type DentalDispatchMode = "own" | "courier" | "pickup";
export type DentalDispatch = {
  /** Shared by every item that went in the same trip. */
  id: string;
  /** The lab's challan number: "CDL-DC-0007". */
  no: number;
  mode: DentalDispatchMode;
  /** Courier company (DTDC, Blue Dart…) for a courier. */
  carrier: string | null;
  trackingNo: string | null;
  /** Who carries it: the lab's delivery person, or who collected it for a pickup. */
  handedTo: string | null;
  at: string;
  by: string;
  byName: string;
};

/** Anything charged besides the items, in the lab's own words: courier, urgent work, a metal try-in. */
export type DentalCharge = { label: string; amount: number };

export type DentalCase = {
  /** Charged along with this item when it is billed. On an order of more items, the first one carries them. */
  charges?: DentalCharge[];
  agreedRate?: number | null;
  work?: import("../services/dental-lab/production.ts").Work;
  firstDelivery?: string | null;
  trips?: {id:string; no:number}[];
  id: string;
  labId: string;
  clientId: string;
  caseNo: number;
  patientName: string;
  patientAge: number | null;
  patientGender: "male" | "female" | "other" | null;
  doctorName: string | null;
  rateId: string | null;
  workName: string;
  material: string | null;
  /** FDI tooth numbers (11–48, 51–85 for milk teeth). */
  teeth: number[];
  arch: DentalArch | null;
  shade: string | null;
  units: number;
  dueDate: string | null;
  urgent: boolean;
  notes: string | null;
  status: DentalCaseStatus;
  timeline: DentalCaseEvent[];
  files: DentalCaseFile[];
  invoiceId: string | null;
  deliveredAt: string | null;
  /** The warranty in months, from the price list when the case was entered. */
  warrantyMonths?: number | null;
  /**
   * A fixed last day of warranty. Set on a warranty replacement: it carries the first work's
   * warranty to its end, it does not start a new one. Null: the warranty runs from this case's delivery.
   */
  warrantyUntil?: string | null;
  /**
   * One clinic order can carry several items (zirconia crown + PFM bridge…). Each item is its own row
   * (own warranty, status, remake and invoice line); items of one order share orderNo (the first item's
   * caseNo) and are numbered by itemNo. Null on a one-item order.
   */
  orderNo?: number | null;
  itemNo?: number | null;
  /** The trip it went out in (set when dispatched). */
  dispatch?: DentalDispatch | null;
  /** Who at the clinic took it, when delivered. */
  receivedBy?: string | null;
  /** Set when this case is a remake of an earlier one. */
  remakeOf?: DentalRemake | null;
  /** The case numbers made again in place of this one. */
  remadeAs?: number[];
  createdAt: string;
  updatedAt: string;
};

export type DentalInvoiceItem = {
  /** An extra charge: a name and an amount, not work that was made. */
  kind?: "charge";
  /** The order item an extra charge came with (caseId stays null: it is not that item's own line). */
  chargeOf?: string;
  caseId: string | null;
  caseNo: number | null;
  /** The item's id as billed ("CDL-0042-2", or "CDL-0042" for a one-item order). */
  orderId?: string | null;
  /** The order it belongs to ("CDL-0042"): lines of one order sit together under it. */
  groupId?: string | null;
  /** The clinic's patient ref, shown once per order on the bill. */
  patientRef?: string | null;
  /** Who ordered it and the day it was entered, as they were when billed. Missing on older bills. */
  doctorName?: string | null;
  orderDate?: string | null;
  service: string;
  details: string | null;
  deliveryDate: string | null;
  units: number;
  rate: number;
  amount: number;
};

export type DentalInvoicePayment = {
  key?: string;
  kind?: "payment" | "refund" | "reversal" | "advance" | "credit";
  originalId?: string;
  nonCash?: boolean;
  id: string;
  date: string;
  amount: number;
  mode: "cash" | "upi" | "bank" | "cheque" | "other";
  ref: string | null;
  recordedBy: "lab";
  recordedByName: string;
  at: string;
};

export type DentalInvoiceStatus = "draft" | "sent" | "partially_paid" | "paid" | "cancelled";

export type DentalInvoice = {
  channel?: "whatsapp" | "email" | "none";
  issuedBy?: string;
  id: string;
  labId: string;
  clientId: string;
  invoiceNo: string;
  invoiceDate: string;
  dueDate: string | null;
  /** False when nobody chose the due date: it only counts late days, and the clinic never sees it. Missing on older bills, which show theirs. */
  dueShown?: boolean;
  items: DentalInvoiceItem[];
  subtotal: number;
  discount: number;
  /** GST % on the taxable value (0 when the lab does not charge GST). */
  gstRate: number;
  /** Same state: CGST + SGST. Another state: IGST. */
  gstMode: "intra" | "inter";
  cgst: number;
  sgst: number;
  igst: number;
  total: number;
  payments: DentalInvoicePayment[];
  paid: number;
  balance: number;
  status: DentalInvoiceStatus;
  notes: string | null;
  sentAt: string | null;
  /** Payment reminders sent by themselves (the 1-, 7-, 15-, 30-day steps reached so far). */
  reminderCount?: number;
  /** The last reminder, by the lab or by itself. */
  lastRemindedAt?: string | null;
  createdAt: string;
  updatedAt: string;
};

type Doc<T extends { id: string }> = Omit<T, "id"> & { _id: string };

function fromDoc<T extends { id: string }>(doc: Doc<T> | null | undefined): T | null {
  if (!doc) return null;
  const { _id, ...rest } = doc;
  return { id: _id, ...rest } as unknown as T;
}

function toDoc<T extends { id: string }>(row: T): Doc<T> {
  const { id, ...rest } = row;
  return { _id: id, ...rest } as unknown as Doc<T>;
}

const clients = () => collection<Doc<DentalLabClient>>("dental_lab_clients");
const rates = () => collection<Doc<DentalLabRate>>("dental_lab_rates");
const cases = () => collection<Doc<DentalCase>>("dental_lab_cases");
const invoices = () => collection<Doc<DentalInvoice>>("dental_lab_invoices");
const files = () =>
  collection<{ _id: string; labId: string; caseId: string; fileName: string; contentType: string; size: number; data: Binary; uploadedAt: string; uploadedBy: string }>(
    "dental_lab_files",
  );
const counters = () => collection<{ _id: string; seq: number }>("dental_lab_counters");
const profiles = () => collection<{ _id: string } & Omit<DentalLabProfile, "labId">>("dental_lab_profiles");

/** How the lab's invoice looks: its letterhead and the lines it prints. The logo is the lab's own logoUrl. */
export type DentalInvoiceStyle = {
  /** The colour the lab chose for its invoices, order slips and reports; null prints the usual one. */
  color: string | null;
  /** The colour that prints: the lab's own or the usual one. The layout is the same for every lab. */
  accent: string;
  layout: "left" | "center";
  /** A line under the lab's name, e.g. "Crowns · Bridges · Dentures". */
  tagline: string | null;
  /** Printed under the payment details: bank name, account, IFSC. */
  bankDetails: string | null;
  /** Terms printed at the bottom of every invoice. */
  terms: string | null;
  /** The name above "Authorised signature". */
  signatory: string | null;
  /** More lines under the lab's address: a second mobile, website, timings, anything. The label may be empty. */
  details: Array<{ label: string; value: string }>;
  /** Remind clinics of overdue invoices by themselves: 1, 7, 15 and 30 days after the due date. */
  autoReminders: boolean;
};

/** A dental lab's own setup: the materials it works in and its invoice style. */
/** Work the lab's desk does by itself, each turned on by the owner. */
export type DentalLabAutomation = {
  /** A morning email to the owner: due today, late, ready to bill, overdue money. */
  dailyDigest: boolean;
  /** Every Monday: the dues report PDF to the owner. */
  weeklyDues: boolean;
  /** On the 1st: draft invoices for last month's delivered, unbilled cases, one per clinic. */
  monthlyDrafts: boolean;
};

export const DEFAULT_DENTAL_AUTOMATION: DentalLabAutomation = { dailyDigest: false, weeklyDues: false, monthlyDrafts: false };

/** When each automation last ran: the day, Monday of the week, or month, so each runs once. */
export type DentalAutomationRuns = { dailyDigest?: string; weeklyDues?: string; monthlyDrafts?: string };

export type DentalLabProfile = { labId: string; materials: string[]; invoice: DentalInvoiceStyle; automation: DentalLabAutomation; /** False: the lab only makes bills. */ trackOrders: boolean; runs: DentalAutomationRuns; updatedAt: string };

export const DEFAULT_DENTAL_MATERIALS = ["Zirconia", "E-max (lithium disilicate)", "PFM (porcelain fused to metal)", "Metal (Ni-Cr)", "Cobalt chrome", "Acrylic", "Flexible (Valplast)", "PMMA (temporary)", "Composite", "Wax"];

export const DEFAULT_DENTAL_INVOICE_STYLE: DentalInvoiceStyle = { color: null, accent: "#1d4d3f", layout: "left", tagline: null, bankDetails: null, terms: null, signatory: null, details: [], autoReminders: false };

/** The labs with any automation on. */
export async function listLabsWithAutomation() {
  const rows = await profiles()
    .find({ $or: [{ "automation.dailyDigest": true }, { "automation.weeklyDues": true }, { "automation.monthlyDrafts": true }] }, { projection: { _id: 1 }, ...mongoOptions() })
    .toArray();
  return rows.map((row) => row._id);
}

/** Claims an automation's run for a period; false if it already ran (so two servers never both send). */
export async function claimDentalAutomationRun(labId: string, key: keyof DentalAutomationRuns, period: string) {
  const result = await profiles().updateOne({ _id: labId, [`runs.${key}`]: { $ne: period } }, { $set: { [`runs.${key}`]: period } }, mongoOptions());
  return result.modifiedCount === 1;
}

/** The labs that remind clinics of overdue invoices by themselves. */
export async function listLabsWithAutoReminders() {
  const rows = await profiles().find({ "invoice.autoReminders": true }, { projection: { _id: 1 }, ...mongoOptions() }).toArray();
  return rows.map((row) => row._id);
}

export async function findDentalLabProfile(labId: string): Promise<DentalLabProfile> {
  const row = await profiles().findOne({ _id: labId }, mongoOptions());
  return {
    labId,
    materials: row?.materials ?? DEFAULT_DENTAL_MATERIALS,
    // An `accent` or layout saved by an older version is no longer used: only `color` is the lab's choice.
    invoice: { ...DEFAULT_DENTAL_INVOICE_STYLE, ...(row?.invoice ?? {}), accent: row?.invoice?.color ?? DEFAULT_DENTAL_INVOICE_STYLE.accent, layout: DEFAULT_DENTAL_INVOICE_STYLE.layout },
    automation: { ...DEFAULT_DENTAL_AUTOMATION, ...(row?.automation ?? {}) },
    trackOrders: row?.trackOrders ?? true,
    runs: row?.runs ?? {},
    updatedAt: row?.updatedAt ?? "",
  };
}

/**
 * The lab's short code for order ids, made once from its name ("City Dental Lab" → "CDL") and kept.
 * If another lab has those letters, a number is added ("CDL2").
 */
export async function ensureDentalLabCode(labId: string, labName: string): Promise<string> {
  const existing = (await profiles().findOne({ _id: labId }, mongoOptions())) as { labCode?: string } | null;
  if (existing?.labCode) return existing.labCode;
  const letters = labName
    .toUpperCase()
    .split(/[^A-Z0-9]+/)
    .filter(Boolean)
    .map((word) => word[0])
    .join("")
    .slice(0, 3);
  const base = letters.length >= 2 ? letters : (labName.toUpperCase().replace(/[^A-Z]/g, "").slice(0, 3) || "LAB").padEnd(2, "X");
  for (let attempt = 1; attempt < 200; attempt += 1) {
    const code = attempt === 1 ? base : `${base}${attempt}`;
    try {
      await profiles().updateOne({ _id: labId, labCode: { $exists: false } } as never, { $set: { labCode: code } } as never, { ...mongoOptions(), upsert: true });
    } catch (error) {
      // Taken by another lab (unique index), or this lab got its code meanwhile: look again.
      if ((error as { code?: number }).code !== 11000) throw error;
    }
    const row = (await profiles().findOne({ _id: labId }, mongoOptions())) as { labCode?: string } | null;
    if (row?.labCode) return row.labCode;
  }
  throw new Error("Could not make a lab code");
}

/** "CDL-0042": the lab's code and the order number. */
export const dentalOrderId = (labCode: string, caseNo: number) => `${labCode}-${String(caseNo).padStart(4, "0")}`;

/** The id of a price-list item: "CDL-IT-001". */
export const dentalRateCode = (labCode: string, itemNo: number) => `${labCode}-IT-${String(itemNo).padStart(3, "0")}`;

/** The id of one item: "CDL-0042" on a one-item order, "CDL-0042-2" for the 2nd item of a bigger one. */
export const dentalItemId = (labCode: string, row: { caseNo: number; orderNo?: number | null; itemNo?: number | null }) =>
  row.orderNo ? `${dentalOrderId(labCode, row.orderNo)}-${row.itemNo ?? 1}` : dentalOrderId(labCode, row.caseNo);

/**
 * A new lab starts with bills only; its owner turns orders on in Settings.
 * Labs made before this have no saved choice, and keep their orders.
 */
export async function startDentalLabProfile(labId: string) {
  await profiles().updateOne(
    { _id: labId },
    { $setOnInsert: { trackOrders: false, updatedAt: new Date().toISOString() } as never },
    { upsert: true, ...mongoOptions() },
  );
}

export async function saveDentalLabProfile(labId: string, patch: { materials?: string[]; invoice?: DentalInvoiceStyle; automation?: DentalLabAutomation; trackOrders?: boolean }) {
  const current = await findDentalLabProfile(labId);
  await profiles().updateOne(
    { _id: labId },
    { $set: { materials: patch.materials ?? current.materials, invoice: patch.invoice ?? current.invoice, automation: patch.automation ?? current.automation, trackOrders: patch.trackOrders ?? current.trackOrders, updatedAt: new Date().toISOString() } },
    { upsert: true, ...mongoOptions() },
  );
  return findDentalLabProfile(labId);
}

/** The next number in a lab's series (cases, or a year's invoices). Safe under concurrent requests. */
export async function nextDentalNumber(key: string): Promise<number> {
  const row = await counters().findOneAndUpdate({ _id: key }, { $inc: { seq: 1 } }, { upsert: true, returnDocument: "after", ...mongoOptions() });
  return row?.seq ?? 1;
}

// Clients

export async function listDentalClients(labId: string) {
  const rows = await clients().find({ labId }, mongoOptions()).sort({ name: 1 }).toArray();
  return rows.map((row) => fromDoc<DentalLabClient>(row)!);
}

export async function findDentalClient(labId: string, clientId: string) {
  return fromDoc<DentalLabClient>(await clients().findOne({ _id: clientId, labId }, mongoOptions()));
}

/** The secret of a clinic's order link, made the first time it is needed. */
export async function ensureDentalOrderKey(client: DentalLabClient) {
  if (client.orderKey) return client.orderKey;
  const key = randomBytes(18).toString("base64url");
  await clients().updateOne({ _id: client.id, labId: client.labId, orderKey: null } as never, { $set: { orderKey: key } }, mongoOptions());
  return (await clients().findOne({ _id: client.id }, mongoOptions()))?.orderKey ?? key;
}

/** The clinic whose order link (QR code) carries this key. */
export async function findDentalClientByOrderKey(key: string) {
  return fromDoc<DentalLabClient>(await clients().findOne({ orderKey: key }, mongoOptions()));
}

export async function insertDentalClient(row: DentalLabClient) {
  await clients().insertOne(toDoc(row), mongoOptions());
}

export async function updateDentalClient(labId: string, clientId: string, patch: Partial<Omit<DentalLabClient, "id" | "labId" | "createdAt" | "createdBy">>) {
  await clients().updateOne({ _id: clientId, labId }, { $set: patch }, mongoOptions());
}

export async function deleteDentalClient(labId: string, clientId: string) {
  await clients().deleteOne({ _id: clientId, labId }, mongoOptions());
}

/** How many of the lab's cases are for this clinic, or this item. */
export async function countDentalCases(labId: string, filter: { clientId?: string; rateId?: string; status?: { $in: readonly string[] } }) {
  return cases().countDocuments({ labId, ...filter } as never, mongoOptions());
}

// Rates

export async function listDentalRates(labId: string) {
  const rows = await rates().find({ labId }, mongoOptions()).sort({ name: 1 }).toArray();
  return rows.map((row) => fromDoc<DentalLabRate>(row)!);
}

export async function findDentalRate(labId: string, rateId: string) {
  return fromDoc<DentalLabRate>(await rates().findOne({ _id: rateId, labId }, mongoOptions()));
}

export async function insertDentalRate(row: DentalLabRate) {
  await rates().insertOne(toDoc(row), mongoOptions());
}

/** Takes `count` numbers from the lab's item series and returns the first. */
async function reserveItemNumbers(labId: string, count: number) {
  const row = await counters().findOneAndUpdate({ _id: `${labId}:item` }, { $inc: { seq: count } }, { upsert: true, returnDocument: "after", ...mongoOptions() });
  return (row?.seq ?? count) - count + 1;
}

export const nextDentalItemNo = (labId: string) => reserveItemNumbers(labId, 1);

/**
 * Puts ready items in one lab's own list. Each has a fixed id per lab, so two requests at once
 * never add an item twice, and an item the lab has already edited is left as it is.
 */
export async function addReadyDentalRates(labId: string, items: ({ key: string } & Pick<DentalLabRate, "name" | "material" | "unit">)[]) {
  if (items.length === 0) return;
  const first = await reserveItemNumbers(labId, items.length);
  const createdAt = new Date().toISOString();
  try {
    await rates().bulkWrite(
      items.map(({ key, ...item }, index) => ({
        updateOne: {
          filter: { _id: `${labId}-${key}` },
          update: { $setOnInsert: { labId, ...item, rate: 0, active: true, warrantyMonths: null, itemNo: first + index, needsPrice: true, createdAt } },
          upsert: true,
        },
      })) as never,
      { ordered: false, ...mongoOptions() },
    );
  } catch (error) {
    // Another request added the same item at the same moment.
    if ((error as { code?: number }).code !== 11000) throw error;
  }
}

/** Gives a number to items made before items had one, oldest first. */
export async function numberDentalRates(labId: string, rows: DentalLabRate[]) {
  const waiting = rows.filter((row) => !row.itemNo).sort((a, b) => a.createdAt.localeCompare(b.createdAt));
  if (waiting.length === 0) return;
  const first = await reserveItemNumbers(labId, waiting.length);
  await rates().bulkWrite(
    waiting.map((row, index) => ({ updateOne: { filter: { _id: row.id, labId, itemNo: { $in: [null, 0] } }, update: { $set: { itemNo: first + index } } } })) as never,
    { ordered: false, ...mongoOptions() },
  );
}

export async function updateDentalRate(labId: string, rateId: string, patch: Partial<Omit<DentalLabRate, "id" | "labId" | "createdAt">>) {
  await rates().updateOne({ _id: rateId, labId }, { $set: patch }, mongoOptions());
}

/** Removes an item, and any special price a clinic had for it. */
export async function deleteDentalRate(labId: string, rateId: string) {
  await rates().deleteOne({ _id: rateId, labId }, mongoOptions());
  await clients().updateMany({ labId, [`rateOverrides.${rateId}`]: { $exists: true } } as never, { $unset: { [`rateOverrides.${rateId}`]: "" } } as never, mongoOptions());
}

/** Whether the lab ever had an item: a list it emptied itself is not filled with ready items again. */
export async function hadDentalItems(labId: string) {
  return ((await counters().findOne({ _id: `${labId}:item` }, mongoOptions()))?.seq ?? 0) > 0;
}

// Cases

/** The items of one multi-item order, in item order. */
export async function listDentalOrderItems(labId: string, orderNo: number) {
  const rows = await cases().find({ labId, orderNo } as never, mongoOptions()).sort({ itemNo: 1 }).limit(50).toArray();
  return rows.map((row) => fromDoc<DentalCase>(row)!);
}

/** Every item that went out in one trip (challan), in order then item order. */
export async function listDentalCasesByDispatch(labId: string, dispatchId: string) {
  const snapshot = await collection<{_id:string;labId:string;rows:DentalCase[]}>("dental_trips").findOne({_id:dispatchId,labId},mongoOptions());
  if (snapshot) return snapshot.rows;
  const rows = await cases().find({ labId, "dispatch.id": dispatchId } as never, mongoOptions()).sort({ caseNo: 1 }).limit(200).toArray();
  return rows.map((row) => fromDoc<DentalCase>(row)!);
}

/** Every case made again in place of this one (remakes, warranty replacements, exchanges), oldest first. */
export async function listDentalClaimsOf(labId: string, caseId: string) {
  const rows = await cases().find({ labId, "remakeOf.caseId": caseId } as never, mongoOptions()).sort({ createdAt: 1 }).limit(200).toArray();
  return rows.map((row) => fromDoc<DentalCase>(row)!);
}

export async function listDentalCases(filter: { labId?: string; clientId?: string; status?: DentalCaseStatus[]; uninvoiced?: boolean; draftId?: string }, limit = 0) {
  const query: Record<string, unknown> = {};
  if (filter.labId) query.labId = filter.labId;
  if (filter.clientId) query.clientId = filter.clientId;
  if (filter.status?.length) query.status = { $in: filter.status };
  if (filter.uninvoiced) query.invoiceId = filter.draftId ? { $in: [null, filter.draftId] } : null;
  const rows = await cases().find(query, mongoOptions()).sort({ createdAt: -1 }).limit(limit).toArray();
  return rows.map((row) => fromDoc<DentalCase>(row)!);
}

function escapeRegex(value: string) {
  return value.replace(/[.*+?^${}()|[\]\\]/g, "\\$&");
}

/** Mongo-side case search: narrow first, then the service applies date/warranty and pages. */
export async function queryDentalCasesForSearch(
  filter: {
    labId: string;
    clientId?: string;
    tooth?: number;
    material?: string;
    claims?: boolean;
    /** Only these statuses (the Orders tabs: to accept, on the bench, delivered). */
    statuses?: DentalCaseStatus[];
    /** Needed on or before this day. */
    dueBy?: string;
    /** "CDL-0042": the whole order (all its items). With itemNo: "CDL-0042-2", that one item. */
    orderNo?: number;
    itemNo?: number;
    /** Each word becomes an $and of $or across case fields / matching client / invoice ids. */
    textWords?: string[];
    clientIdsByWord?: string[][];
    invoiceIdsByWord?: string[][];
  },
  limit = 5000,
  skip = 0,
) {
  const and: Record<string, unknown>[] = [{ labId: filter.labId }];
  if (filter.clientId) and.push({ clientId: filter.clientId });
  if (filter.tooth) and.push({ teeth: filter.tooth });
  if (filter.claims) and.push({ remakeOf: { $ne: null } });
  if (filter.statuses?.length) and.push({ status: { $in: filter.statuses } });
  if (filter.dueBy) and.push({ dueDate: { $gt: "", $lte: filter.dueBy } });
  if (filter.orderNo != null) {
    if (filter.itemNo != null) and.push({ orderNo: filter.orderNo, itemNo: filter.itemNo });
    else and.push({ $or: [{ orderNo: filter.orderNo }, { caseNo: filter.orderNo, orderNo: null }] });
  }
  if (filter.material) {
    const rx = { $regex: escapeRegex(filter.material), $options: "i" };
    and.push({ $or: [{ material: rx }, { workName: rx }] });
  }
  const words = filter.textWords ?? [];
  for (let i = 0; i < words.length; i++) {
    const word = words[i]!;
    const rx = { $regex: escapeRegex(word), $options: "i" };
    const ors: Record<string, unknown>[] = [
      { patientName: rx },
      { doctorName: rx },
      { workName: rx },
      { material: rx },
      { shade: rx },
      { notes: rx },
      { "remakeOf.reason": rx },
    ];
    if (/^\d+$/.test(word)) ors.push({ caseNo: Number(word) });
    const clientIds = filter.clientIdsByWord?.[i] ?? [];
    if (clientIds.length) ors.push({ clientId: { $in: clientIds } });
    const invoiceIds = filter.invoiceIdsByWord?.[i] ?? [];
    if (invoiceIds.length) ors.push({ invoiceId: { $in: invoiceIds } });
    and.push({ $or: ors });
  }
  const query = and.length === 1 ? and[0]! : { $and: and };
  const [rows, total] = await Promise.all([
    cases().find(query, mongoOptions()).sort({ createdAt: -1, _id: 1 }).skip(skip).limit(limit).toArray(),
    cases().countDocuments(query, mongoOptions()),
  ]);
  return { rows: rows.map((row) => fromDoc<DentalCase>(row)!), total };
}

/** Invoice numbers for the cases on one page — avoids loading every invoice for the lab. */
export async function dentalInvoiceNosByIds(ids: string[]) {
  const unique = [...new Set(ids.filter(Boolean))];
  if (!unique.length) return new Map<string, string>();
  const rows = await invoices()
    .find({ _id: { $in: unique } } as never, { ...mongoOptions(), projection: { invoiceNo: 1 } })
    .toArray();
  return new Map(rows.map((row) => [String(row._id), String((row as { invoiceNo?: string }).invoiceNo ?? "")]));
}

/** Invoice ids whose number matches a search word (capped). */
export async function findDentalInvoiceIdsByNo(labId: string, needle: string, limit = 40) {
  const q = needle.trim();
  if (!q) return [] as string[];
  const rows = await invoices()
    .find({ labId, invoiceNo: { $regex: escapeRegex(q), $options: "i" } } as never, { ...mongoOptions(), projection: { _id: 1 } })
    .limit(limit)
    .toArray();
  return rows.map((row) => String(row._id));
}

export async function findDentalCase(id: string) {
  return fromDoc<DentalCase>(await cases().findOne({ _id: id }, mongoOptions()));
}

export async function insertDentalCase(row: DentalCase) {
  await cases().insertOne(toDoc(row), mongoOptions());
}

export async function updateDentalCase(id: string, patch: Partial<Omit<DentalCase, "id" | "labId" | "createdAt">>, push?: { timeline?: DentalCaseEvent; files?: DentalCaseFile }) {
  const update: Record<string, unknown> = { $set: { ...patch, updatedAt: new Date().toISOString() } };
  if (push && (push.timeline || push.files)) update.$push = { ...(push.timeline ? { timeline: push.timeline } : {}), ...(push.files ? { files: push.files } : {}) };
  await cases().updateOne({ _id: id }, update, mongoOptions());
}

/** Marks cases as billed on an invoice, or frees them again (invoiceId null). Only unbilled cases are taken. */
export async function setCasesInvoice(labId: string, caseIds: string[], invoiceId: string | null, onlyFromInvoice?: string) {
  if (caseIds.length === 0) return 0;
  const result = await cases().updateMany(
    { _id: { $in: caseIds }, labId, invoiceId: onlyFromInvoice ?? null },
    { $set: { invoiceId, updatedAt: new Date().toISOString() } },
    mongoOptions(),
  );
  return result.modifiedCount;
}

// Case files

export async function insertDentalFile(input: { id: string; labId: string; caseId: string; fileName: string; contentType: string; data: Buffer; uploadedBy: string }) {
  const uploadedAt = new Date().toISOString();
  await files().insertOne(
    { _id: input.id, labId: input.labId, caseId: input.caseId, fileName: input.fileName, contentType: input.contentType, size: input.data.length, data: new Binary(input.data), uploadedAt, uploadedBy: input.uploadedBy },
    mongoOptions(),
  );
  return { id: input.id, fileName: input.fileName, contentType: input.contentType, size: input.data.length, uploadedAt };
}

export async function findDentalFile(caseId: string, fileId: string) {
  const row = await files().findOne({ _id: fileId, caseId }, mongoOptions());
  if (!row) return null;
  return { fileName: row.fileName, contentType: row.contentType, data: Buffer.from(row.data.buffer) };
}

// Invoices

export async function listDentalInvoices(filter: { labId?: string; clientId?: string }, limit = 0) {
  const query: Record<string, unknown> = {};
  if (filter.labId) query.labId = filter.labId;
  if (filter.clientId) query.clientId = filter.clientId;
  const rows = await invoices().find(query, mongoOptions()).sort({ invoiceDate: -1, createdAt: -1 }).limit(limit).toArray();
  return rows.map((row) => fromDoc<DentalInvoice>(row)!);
}

export type DentalInvoiceView = "all" | "unpaid" | "overdue" | "draft" | "paid" | "cancelled";
const LIVE_BILL = { status: { $nin: ["draft", "cancelled"] } };
const overdueBill = (today: string) => ({ status: { $in: ["sent", "partially_paid"] }, balance: { $gt: 0 }, dueDate: { $gt: "", $lt: today } });

/** One page of the lab's bills, newest first, and how many match in all. */
export async function pageDentalInvoices(
  filter: { labId: string; clientId?: string; view?: DentalInvoiceView; today: string; q?: string; clientIdsByName?: string[] },
  skip: number,
  limit: number,
) {
  const and: Record<string, unknown>[] = [{ labId: filter.labId }];
  if (filter.clientId) and.push({ clientId: filter.clientId });
  if (filter.view === "unpaid") and.push({ ...LIVE_BILL, balance: { $gt: 0 } });
  else if (filter.view === "overdue") and.push(overdueBill(filter.today));
  else if (filter.view && filter.view !== "all") and.push({ status: filter.view });
  if (filter.q) and.push({ $or: [{ invoiceNo: { $regex: escapeRegex(filter.q), $options: "i" } }, { clientId: { $in: filter.clientIdsByName ?? [] } }] });
  const query = { $and: and } as never;
  const [rows, total] = await Promise.all([
    invoices().find(query, mongoOptions()).sort({ invoiceDate: -1, createdAt: -1, _id: 1 }).skip(skip).limit(limit).toArray(),
    invoices().countDocuments(query, mongoOptions()),
  ]);
  return { rows: rows.map((row) => fromDoc<DentalInvoice>(row)!), total };
}

/** What each clinic was billed and still owes, added up in the database. Drafts and cancelled bills do not count. */
export async function dentalDuesByClient(labId: string, today: string, clientId?: string) {
  const overdue = { $and: [{ $gt: ["$balance", 0] }, { $in: ["$status", ["sent", "partially_paid"]] }, { $gt: ["$dueDate", ""] }, { $lt: ["$dueDate", today] }] };
  const rows = await invoices()
    .aggregate<{ _id: string; bills: number; billed: number; owes: number; unpaid: number; overdue: number; overdueBills: number }>(
      [
        { $match: { labId, ...(clientId ? { clientId } : {}), ...LIVE_BILL } },
        {
          $group: {
            _id: "$clientId",
            bills: { $sum: 1 },
            billed: { $sum: "$total" },
            owes: { $sum: "$balance" },
            unpaid: { $sum: { $cond: [{ $gt: ["$balance", 0] }, 1, 0] } },
            overdue: { $sum: { $cond: [overdue, "$balance", 0] } },
            overdueBills: { $sum: { $cond: [overdue, 1, 0] } },
          },
        },
      ],
      mongoOptions(),
    )
    .toArray();
  return new Map(rows.map(({ _id, ...row }) => [_id, row]));
}

/** Money received on bills in one month ("2026-12"). A write-off is not money. */
export async function dentalPaymentsInMonth(labId: string, month: string) {
  const [row] = await invoices()
    .aggregate<{ sum: number }>(
      [
        { $match: { labId, "payments.date": { $gte: month, $lt: `${month}~` } } },
        { $unwind: "$payments" },
        { $match: { "payments.date": { $gte: month, $lt: `${month}~` }, "payments.nonCash": { $ne: true } } },
        { $group: { _id: null, sum: { $sum: "$payments.amount" } } },
      ],
      mongoOptions(),
    )
    .toArray();
  return row?.sum ?? 0;
}

export async function countDentalInvoices(labId: string) {
  return invoices().countDocuments({ labId } as never, mongoOptions());
}

export async function findDentalInvoice(id: string) {
  return fromDoc<DentalInvoice>(await invoices().findOne({ _id: id }, mongoOptions()));
}

export async function insertDentalInvoice(row: DentalInvoice) {
  await invoices().insertOne(toDoc(row), mongoOptions());
}

export async function updateDentalInvoice(id: string, patch: Partial<Omit<DentalInvoice, "id" | "labId" | "createdAt">>) {
  await invoices().updateOne({ _id: id }, { $set: { ...patch, updatedAt: new Date().toISOString() } }, mongoOptions());
}

export async function deleteDentalInvoice(id: string) {
  await invoices().deleteOne({ _id: id }, mongoOptions());
}

export async function ensureDentalLabIndexes() {
  await clients().createIndex({ labId: 1, name: 1 });
  await rates().createIndex({ labId: 1, name: 1 });
  await cases().createIndex({ labId: 1, createdAt: -1 });
  await cases().createIndex({ labId: 1, clientId: 1, createdAt: -1 });
  await cases().createIndex({ labId: 1, teeth: 1 });
  await cases().createIndex({ labId: 1, caseNo: 1 }, { unique: true });
  await cases().createIndex({ labId: 1, "dispatch.id": 1 }, { partialFilterExpression: { "dispatch.id": { $type: "string" } } });
  await invoices().createIndex({ labId: 1, invoiceDate: -1 });
  await invoices().createIndex({ labId: 1, clientId: 1, invoiceDate: -1 });
  await cases().createIndex({ labId: 1, rateId: 1 });
  await invoices().createIndex({ labId: 1, invoiceNo: 1 }, { unique: true });
  await files().createIndex({ caseId: 1 });
  // Each lab's short code is its own, so an order id ("CDL-0042") names one case in all of ClinicTurn.
  await profiles().createIndex({ labCode: 1 }, { unique: true, partialFilterExpression: { labCode: { $type: "string" } } });
}
