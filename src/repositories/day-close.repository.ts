import { randomUUID } from "node:crypto";
import { collection, mongoOptions } from "../db/database.ts";

export type DayExpense = {
  id: string;
  label: string;
  amountInr: number;
  mode: "cash" | "upi" | "other";
  note: string | null;
  createdAt: string;
  createdBy: string;
};

export type DayCloseRecord = {
  id: string;
  clinicId: string;
  date: string;
  note: string | null;
  cashCountedInr: number | null;
  expectedCash: number;
  deskTotal: number;
  onlineTotal: number;
  pendingAmount: number;
  expenses: DayExpense[];
  expensesTotalInr: number;
  /** Null until the desk taps Close day — expenses may exist earlier. */
  closedBy: string | null;
  closedAt: string | null;
};

type DayCloseDoc = {
  _id: string;
  clinicId: string;
  date: string;
  note?: string | null;
  cashCountedInr?: number | null;
  expectedCash?: number;
  deskTotal?: number;
  onlineTotal?: number;
  pendingAmount?: number;
  expenses?: DayExpense[];
  closedBy?: string | null;
  closedAt?: string | null;
};

function mapExpenses(rows: DayExpense[] | undefined): DayExpense[] {
  if (!Array.isArray(rows)) return [];
  return rows
    .filter((row) => row && typeof row.id === "string" && typeof row.label === "string")
    .map((row) => ({
      id: row.id,
      label: row.label.slice(0, 80),
      amountInr: Math.max(0, Math.round(Number(row.amountInr) || 0)),
      mode: row.mode === "upi" || row.mode === "other" ? row.mode : "cash",
      note: row.note?.slice(0, 200) || null,
      createdAt: row.createdAt || new Date().toISOString(),
      createdBy: row.createdBy || "",
    }));
}

function map(row: DayCloseDoc): DayCloseRecord {
  const expenses = mapExpenses(row.expenses);
  return {
    id: row._id,
    clinicId: row.clinicId,
    date: row.date,
    note: row.note ?? null,
    cashCountedInr: row.cashCountedInr ?? null,
    expectedCash: row.expectedCash ?? 0,
    deskTotal: row.deskTotal ?? 0,
    onlineTotal: row.onlineTotal ?? 0,
    pendingAmount: row.pendingAmount ?? 0,
    expenses,
    expensesTotalInr: expenses.reduce((sum, item) => sum + item.amountInr, 0),
    closedBy: row.closedAt ? (row.closedBy ?? null) : null,
    closedAt: row.closedAt ?? null,
  };
}

export async function findDayClose(clinicId: string, date: string) {
  const row = await collection<DayCloseDoc>("day_closes").findOne({ clinicId, date }, mongoOptions());
  return row ? map(row) : null;
}

export async function upsertDayClose(input: {
  clinicId: string;
  date: string;
  note: string | null;
  cashCountedInr: number | null;
  expectedCash: number;
  deskTotal: number;
  onlineTotal: number;
  pendingAmount: number;
  closedBy: string;
}) {
  const now = new Date().toISOString();
  const id = `${input.clinicId}:${input.date}`;
  const existing = await collection<DayCloseDoc>("day_closes").findOne({ _id: id }, mongoOptions());
  await collection<DayCloseDoc>("day_closes").updateOne(
    { _id: id },
    {
      $set: {
        clinicId: input.clinicId,
        date: input.date,
        note: input.note,
        cashCountedInr: input.cashCountedInr,
        expectedCash: input.expectedCash,
        deskTotal: input.deskTotal,
        onlineTotal: input.onlineTotal,
        pendingAmount: input.pendingAmount,
        closedBy: input.closedBy,
        closedAt: now,
        expenses: existing?.expenses ?? [],
      },
    },
    { upsert: true, ...mongoOptions() },
  );
  return findDayClose(input.clinicId, input.date);
}

export async function addDayExpense(input: {
  clinicId: string;
  date: string;
  label: string;
  amountInr: number;
  mode?: "cash" | "upi" | "other";
  note?: string | null;
  createdBy: string;
}) {
  const id = `${input.clinicId}:${input.date}`;
  const expense: DayExpense = {
    id: randomUUID(),
    label: input.label.trim().slice(0, 80),
    amountInr: Math.max(0, Math.round(input.amountInr)),
    mode: input.mode === "upi" || input.mode === "other" ? input.mode : "cash",
    note: input.note?.trim().slice(0, 200) || null,
    createdAt: new Date().toISOString(),
    createdBy: input.createdBy,
  };
  await collection<DayCloseDoc>("day_closes").updateOne(
    { _id: id },
    {
      $setOnInsert: {
        clinicId: input.clinicId,
        date: input.date,
        note: null,
        cashCountedInr: null,
        expectedCash: 0,
        deskTotal: 0,
        onlineTotal: 0,
        pendingAmount: 0,
        closedBy: null,
        closedAt: null,
      },
      $push: { expenses: expense },
    },
    { upsert: true, ...mongoOptions() },
  );
  return findDayClose(input.clinicId, input.date);
}

export async function removeDayExpense(clinicId: string, date: string, expenseId: string) {
  const id = `${clinicId}:${date}`;
  await collection<DayCloseDoc>("day_closes").updateOne(
    { _id: id },
    { $pull: { expenses: { id: expenseId } } },
    mongoOptions(),
  );
  return findDayClose(clinicId, date);
}
