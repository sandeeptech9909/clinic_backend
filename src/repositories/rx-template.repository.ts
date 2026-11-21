import { collection, mongoOptions } from "../db/database.ts";
import type { DigitalRx, PrescriptionItem } from "../domain.ts";

/** A prescription a doctor writes often ("Viral fever"), filled in with one tap. */
export type RxTemplateRecord = {
  id: string;
  clinicId: string;
  /** The doctor it belongs to; null means every doctor of the clinic can use it. */
  doctorId: string | null;
  name: string;
  diagnosis: string | null;
  advice: string | null;
  followUpDays: number | null;
  medicines: PrescriptionItem[];
  useCount: number;
  createdBy: string;
  createdAt: string;
  updatedAt: string;
};

type RxTemplateDoc = Omit<RxTemplateRecord, "id"> & { _id: string };

const toRecord = ({ _id, ...rest }: RxTemplateDoc): RxTemplateRecord => ({ id: _id, ...rest });

/** A doctor's own templates and the clinic's shared ones, most used first. */
export async function listRxTemplates(clinicId: string, doctorId: string | null) {
  const filter = doctorId ? { clinicId, doctorId: { $in: [doctorId, null] } } : { clinicId };
  const rows = await collection<RxTemplateDoc>("rx_templates")
    .find(filter as never, mongoOptions())
    .sort({ useCount: -1, name: 1 })
    .limit(200)
    .toArray();
  return rows.map(toRecord);
}

export async function findRxTemplate(clinicId: string, id: string) {
  const row = await collection<RxTemplateDoc>("rx_templates").findOne({ _id: id, clinicId }, mongoOptions());
  return row ? toRecord(row) : undefined;
}

export async function findRxTemplateByName(clinicId: string, doctorId: string | null, name: string) {
  const row = await collection<RxTemplateDoc>("rx_templates").findOne(
    { clinicId, doctorId, nameKey: name.trim().toLowerCase() } as never,
    mongoOptions(),
  );
  return row ? toRecord(row) : undefined;
}

export async function insertRxTemplate(input: Omit<RxTemplateRecord, "useCount" | "createdAt" | "updatedAt">) {
  const now = new Date().toISOString();
  const { id, ...rest } = input;
  await collection<RxTemplateDoc & { nameKey: string }>("rx_templates").insertOne(
    { _id: id, ...rest, nameKey: input.name.trim().toLowerCase(), useCount: 0, createdAt: now, updatedAt: now },
    mongoOptions(),
  );
  return (await findRxTemplate(input.clinicId, id))!;
}

export async function updateRxTemplate(
  clinicId: string,
  id: string,
  input: Pick<RxTemplateRecord, "name" | "diagnosis" | "advice" | "followUpDays" | "medicines" | "doctorId">,
) {
  await collection<RxTemplateDoc>("rx_templates").updateOne(
    { _id: id, clinicId },
    { $set: { ...input, nameKey: input.name.trim().toLowerCase(), updatedAt: new Date().toISOString() } } as never,
    mongoOptions(),
  );
  return findRxTemplate(clinicId, id);
}

export async function deleteRxTemplate(clinicId: string, id: string) {
  const result = await collection<RxTemplateDoc>("rx_templates").deleteOne({ _id: id, clinicId }, mongoOptions());
  return result.deletedCount > 0;
}

/** Counts a use, so the templates a doctor picks most come first. */
export async function countRxTemplateUse(clinicId: string, id: string) {
  await collection<RxTemplateDoc>("rx_templates").updateOne({ _id: id, clinicId }, { $inc: { useCount: 1 } }, mongoOptions());
}

type VisitRxDoc = { _id: string; clinicId: string; patientId: string; doctorId: string; doctorName?: string; visitDate: string; digitalRx?: DigitalRx | null; deletedAt?: string | null };

/** The patient's latest prescription before this visit, at this clinic. */
export async function lastPrescriptionBefore(clinicId: string, patientId: string, appointmentId: string, beforeDate: string) {
  const row = await collection<VisitRxDoc>("appointments").findOne(
    {
      clinicId,
      patientId,
      _id: { $ne: appointmentId },
      visitDate: { $lte: beforeDate },
      "digitalRx.medicines.0": { $exists: true },
      deletedAt: null,
    } as never,
    { sort: { visitDate: -1, "digitalRx.createdAt": -1 }, ...mongoOptions() },
  );
  return row?.digitalRx ? { appointmentId: row._id, visitDate: row.visitDate, doctorName: row.digitalRx.doctorName ?? row.doctorName ?? null, rx: row.digitalRx } : null;
}

/** The medicines this doctor prescribes most, from their recent prescriptions. */
export async function frequentMedicines(clinicId: string, doctorId: string, limit = 12) {
  const rows = await collection<VisitRxDoc>("appointments")
    .find({ clinicId, doctorId, "digitalRx.medicines.0": { $exists: true } } as never, {
      projection: { "digitalRx.medicines": 1 },
      sort: { visitDate: -1 },
      limit: 300,
      ...mongoOptions(),
    })
    .toArray();
  const counts = new Map<string, { item: PrescriptionItem; count: number }>();
  for (const row of rows) {
    for (const item of row.digitalRx?.medicines ?? []) {
      const key = item.medicineName.trim().toLowerCase();
      if (!key) continue;
      const seen = counts.get(key);
      // The most recent way the doctor wrote it (dose, duration, timing) is the one offered.
      if (seen) seen.count += 1;
      else counts.set(key, { item, count: 1 });
    }
  }
  return [...counts.values()].sort((a, b) => b.count - a.count).slice(0, limit).map((row) => row.item);
}
