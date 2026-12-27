import { ageFromBirthDate } from "../lib/dates.ts";
import { collection, mongoOptions } from "../db/database.ts";
import type { DigitalRx, PrescriptionItem } from "../domain.ts";

/** A prescription a doctor writes often ("Viral fever"), filled in with one tap. */
export type RxTemplateRecord = {
  accentColor?: string;
  id: string;
  clinicId: string;
  /** The doctor it belongs to; null means every doctor of the clinic can use it. */
  doctorId: string | null;
  name: string;
  diagnosis: string | null;
  advice: string | null;
  followUpDays: number | null;
  medicines: PrescriptionItem[];
  /** The part of the list it sits in ("general", "skin"); the desk names them. */
  group?: string | null;
  /** The ready prescription it was made from: it takes that one's place. */
  fromReady?: string | null;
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
  input: Pick<RxTemplateRecord, "accentColor" | "name" | "diagnosis" | "advice" | "followUpDays" | "medicines" | "doctorId" | "group" | "fromReady">,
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

/** A ready prescription taken off the list: by one doctor for themselves, or for the whole clinic (doctorId null). */
type HiddenReadyDoc = { _id: string; clinicId: string; doctorId: string | null; readyId: string; createdAt: string };
export type HiddenReady = { id: string; doctorId: string | null };

export async function listHiddenReady(clinicId: string, doctorId: string | null): Promise<HiddenReady[]> {
  const filter = doctorId ? { clinicId, doctorId: { $in: [doctorId, null] } } : { clinicId };
  const rows = await collection<HiddenReadyDoc>("rx_ready_hidden").find(filter as never, mongoOptions()).limit(2000).toArray();
  return rows.map((row) => ({ id: row.readyId, doctorId: row.doctorId }));
}

export async function setReadyHidden(clinicId: string, doctorId: string | null, readyId: string, hidden: boolean) {
  const _id = `${clinicId}:${doctorId ?? "all"}:${readyId}`;
  const rows = collection<HiddenReadyDoc>("rx_ready_hidden");
  if (!hidden) await rows.deleteOne({ _id }, mongoOptions());
  else await rows.updateOne({ _id }, { $setOnInsert: { clinicId, doctorId, readyId, createdAt: new Date().toISOString() } }, { upsert: true, ...mongoOptions() });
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

/** Below this age a dose goes by weight (the desk's ready prescriptions use the same age). */
const CHILD_AGE = 12;

export const isChildAge = (age: number | null | undefined) => age != null && age < CHILD_AGE;

/** Only adults' prescriptions: a dose written for a child must never be offered for an adult. */
async function adultsOnly(clinicId: string, rows: VisitRxDoc[]) {
  const patients = await collection<{ _id: string; clinicId: string; age?: number | null; birthDate?: string | null }>("patients")
    .find({ clinicId, _id: { $in: [...new Set(rows.map((row) => row.patientId))] } } as never, { projection: { age: 1, birthDate: 1 }, ...mongoOptions() })
    .toArray();
  const byId = new Map(patients.map((row) => [row._id, row]));
  return rows.filter((row) => {
    const patient = byId.get(row.patientId);
    return !isChildAge(ageFromBirthDate(patient?.birthDate ?? null, row.visitDate) ?? patient?.age);
  });
}

/** The medicines this doctor prescribes most, from their recent prescriptions. For a child the desk leaves every dose empty. */
export async function frequentMedicines(clinicId: string, doctorId: string, forChild: boolean, limit = 12) {
  const found = await collection<VisitRxDoc>("appointments")
    .find({ clinicId, doctorId, "digitalRx.medicines.0": { $exists: true } } as never, {
      projection: { patientId: 1, visitDate: 1, "digitalRx.medicines": 1 },
      sort: { visitDate: -1 },
      limit: 300,
      ...mongoOptions(),
    })
    .toArray();
  const rows = forChild ? found : await adultsOnly(clinicId, found);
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

/** How a diagnosis is compared: case, spaces and trailing dots do not matter. */
export function diagnosisKey(value: string | null | undefined) {
  return (value ?? "").toLowerCase().replace(/\s+/g, " ").replace(/[.\s]+$/, "").trim();
}

export type RxPattern = {
  diagnosis: string;
  count: number;
  medicines: PrescriptionItem[];
  advice: string | null;
  followUpDays: number | null;
};

const mode = <T>(values: T[]) => {
  const counts = new Map<T, number>();
  for (const value of values) counts.set(value, (counts.get(value) ?? 0) + 1);
  let best: T | null = null;
  let bestCount = 0;
  for (const [value, count] of counts) if (count > bestCount) [best, bestCount] = [value, count];
  return best;
};

/**
 * What this doctor usually writes for each diagnosis, from their recent prescriptions for adults: the medicines
 * in at least half of them (the latest way each was written), the advice and the follow-up they give most.
 */
export async function doctorRxPatterns(clinicId: string, doctorId: string, excludeAppointmentId: string, limit = 40) {
  const found = await collection<VisitRxDoc>("appointments")
    .find({ clinicId, doctorId, _id: { $ne: excludeAppointmentId }, "digitalRx.diagnosis": { $nin: [null, ""] }, deletedAt: null } as never, {
      projection: { patientId: 1, visitDate: 1, digitalRx: 1 },
      sort: { visitDate: -1 },
      limit: 400,
      ...mongoOptions(),
    })
    .toArray();
  const rows = await adultsOnly(clinicId, found);
  const groups = new Map<string, { label: string; rxs: DigitalRx[] }>();
  for (const row of rows) {
    const rx = row.digitalRx;
    const key = diagnosisKey(rx?.diagnosis);
    if (!rx || !key) continue;
    const group = groups.get(key);
    if (group) group.rxs.push(rx);
    else groups.set(key, { label: rx.diagnosis!.trim(), rxs: [rx] });
  }
  const patterns: RxPattern[] = [];
  for (const { label, rxs } of groups.values()) {
    const meds = new Map<string, { item: PrescriptionItem; count: number }>();
    for (const rx of rxs) {
      const seen = new Set<string>();
      for (const item of rx.medicines ?? []) {
        const key = item.medicineName.trim().toLowerCase();
        if (!key || seen.has(key)) continue;
        seen.add(key);
        const known = meds.get(key);
        if (known) known.count += 1;
        else meds.set(key, { item, count: 1 }); // newest first, so the latest way it was written
      }
    }
    const needed = Math.ceil(rxs.length / 2);
    patterns.push({
      diagnosis: label,
      count: rxs.length,
      medicines: [...meds.values()].filter((row) => row.count >= needed).sort((a, b) => b.count - a.count).slice(0, 8).map((row) => row.item),
      advice: mode(rxs.map((rx) => rx.advice?.trim()).filter((value): value is string => Boolean(value))),
      followUpDays: mode(rxs.map((rx) => rx.followUpDays).filter((value): value is number => typeof value === "number" && value > 0)),
    });
  }
  return patterns.sort((a, b) => b.count - a.count).slice(0, limit);
}

/** The follow-up this doctor gives most often, for a default when the diagnosis has none of its own. */
export async function usualFollowUpDays(clinicId: string, doctorId: string) {
  const rows = await collection<VisitRxDoc>("appointments")
    .find({ clinicId, doctorId, "digitalRx.followUpDays": { $gt: 0 }, deletedAt: null } as never, {
      projection: { "digitalRx.followUpDays": 1 },
      sort: { visitDate: -1 },
      limit: 200,
      ...mongoOptions(),
    })
    .toArray();
  // Only once it is a habit: a few prescriptions say little.
  if (rows.length < 3) return null;
  return mode(rows.map((row) => row.digitalRx!.followUpDays as number));
}

/** The patient's earlier prescriptions here, newest first, to find the courses still running. */
export async function earlierPrescriptions(clinicId: string, patientId: string, appointmentId: string, onOrBefore: string, limit = 20) {
  return collection<VisitRxDoc>("appointments")
    .find(
      { clinicId, patientId, _id: { $ne: appointmentId }, visitDate: { $lte: onOrBefore }, "digitalRx.medicines.0": { $exists: true }, deletedAt: null } as never,
      { projection: { visitDate: 1, doctorName: 1, digitalRx: 1 }, sort: { visitDate: -1 }, limit, ...mongoOptions() },
    )
    .toArray();
}
