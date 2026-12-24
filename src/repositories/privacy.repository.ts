import { collection, mongoOptions } from "../db/database.ts";

/**
 * DPDP records for a clinic's patients.
 *
 * `consent_log` is append-only proof of when a patient agreed to, withdrew, or restored WhatsApp
 * messages. It keeps only the last four digits of the phone, so it can outlive a deleted patient.
 * Record access lives in `audits` (who opened, exported, unmasked, or deleted a patient).
 */
export type ConsentEvent = "given" | "messages_withdrawn" | "messages_restored";
export type ConsentChannel = "whatsapp" | "desk" | "walkin" | "web";

type ConsentDoc = {
  _id: string;
  clinicId: string;
  patientId: string | null;
  phoneLast4: string;
  event: ConsentEvent;
  channel: ConsentChannel;
  version: string | null;
  actor: string;
  createdAt: string;
};

type AuditDoc = {
  _id?: unknown;
  clinicId: string;
  actor: string | null;
  action: string;
  entity: string;
  entityId: string | null;
  createdAt: string;
};

export function last4(phone: string) {
  return phone.replace(/\D/g, "").slice(-4);
}

export async function appendConsent(input: Omit<ConsentDoc, "_id" | "createdAt" | "phoneLast4"> & { phone: string }) {
  const { phone, ...rest } = input;
  await collection<ConsentDoc>("consent_log").insertOne(
    { _id: crypto.randomUUID(), ...rest, phoneLast4: last4(phone), createdAt: new Date().toISOString() },
    mongoOptions(),
  );
}

/** The same proof for many patients at once (an imported list). */
export async function appendConsents(inputs: Array<Omit<ConsentDoc, "_id" | "createdAt" | "phoneLast4"> & { phone: string }>) {
  if (!inputs.length) return;
  const createdAt = new Date().toISOString();
  await collection<ConsentDoc>("consent_log").insertMany(
    inputs.map(({ phone, ...rest }) => ({ _id: crypto.randomUUID(), ...rest, phoneLast4: last4(phone), createdAt })),
    mongoOptions(),
  );
}

/** A patient's consent history: events explicitly associated with their record. */
export async function listConsent(clinicId: string, patientId: string) {
  const rows = await collection<ConsentDoc>("consent_log")
    .find(
      { clinicId, patientId },
      mongoOptions(),
    )
    .sort({ createdAt: 1 })
    .toArray();
  return rows.map((row) => ({
    event: row.event,
    channel: row.channel,
    version: row.version,
    actor: row.actor,
    at: row.createdAt,
  }));
}

export async function lastAccess(clinicId: string, actor: string, action: string, entityId: string) {
  return collection<AuditDoc>("audits").findOne(
    { clinicId, actor, action, entity: "patient", entityId },
    { sort: { createdAt: -1 }, ...mongoOptions() },
  );
}

export async function listPatientAudits(clinicId: string, patientId: string, limit = 200) {
  const rows = await collection<AuditDoc>("audits")
    .find({ clinicId, entity: "patient", entityId: patientId }, mongoOptions())
    .sort({ createdAt: -1 })
    .limit(limit)
    .toArray();
  return rows.map((row) => ({ action: row.action, actor: row.actor, at: row.createdAt }));
}

/** Messages associated with this patient or one of their appointments. */
export async function listPhoneMessages(clinicId: string, patientId: string) {
  const appointmentIds = await collection<{ _id: string; clinicId: string; patientId: string }>("appointments")
    .distinct("_id", { clinicId, patientId }, mongoOptions());
  const rows = await collection<{
    direction: string;
    template: string | null;
    status: string;
    body: string | null;
    appointmentId?: string | null;
    patientId?: string | null;
    createdAt: string;
  }>("messages")
    .find({ clinicId, $or: [{ patientId }, { patientId: null, appointmentId: { $in: appointmentIds } }] }, mongoOptions())
    .sort({ createdAt: 1 })
    .toArray();
  return rows.map((row) => ({
    direction: row.direction === "in" ? ("from_patient" as const) : ("to_patient" as const),
    template: row.template,
    status: row.status,
    text: row.direction === "in" ? row.body : null,
    at: row.createdAt,
  }));
}

/** Every visit of this one patient (not others who share the phone), with clinical details. */
export async function listPatientVisitRecords(clinicId: string, patientId: string) {
  const rows = await collection<{
    _id: string;
    doctorId: string;
    visitDate: string;
    tokenNo: number;
    status: string;
    source: string;
    timeSlot?: string | null;
    consultationFee?: number | null;
    paymentStatus?: string | null;
    paymentMode?: string | null;
    vitals?: unknown;
    digitalRx?: unknown;
    clinicalNotes?: string | null;
    followUpDate?: string | null;
    createdAt: string;
  }>("appointments")
    .find({ clinicId, patientId }, mongoOptions())
    .sort({ visitDate: 1, createdAt: 1 })
    .toArray();
  const doctors = await collection<{ _id: string; name: string }>("doctors")
    .find({ _id: { $in: rows.map((row) => row.doctorId) } }, mongoOptions())
    .toArray();
  const doctorName = new Map(doctors.map((row) => [row._id, row.name]));
  return rows.map((row) => ({
    visitDate: row.visitDate,
    tokenNo: row.tokenNo,
    status: row.status,
    doctor: doctorName.get(row.doctorId) ?? null,
    bookedVia: row.source,
    timeSlot: row.timeSlot ?? null,
    consultationFee: row.consultationFee ?? null,
    paymentStatus: row.paymentStatus ?? null,
    paymentMode: row.paymentMode ?? null,
    vitals: row.vitals ?? null,
    prescription: row.digitalRx ?? null,
    doctorNotes: row.clinicalNotes ?? null,
    followUpDate: row.followUpDate ?? null,
    bookedAt: row.createdAt,
  }));
}
