import { randomUUID } from "node:crypto";
import { collection, mongoOptions } from "../db/database.ts";

export type DoctorPayoutRecord = {
  id: string;
  clinicId: string;
  doctorId: string;
  fromDate: string;
  toDate: string;
  grossInr: number;
  sharePercent: number;
  doctorShareInr: number;
  amountPaidInr: number;
  note: string | null;
  paidAt: string;
  paidBy: string;
};

type DoctorPayoutDoc = {
  _id: string;
  clinicId: string;
  doctorId: string;
  fromDate: string;
  toDate: string;
  grossInr: number;
  sharePercent: number;
  doctorShareInr: number;
  amountPaidInr: number;
  note?: string | null;
  paidAt: string;
  paidBy: string;
};

function map(row: DoctorPayoutDoc): DoctorPayoutRecord {
  return {
    id: row._id,
    clinicId: row.clinicId,
    doctorId: row.doctorId,
    fromDate: row.fromDate,
    toDate: row.toDate,
    grossInr: row.grossInr,
    sharePercent: row.sharePercent,
    doctorShareInr: row.doctorShareInr,
    amountPaidInr: row.amountPaidInr,
    note: row.note ?? null,
    paidAt: row.paidAt,
    paidBy: row.paidBy,
  };
}

export async function insertDoctorPayout(input: {
  clinicId: string;
  doctorId: string;
  fromDate: string;
  toDate: string;
  grossInr: number;
  sharePercent: number;
  doctorShareInr: number;
  amountPaidInr: number;
  note?: string | null;
  paidBy: string;
}) {
  const id = randomUUID();
  const paidAt = new Date().toISOString();
  await collection<DoctorPayoutDoc>("doctor_payouts").insertOne(
    {
      _id: id,
      clinicId: input.clinicId,
      doctorId: input.doctorId,
      fromDate: input.fromDate,
      toDate: input.toDate,
      grossInr: input.grossInr,
      sharePercent: input.sharePercent,
      doctorShareInr: input.doctorShareInr,
      amountPaidInr: input.amountPaidInr,
      note: input.note?.trim().slice(0, 200) || null,
      paidAt,
      paidBy: input.paidBy,
    },
    mongoOptions(),
  );
  return findDoctorPayout(input.clinicId, id);
}

export async function findDoctorPayout(clinicId: string, id: string) {
  const row = await collection<DoctorPayoutDoc>("doctor_payouts").findOne({ _id: id, clinicId }, mongoOptions());
  return row ? map(row) : null;
}

export async function listDoctorPayouts(
  clinicId: string,
  filter: { doctorId?: string; fromDate?: string; toDate?: string },
) {
  const query: Record<string, unknown> = { clinicId };
  if (filter.doctorId) query.doctorId = filter.doctorId;
  if (filter.fromDate && filter.toDate) {
    query.fromDate = { $lte: filter.toDate };
    query.toDate = { $gte: filter.fromDate };
  }
  const rows = await collection<DoctorPayoutDoc>("doctor_payouts")
    .find(query, { ...mongoOptions(), sort: { paidAt: -1 }, limit: 200 })
    .toArray();
  return rows.map(map);
}

/** Sum of amounts already marked paid that overlap this period for a doctor. */
export async function sumPaidOverlapping(
  clinicId: string,
  doctorId: string,
  fromDate: string,
  toDate: string,
) {
  const rows = await collection<DoctorPayoutDoc>("doctor_payouts")
    .find(
      {
        clinicId,
        doctorId,
        fromDate: { $lte: toDate },
        toDate: { $gte: fromDate },
      },
      mongoOptions(),
    )
    .toArray();
  return rows.reduce((sum, row) => sum + (row.amountPaidInr || 0), 0);
}

/** Idempotent mark-paid: same period + amount within the last 2 minutes (double-click / retry). */
export async function findIdenticalRecentPayout(
  clinicId: string,
  doctorId: string,
  fromDate: string,
  toDate: string,
  amountPaidInr: number,
) {
  const since = new Date(Date.now() - 2 * 60_000).toISOString();
  const row = await collection<DoctorPayoutDoc>("doctor_payouts").findOne(
    {
      clinicId,
      doctorId,
      fromDate,
      toDate,
      amountPaidInr,
      paidAt: { $gte: since },
    },
    { ...mongoOptions(), sort: { paidAt: -1 } },
  );
  return row ? map(row) : null;
}
