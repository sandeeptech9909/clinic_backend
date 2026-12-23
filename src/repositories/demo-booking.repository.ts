import { collection, isDuplicateKey, mongoOptions } from "../db/database.ts";

export type DemoStatus = "booked" | "done" | "cancelled";
export type DemoKind = "clinic" | "lab" | "dental_lab";

export type DemoBooking = {
  id: string;
  date: string;
  time: string;
  name: string;
  clinicName: string;
  phone: string;
  email: string;
  city: string | null;
  kind: DemoKind;
  /** The plan whose button they came from. */
  plan: string | null;
  note: string | null;
  status: DemoStatus;
  createdAt: string;
};

type DemoDoc = Omit<DemoBooking, "id"> & { _id: string };

const demos = () => collection<DemoDoc>("demo_bookings");
const mapDemo = ({ _id, ...row }: DemoDoc): DemoBooking => ({ id: _id, ...row });

export async function ensureDemoIndexes() {
  // One clinic per slot, even when two press Book at the same moment. A cancelled slot is free again.
  await demos().createIndex({ date: 1, time: 1 }, { unique: true, partialFilterExpression: { status: { $in: ["booked", "done"] } }, name: "one_demo_per_slot" });
}

/** False when someone else holds that slot. */
export async function insertDemo(demo: DemoBooking) {
  const { id, ...row } = demo;
  try {
    await demos().insertOne({ _id: id, ...row }, mongoOptions());
    return true;
  } catch (error) {
    if (isDuplicateKey(error)) return false;
    throw error;
  }
}

export async function takenDemoSlots(fromDate: string) {
  const rows = await demos()
    .find({ date: { $gte: fromDate }, status: { $in: ["booked", "done"] } }, { ...mongoOptions(), projection: { date: 1, time: 1 } })
    .toArray();
  return new Set(rows.map((row) => `${row.date} ${row.time}`));
}

export async function hasUpcomingDemo(phone: string, email: string, fromDate: string) {
  return Boolean(await demos().findOne({ date: { $gte: fromDate }, status: "booked", $or: [{ phone }, { email }] }, mongoOptions()));
}

export async function listDemos(limit = 300) {
  return (await demos().find({}, mongoOptions()).sort({ date: -1, time: -1 }).limit(limit).toArray()).map(mapDemo);
}

/** Moves a booked demo to done or cancelled; undefined when it is no longer booked. */
export async function closeDemo(id: string, status: "done" | "cancelled") {
  const row = await demos().findOneAndUpdate({ _id: id, status: "booked" }, { $set: { status } }, { ...mongoOptions(), returnDocument: "after" });
  return row ? mapDemo(row) : undefined;
}
