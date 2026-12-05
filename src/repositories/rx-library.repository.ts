import { collection, mongoOptions } from "../db/database.ts";
import type { PrescriptionItem } from "../domain.ts";

/**
 * A doctor's saved list for fast prescribing: medicines (with the usual dose) and diagnoses.
 * Each entry is a doctor's own, or shared with every doctor of the clinic (doctorId null).
 */
export type RxLibraryKind = "medicine" | "diagnosis";

export type RxLibraryRecord = {
  id: string;
  clinicId: string;
  doctorId: string | null;
  kind: RxLibraryKind;
  /** Medicine name or diagnosis text. */
  name: string;
  /** A medicine's usual dose; null for a diagnosis. */
  item: PrescriptionItem | null;
  createdBy: string;
  createdAt: string;
  updatedAt: string;
};

type RxLibraryDoc = Omit<RxLibraryRecord, "id"> & { _id: string; nameKey: string };

const toRecord = ({ _id, nameKey: _key, ...rest }: RxLibraryDoc): RxLibraryRecord => ({ id: _id, ...rest });
const keyOf = (name: string) => name.toLowerCase().replace(/\s+/g, " ").trim();
const table = () => collection<RxLibraryDoc>("rx_library");

/** A doctor's own entries and the clinic's shared ones (all of the clinic's when no doctor), A to Z. */
export async function listRxLibrary(clinicId: string, doctorId: string | null) {
  const filter = doctorId ? { clinicId, doctorId: { $in: [doctorId, null] } } : { clinicId };
  const rows = await table().find(filter as never, mongoOptions()).sort({ kind: 1, nameKey: 1 }).limit(2000).toArray();
  return rows.map(toRecord);
}

export async function findRxLibraryEntry(clinicId: string, id: string) {
  const row = await table().findOne({ _id: id, clinicId }, mongoOptions());
  return row ? toRecord(row) : undefined;
}

export async function findRxLibraryByName(clinicId: string, doctorId: string | null, kind: RxLibraryKind, name: string) {
  const row = await table().findOne({ clinicId, doctorId, kind, nameKey: keyOf(name) } as never, mongoOptions());
  return row ? toRecord(row) : undefined;
}

export async function insertRxLibraryEntry(input: Omit<RxLibraryRecord, "createdAt" | "updatedAt">) {
  const now = new Date().toISOString();
  const { id, ...rest } = input;
  await table().insertOne({ _id: id, ...rest, nameKey: keyOf(input.name), createdAt: now, updatedAt: now }, mongoOptions());
  return (await findRxLibraryEntry(input.clinicId, id))!;
}

export async function updateRxLibraryEntry(clinicId: string, id: string, input: Pick<RxLibraryRecord, "name" | "item" | "doctorId">) {
  await table().updateOne(
    { _id: id, clinicId },
    { $set: { ...input, nameKey: keyOf(input.name), updatedAt: new Date().toISOString() } } as never,
    mongoOptions(),
  );
  return findRxLibraryEntry(clinicId, id);
}

export async function deleteRxLibraryEntry(clinicId: string, id: string) {
  const result = await table().deleteOne({ _id: id, clinicId }, mongoOptions());
  return result.deletedCount > 0;
}
