import { collection, mongoOptions } from "../db/database.ts";
import type { ReadingKind } from "../lib/care-schedules.ts";

/**
 * Specialty care kept per patient (a child's vaccines and growth, a pregnancy, home readings),
 * treatment plans with sittings, packages and memberships, the clinic's medicine stock, and
 * staff attendance. Each is a small collection scoped by clinicId.
 */

export type GrowthEntry = { date: string; weightKg: number | null; heightCm: number | null; headCm: number | null };

export type HomeReading = {
  id: string;
  at: string;
  kind: ReadingKind;
  value: number;
  value2: number | null;
  label: string | null;
  source: "whatsapp" | "desk";
  high: boolean;
};

export type Insurance = {
  insurer: string;
  policyNo: string;
  tpa: string | null;
  validTill: string | null;
  sumInsured: number | null;
  cashless: boolean;
  note: string | null;
};

export type Claim = {
  id: string;
  date: string;
  amount: number;
  approved: number | null;
  claimNo: string | null;
  status: "draft" | "submitted" | "query" | "approved" | "rejected" | "paid";
  note: string | null;
  updatedAt: string;
};

/** Ayushman Bharat Health Account: the 14-digit number and/or the address (name@abdm). */
export type Abha = { number: string | null; address: string | null };

export type PatientCare = {
  clinicId: string;
  patientId: string;
  insurance: Insurance | null;
  claims: Claim[];
  abha: Abha | null;
  child: { dob: string; given: Record<string, { givenOn: string; note: string | null }>; growth: GrowthEntry[] } | null;
  pregnancy: { lmp: string; scansDone: Record<string, string>; note: string | null; closedOn: string | null } | null;
  readings: HomeReading[];
  /** WhatsApp reminders for vaccines, scans and sittings. */
  remindersOn: boolean;
  /** Reminders already sent, so each goes once ("vaccine:mmr1"). */
  reminded: string[];
  /** The doctor whose name goes on reminders. */
  doctorId: string | null;
  updatedAt: string;
};

type CareDoc = PatientCare & { _id: string };

const careId = (clinicId: string, patientId: string) => `${clinicId}:${patientId}`;
const MAX_READINGS = 400;

export const emptyCare = (clinicId: string, patientId: string): PatientCare => ({
  clinicId,
  patientId,
  insurance: null,
  claims: [],
  abha: null,
  child: null,
  pregnancy: null,
  readings: [],
  remindersOn: true,
  reminded: [],
  doctorId: null,
  updatedAt: new Date(0).toISOString(),
});

export async function findPatientCare(clinicId: string, patientId: string): Promise<PatientCare> {
  const row = await collection<CareDoc>("patient_care").findOne({ _id: careId(clinicId, patientId) }, mongoOptions());
  if (!row) return emptyCare(clinicId, patientId);
  const { _id, ...rest } = row;
  return { ...emptyCare(clinicId, patientId), ...rest };
}

export async function savePatientCare(care: Omit<PatientCare, "readings" | "updatedAt">) {
  const { clinicId, patientId, ...rest } = care;
  await collection<CareDoc>("patient_care").updateOne(
    { _id: careId(clinicId, patientId) },
    { $set: { ...rest, clinicId, patientId, updatedAt: new Date().toISOString() }, $setOnInsert: { readings: [] } },
    { ...mongoOptions(), upsert: true },
  );
}

export async function addHomeReading(clinicId: string, patientId: string, reading: HomeReading) {
  await collection<CareDoc>("patient_care").updateOne(
    { _id: careId(clinicId, patientId) },
    {
      $push: { readings: { $each: [reading], $slice: -MAX_READINGS } },
      $set: { updatedAt: new Date().toISOString() },
      $setOnInsert: { clinicId, patientId, child: null, pregnancy: null, insurance: null, claims: [], abha: null, remindersOn: true, reminded: [], doctorId: null },
    },
    { ...mongoOptions(), upsert: true },
  );
}

export async function removeHomeReading(clinicId: string, patientId: string, readingId: string) {
  await collection<CareDoc>("patient_care").updateOne({ _id: careId(clinicId, patientId) }, { $pull: { readings: { id: readingId } } }, mongoOptions());
}

export async function markCareReminded(clinicId: string, patientId: string, key: string) {
  const result = await collection<CareDoc>("patient_care").updateOne(
    { _id: careId(clinicId, patientId), reminded: { $ne: key } },
    { $push: { reminded: key } },
    mongoOptions(),
  );
  return result.modifiedCount > 0;
}

/** Patients with a child chart or an open pregnancy and reminders on: the reminder run's list. */
export async function listCareForReminders(clinicId: string) {
  const rows = await collection<CareDoc>("patient_care")
    .find({ clinicId, remindersOn: true, $or: [{ child: { $ne: null } }, { "pregnancy.closedOn": null, pregnancy: { $ne: null } }] } as never, mongoOptions())
    .limit(5000)
    .toArray();
  return rows.map(({ _id, ...rest }) => ({ ...emptyCare(clinicId, rest.patientId), ...rest }));
}

/** Readings flagged high in the last days, newest first, for the doctor's dashboard. */
export async function listRecentHighReadings(clinicId: string, sinceIso: string) {
  const rows = await collection<CareDoc>("patient_care")
    .find({ clinicId, readings: { $elemMatch: { high: true, at: { $gte: sinceIso } } } } as never, { ...mongoOptions(), projection: { patientId: 1, readings: 1 } })
    .limit(200)
    .toArray();
  return rows.flatMap((row) => row.readings.filter((reading) => reading.high && reading.at >= sinceIso).map((reading) => ({ patientId: row.patientId, ...reading })));
}

// ---------------------------------------------------------------------------------------------
// Treatment plans (dental, physio): a fixed number of sittings, a total fee, payments per sitting.
// ---------------------------------------------------------------------------------------------

export type Sitting = { id: string; date: string; note: string | null; paid: number };

export type TreatmentPlan = {
  id: string;
  clinicId: string;
  patientId: string;
  patientName: string;
  doctorId: string | null;
  title: string;
  totalSittings: number;
  fee: number;
  sittings: Sitting[];
  /** Advance paid when the plan was agreed. */
  advance: number;
  nextDate: string | null;
  status: "active" | "done" | "stopped";
  note: string | null;
  reminded: string[];
  createdAt: string;
  updatedAt: string;
};

type PlanDoc = Omit<TreatmentPlan, "id"> & { _id: string };
const toPlan = ({ _id, ...rest }: PlanDoc): TreatmentPlan => ({ id: _id, ...rest });

export async function listPatientPlans(clinicId: string, patientId: string) {
  const rows = await collection<PlanDoc>("treatment_plans").find({ clinicId, patientId }, mongoOptions()).sort({ createdAt: -1 }).limit(50).toArray();
  return rows.map(toPlan);
}

export async function listActivePlans(clinicId: string) {
  const rows = await collection<PlanDoc>("treatment_plans").find({ clinicId, status: "active" }, mongoOptions()).sort({ nextDate: 1 }).limit(500).toArray();
  return rows.map(toPlan);
}

export async function findPlan(clinicId: string, id: string) {
  const row = await collection<PlanDoc>("treatment_plans").findOne({ _id: id, clinicId }, mongoOptions());
  return row ? toPlan(row) : undefined;
}

export async function savePlan(plan: TreatmentPlan) {
  const { id, ...rest } = plan;
  await collection<PlanDoc>("treatment_plans").replaceOne({ _id: id, clinicId: plan.clinicId }, rest, { ...mongoOptions(), upsert: true });
}

export async function markPlanReminded(clinicId: string, id: string, key: string) {
  const result = await collection<PlanDoc>("treatment_plans").updateOne({ _id: id, clinicId, reminded: { $ne: key } }, { $push: { reminded: key } }, mongoOptions());
  return result.modifiedCount > 0;
}

// ---------------------------------------------------------------------------------------------
// Packages (what the clinic sells) and memberships (a package sold to a patient or family).
// ---------------------------------------------------------------------------------------------

export type CarePackage = {
  id: string;
  clinicId: string;
  name: string;
  price: number;
  /** Free visits included; null means unlimited within validity. */
  visits: number | null;
  validityDays: number;
  /** People one membership covers (1 for a single patient, 4 for a family card). */
  members: number;
  /** Discount on other paid services, percent. */
  discountPercent: number;
  description: string | null;
  active: boolean;
  createdAt: string;
};

type PackageDoc = Omit<CarePackage, "id"> & { _id: string };
const toPackage = ({ _id, ...rest }: PackageDoc): CarePackage => ({ id: _id, ...rest });

export async function listPackages(clinicId: string) {
  const rows = await collection<PackageDoc>("care_packages").find({ clinicId }, mongoOptions()).sort({ active: -1, price: 1 }).limit(100).toArray();
  return rows.map(toPackage);
}

export async function findPackage(clinicId: string, id: string) {
  const row = await collection<PackageDoc>("care_packages").findOne({ _id: id, clinicId }, mongoOptions());
  return row ? toPackage(row) : undefined;
}

export async function savePackage(input: CarePackage) {
  const { id, ...rest } = input;
  await collection<PackageDoc>("care_packages").replaceOne({ _id: id, clinicId: input.clinicId }, rest, { ...mongoOptions(), upsert: true });
}

export type MembershipUse = { id: string; date: string; memberName: string; note: string | null; by: string };

export type Membership = {
  id: string;
  clinicId: string;
  packageId: string;
  packageName: string;
  holderPatientId: string;
  holderName: string;
  phoneLast4: string;
  memberNames: string[];
  startsOn: string;
  endsOn: string;
  visitsTotal: number | null;
  uses: MembershipUse[];
  discountPercent: number;
  price: number;
  paidMode: "cash" | "upi" | "card" | "other";
  status: "active" | "cancelled";
  createdAt: string;
  createdBy: string;
};

type MembershipDoc = Omit<Membership, "id"> & { _id: string };
const toMembership = ({ _id, ...rest }: MembershipDoc): Membership => ({ id: _id, ...rest });

/** Dashboard totals are independent of the bounded list shown beneath them. */
export async function membershipSummary(clinicId: string, today: string, soon: string, timezone: string) {
  const [row] = await collection<MembershipDoc>("memberships").aggregate<{
    active: number; expiringSoon: number; soldThisMonth: number;
  }>([
    { $match: { clinicId } },
    { $set: {
      isActive: { $and: [
        { $ne: ["$status", "cancelled"] }, { $gte: ["$endsOn", today] },
        { $or: [{ $eq: [{ $ifNull: ["$visitsTotal", null] }, null] }, { $lt: [{ $size: { $ifNull: ["$uses", []] } }, "$visitsTotal"] }] },
      ] },
      saleMonth: { $dateToString: { date: { $convert: { input: "$createdAt", to: "date", onError: null } }, format: "%Y-%m", timezone } },
    } },
    { $group: { _id: null,
      active: { $sum: { $cond: ["$isActive", 1, 0] } },
      expiringSoon: { $sum: { $cond: [{ $and: ["$isActive", { $lte: ["$endsOn", soon] }] }, 1, 0] } },
      soldThisMonth: { $sum: { $cond: [{ $and: [{ $eq: ["$saleMonth", today.slice(0, 7)] }, { $ne: ["$status", "cancelled"] }] }, "$price", 0] } },
    } },
    { $project: { _id: 0 } },
  ], mongoOptions()).toArray();
  return row ?? { active: 0, expiringSoon: 0, soldThisMonth: 0 };
}

export async function listMemberships(clinicId: string) {
  const rows = await collection<MembershipDoc>("memberships").find({ clinicId }, mongoOptions()).sort({ createdAt: -1 }).limit(500).toArray();
  return rows.map(toMembership);
}

export async function listPatientMemberships(clinicId: string, patientId: string) {
  const rows = await collection<MembershipDoc>("memberships").find({ clinicId, holderPatientId: patientId }, mongoOptions()).sort({ createdAt: -1 }).limit(20).toArray();
  return rows.map(toMembership);
}

export async function findMembership(clinicId: string, id: string) {
  const row = await collection<MembershipDoc>("memberships").findOne({ _id: id, clinicId }, mongoOptions());
  return row ? toMembership(row) : undefined;
}

export async function saveMembership(input: Membership) {
  const { id, ...rest } = input;
  await collection<MembershipDoc>("memberships").replaceOne({ _id: id, clinicId: input.clinicId }, rest, { ...mongoOptions(), upsert: true });
}

/** One visit off the card, only while visits are left: two desks tapping at once use one each. */
export async function useMembershipVisit(clinicId: string, id: string, use: MembershipUse, visitsTotal: number | null) {
  const filter: Record<string, unknown> = { _id: id, clinicId, status: "active" };
  if (visitsTotal != null) filter[`uses.${visitsTotal - 1}`] = { $exists: false };
  const result = await collection<MembershipDoc>("memberships").updateOne(filter as never, { $push: { uses: use } }, mongoOptions());
  return result.modifiedCount > 0;
}

// ---------------------------------------------------------------------------------------------
// Pharmacy stock: one row per medicine, every change kept as a move.
// ---------------------------------------------------------------------------------------------

export type StockItem = {
  id: string;
  clinicId: string;
  name: string;
  nameKey: string;
  unit: string;
  stock: number;
  reorderAt: number;
  /** Selling price per unit. */
  price: number;
  batch: string | null;
  expiry: string | null;
  active: boolean;
  updatedAt: string;
};

type StockDoc = Omit<StockItem, "id"> & { _id: string };
const toItem = ({ _id, ...rest }: StockDoc): StockItem => ({ id: _id, ...rest });

export async function listStock(clinicId: string) {
  const rows = await collection<StockDoc>("pharmacy_items").find({ clinicId, active: true }, mongoOptions()).sort({ nameKey: 1 }).limit(2000).toArray();
  return rows.map(toItem);
}

export async function stockTotals(clinicId: string, expiryCutoff: string) {
  const [row] = await collection<StockDoc>("pharmacy_items").aggregate<{
    items: number; low: number; expiring: number; stockValue: number;
  }>([
    { $match: { clinicId, active: true } },
    { $group: {
      _id: null, items: { $sum: 1 },
      low: { $sum: { $cond: [{ $lte: ["$stock", "$reorderAt"] }, 1, 0] } },
      expiring: { $sum: { $cond: [{ $and: [{ $gt: ["$expiry", ""] }, { $lte: ["$expiry", expiryCutoff] }] }, 1, 0] } },
      stockValue: { $sum: { $multiply: ["$stock", "$price"] } },
    } },
    { $project: { _id: 0 } },
  ], mongoOptions()).toArray();
  return row ?? { items: 0, low: 0, expiring: 0, stockValue: 0 };
}

export async function findStockItem(clinicId: string, id: string) {
  const row = await collection<StockDoc>("pharmacy_items").findOne({ _id: id, clinicId }, mongoOptions());
  return row ? toItem(row) : undefined;
}

export async function findStockByName(clinicId: string, nameKey: string) {
  const row = await collection<StockDoc>("pharmacy_items").findOne({ clinicId, nameKey, active: true }, mongoOptions());
  return row ? toItem(row) : undefined;
}

export async function saveStockItem(item: StockItem) {
  const { id, ...rest } = item;
  await collection<StockDoc>("pharmacy_items").replaceOne({ _id: id, clinicId: item.clinicId }, rest, { ...mongoOptions(), upsert: true });
}

/** Changes the count in one step; a sale never takes stock below zero. */
export async function changeStock(clinicId: string, id: string, delta: number) {
  const filter: Record<string, unknown> = { _id: id, clinicId, active: true };
  if (delta < 0) filter.stock = { $gte: -delta };
  const row = await collection<StockDoc>("pharmacy_items").findOneAndUpdate(
    filter as never,
    { $inc: { stock: delta }, $set: { updatedAt: new Date().toISOString() } },
    { ...mongoOptions(), returnDocument: "after" },
  );
  return row ? toItem(row) : undefined;
}

export type StockMove = {
  id: string;
  clinicId: string;
  itemId: string;
  itemName: string;
  qty: number;
  reason: "purchase" | "sale" | "adjust" | "expired";
  amount: number;
  note: string | null;
  patientName: string | null;
  at: string;
  byName: string;
};

type MoveDoc = Omit<StockMove, "id"> & { _id: string };

export async function insertStockMove(move: StockMove) {
  const { id, ...rest } = move;
  await collection<MoveDoc>("pharmacy_moves").insertOne({ _id: id, ...rest }, mongoOptions());
}

export async function stockSales(clinicId: string, since: string, yesterday: string, timezone: string) {
  const [row] = await collection<MoveDoc>("pharmacy_moves").aggregate<{ salesThisMonth: number; salesRecent: number }>([
    { $match: { clinicId, at: { $gte: since }, reason: "sale" } },
    { $group: {
      _id: null,
      salesThisMonth: { $sum: "$amount" },
      salesRecent: { $sum: { $cond: [
        { $gte: [{ $dateToString: { date: { $toDate: "$at" }, format: "%Y-%m-%d", timezone } }, yesterday] },
        "$amount", 0,
      ] } },
    } },
    { $project: { _id: 0 } },
  ], mongoOptions()).toArray();
  return row ?? { salesThisMonth: 0, salesRecent: 0 };
}

export async function listStockMoves(clinicId: string, sinceIso: string) {
  const rows = await collection<MoveDoc>("pharmacy_moves").find({ clinicId, at: { $gte: sinceIso } }, mongoOptions()).sort({ at: -1 }).limit(300).toArray();
  return rows.map(({ _id, ...rest }): StockMove => ({ id: _id, ...rest }));
}

// ---------------------------------------------------------------------------------------------
// Staff attendance: one row per person per day.
// ---------------------------------------------------------------------------------------------

export type AttendanceDay = {
  clinicId: string;
  staffId: string;
  staffName: string;
  role: string;
  date: string;
  inAt: string | null;
  outAt: string | null;
  /** Leave or absence the owner marked. */
  mark: "present" | "leave" | "absent" | "half";
  note: string | null;
};

type AttendanceDoc = AttendanceDay & { _id: string };
const attendanceId = (clinicId: string, staffId: string, date: string) => `${clinicId}:${staffId}:${date}`;

export async function findAttendance(clinicId: string, staffId: string, date: string) {
  const row = await collection<AttendanceDoc>("attendance").findOne({ _id: attendanceId(clinicId, staffId, date) }, mongoOptions());
  if (!row) return undefined;
  const { _id, ...rest } = row;
  return rest as AttendanceDay;
}

export async function saveAttendance(day: AttendanceDay) {
  await collection<AttendanceDoc>("attendance").updateOne(
    { _id: attendanceId(day.clinicId, day.staffId, day.date) },
    { $set: day },
    { ...mongoOptions(), upsert: true },
  );
}

export async function listAttendance(clinicId: string, from: string, to: string) {
  const rows = await collection<AttendanceDoc>("attendance").find({ clinicId, date: { $gte: from, $lte: to } }, mongoOptions()).sort({ date: 1 }).limit(5000).toArray();
  return rows.map(({ _id, ...rest }) => rest as AttendanceDay);
}

// ---------------------------------------------------------------------------------------------
// Video consults: one meeting room per visit.
// ---------------------------------------------------------------------------------------------

type TeleconsultDoc = { _id: string; clinicId: string; url: string; createdAt: string; createdBy: string };

export async function findTeleconsult(clinicId: string, appointmentId: string) {
  return (await collection<TeleconsultDoc>("teleconsults").findOne({ _id: appointmentId, clinicId }, mongoOptions())) ?? undefined;
}

/** The first link made for a visit wins, so two taps never give the doctor and patient different rooms. */
export async function claimTeleconsult(doc: TeleconsultDoc) {
  await collection<TeleconsultDoc>("teleconsults").updateOne({ _id: doc._id }, { $setOnInsert: doc }, { ...mongoOptions(), upsert: true });
  return (await findTeleconsult(doc.clinicId, doc._id))!;
}
