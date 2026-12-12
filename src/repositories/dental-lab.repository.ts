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
  address: string | null;
  /** Rates for this clinic instead of the price list's: rate id → rupees per unit. */
  rateOverrides: Record<string, number>;
  active: boolean;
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
  reason: string;
  fault: DentalRemakeFault;
  chargeable: boolean;
};

export type DentalCase = {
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
  /** Set when this case is a remake of an earlier one. */
  remakeOf?: DentalRemake | null;
  /** The case numbers made again in place of this one. */
  remadeAs?: number[];
  createdAt: string;
  updatedAt: string;
};

export type DentalInvoiceItem = {
  caseId: string | null;
  caseNo: number | null;
  service: string;
  details: string | null;
  deliveryDate: string | null;
  units: number;
  rate: number;
  amount: number;
};

export type DentalInvoicePayment = {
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
  id: string;
  labId: string;
  clientId: string;
  invoiceNo: string;
  invoiceDate: string;
  dueDate: string | null;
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
  /** Brand colour for the letterhead, table head and totals, as #rrggbb. */
  accent: string;
  /** Logo and name on the left, or centred at the top. */
  layout: "left" | "center";
  /** A line under the lab's name, e.g. "Crowns · Bridges · Dentures". */
  tagline: string | null;
  /** Printed under the payment details: bank name, account, IFSC. */
  bankDetails: string | null;
  /** Terms printed at the bottom of every invoice. */
  terms: string | null;
  /** The name above "Authorised signature". */
  signatory: string | null;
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

export type DentalLabProfile = { labId: string; materials: string[]; invoice: DentalInvoiceStyle; automation: DentalLabAutomation; runs: DentalAutomationRuns; updatedAt: string };

export const DEFAULT_DENTAL_MATERIALS = ["Zirconia", "E-max (lithium disilicate)", "PFM (porcelain fused to metal)", "Metal (Ni-Cr)", "Cobalt chrome", "Acrylic", "Flexible (Valplast)", "PMMA (temporary)", "Composite", "Wax"];

export const DEFAULT_DENTAL_INVOICE_STYLE: DentalInvoiceStyle = { accent: "#1d4d3f", layout: "left", tagline: null, bankDetails: null, terms: null, signatory: null, autoReminders: false };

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
    invoice: { ...DEFAULT_DENTAL_INVOICE_STYLE, ...(row?.invoice ?? {}) },
    automation: { ...DEFAULT_DENTAL_AUTOMATION, ...(row?.automation ?? {}) },
    runs: row?.runs ?? {},
    updatedAt: row?.updatedAt ?? "",
  };
}

export async function saveDentalLabProfile(labId: string, patch: { materials?: string[]; invoice?: DentalInvoiceStyle; automation?: DentalLabAutomation }) {
  const current = await findDentalLabProfile(labId);
  await profiles().updateOne(
    { _id: labId },
    { $set: { materials: patch.materials ?? current.materials, invoice: patch.invoice ?? current.invoice, automation: patch.automation ?? current.automation, updatedAt: new Date().toISOString() } },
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

export async function insertDentalClient(row: DentalLabClient) {
  await clients().insertOne(toDoc(row), mongoOptions());
}

export async function updateDentalClient(labId: string, clientId: string, patch: Partial<Omit<DentalLabClient, "id" | "labId" | "createdAt" | "createdBy">>) {
  await clients().updateOne({ _id: clientId, labId }, { $set: patch }, mongoOptions());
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

export async function updateDentalRate(labId: string, rateId: string, patch: Partial<Omit<DentalLabRate, "id" | "labId" | "createdAt">>) {
  await rates().updateOne({ _id: rateId, labId }, { $set: patch }, mongoOptions());
}

// Cases

export async function listDentalCases(filter: { labId?: string; clientId?: string; status?: DentalCaseStatus[]; uninvoiced?: boolean }, limit = 300) {
  const query: Record<string, unknown> = {};
  if (filter.labId) query.labId = filter.labId;
  if (filter.clientId) query.clientId = filter.clientId;
  if (filter.status?.length) query.status = { $in: filter.status };
  if (filter.uninvoiced) query.invoiceId = null;
  const rows = await cases().find(query, mongoOptions()).sort({ createdAt: -1 }).limit(limit).toArray();
  return rows.map((row) => fromDoc<DentalCase>(row)!);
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

export async function listDentalInvoices(filter: { labId?: string; clientId?: string }, limit = 300) {
  const query: Record<string, unknown> = {};
  if (filter.labId) query.labId = filter.labId;
  if (filter.clientId) query.clientId = filter.clientId;
  const rows = await invoices().find(query, mongoOptions()).sort({ invoiceDate: -1, createdAt: -1 }).limit(limit).toArray();
  return rows.map((row) => fromDoc<DentalInvoice>(row)!);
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

export async function ensureDentalLabIndexes() {
  await clients().createIndex({ labId: 1, name: 1 });
  await rates().createIndex({ labId: 1, name: 1 });
  await cases().createIndex({ labId: 1, createdAt: -1 });
  await cases().createIndex({ labId: 1, caseNo: 1 }, { unique: true });
  await invoices().createIndex({ labId: 1, invoiceDate: -1 });
  await invoices().createIndex({ labId: 1, invoiceNo: 1 }, { unique: true });
  await files().createIndex({ caseId: 1 });
}
