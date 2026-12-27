import { caseLookup, shortCaseLookup, visitCaseId } from "../lib/visit-case-id.ts";
import { ageFromBirthDate } from "../lib/dates.ts";
import { randomUUID } from "node:crypto";
import { collection, mongoOptions, readTogether } from "../db/database.ts";
import type {
  ApptPriority,
  ApptSource,
  ApptStatus,
  DigitalRx,
  PatientVitals,
  PaymentMode,
  PaymentStatus,
} from "../domain.ts";
import { ACTIVE_STATUSES, TERMINAL_STATUSES } from "../domain.ts";

export type AppointmentRecord = {
  caseId?: string;
  patientAddress?: string | null;
  id: string;
  clinicId: string;
  doctorId: string;
  patientId: string;
  visitDate: string;
  tokenNo: number;
  source: ApptSource;
  status: ApptStatus;
  createdAt: string;
  patientName: string;
  patientFirstName?: string | null;
  patientLastName?: string | null;
  patientGender?: "male" | "female" | "other" | null;
  patientPhone: string;
  patientAge: number | null;
  patientBirthDate?: string | null;
  patientGuardian?: string | null;
  doctorName: string;
  avgConsultMinutes: number;
  followUpDate?: string | null;
  followUpNotes?: string | null;
  followUpStatus?: "pending" | "recalled" | "booked" | "dismissed" | null;
  timeSlot?: string | null;
  priority: ApptPriority;
  isHold?: boolean;
  holdReason?: string | null;
  consultationFee?: number | null;
  paymentStatus?: PaymentStatus;
  paymentMode?: PaymentMode | null;
  /** Online advance already received while the visit is still Due (lab partial, etc.). */
  advancePaidInr?: number | null;
  /** Who collected: clinic Razorpay vs desk (cash/UPI/card). */
  paymentSource?: "razorpay" | "desk" | null;
  /** External doctor who sent the patient (clinic OPD). Lab uses lab.referredBy instead. */
  referredBy?: { name: string; phone: string | null } | null;
  vitals?: PatientVitals | null;
  digitalRx?: DigitalRx | null;
  rxAddress?: string | null;
  /** The doctor's own notes for this visit (not sent to the patient). */
  clinicalNotes?: string | null;
  rescheduledFromDate?: string | null;
  rescheduledFromToken?: number | null;
  rescheduledToDate?: string | null;
  rescheduledToToken?: number | null;
  /** The patient's last tap on WhatsApp about this visit, for the desk. */
  patientReply?: PatientReply | null;
  patientReplyAt?: string | null;
  arrivedAt?: string | null;
  /** Checked in on time by the clock of that moment (the doctor was late or away): not "late" any more. */
  slotKept?: boolean;
  /** Marked missed, then came later the same day: placed in the line by this moment, not by number. */
  cameBackAt?: string | null;
  startedAt?: string | null;
  completedAt?: string | null;
  /** The patient booked it themselves on the booking page (not the desk). */
  online?: boolean;
  /** Online bookings: whether the patient was checked (an emailed code, or a WhatsApp link). null for older rows. */
  phoneVerified?: boolean | null;
  /** Online bookings: the email the booking code went to. */
  email?: string | null;
  /** A walk-in who asked for no WhatsApp messages about this visit. */
  noWhatsApp?: boolean;
  /** Desk marked that money on a cancelled/no-show was refunded outside ClinicTurn. */
  refundOutsideAt?: string | null;
  refundOutsideNote?: string | null;
  refundOutsideBy?: string | null;
  /** Online pay landed after the desk already marked Paid — refund outside ClinicTurn. */
  overpayOpenInr?: number | null;
  overpayOpenAt?: string | null;
  overpayClearedAt?: string | null;
  overpayClearedNote?: string | null;
  overpayClearedBy?: string | null;
  /** Pro+: consultation + procedure/add-on lines (tax-inclusive amounts). */
  billingLines?: BillingLine[] | null;
  /** Tax document id for credit note after refund-outside (Pro+). */
  creditNoteDocumentId?: string | null;
};

export type BillingLine = {
  id: string;
  kind: "consultation" | "procedure" | "addon" | "other";
  description: string;
  amountInr: number;
};

type AppointmentDoc = {
  caseId?: string;
  _id: string;
  clinicId: string;
  doctorId: string;
  patientId: string;
  visitDate: string;
  tokenNo: number;
  priority: ApptPriority;
  source: ApptSource;
  status: ApptStatus;
  arrivedAt: string | null;
  cameBackAt?: string | null;
  slotKept?: boolean;
  startedAt: string | null;
  completedAt: string | null;
  createdAt: string;
  followUpDate?: string | null;
  followUpNotes?: string | null;
  followUpStatus?: "pending" | "recalled" | "booked" | "dismissed" | null;
  timeSlot?: string | null;
  isHold?: boolean;
  holdReason?: string | null;
  consultationFee?: number | null;
  paymentStatus?: PaymentStatus;
  paymentMode?: PaymentMode | null;
  advancePaidInr?: number | null;
  paymentSource?: "razorpay" | "desk" | null;
  referredBy?: { name: string; phone: string | null } | null;
  vitals?: PatientVitals | null;
  digitalRx?: DigitalRx | null;
  rxAddress?: string | null;
  clinicalNotes?: string | null;
  rescheduledFromDate?: string | null;
  rescheduledFromToken?: number | null;
  rescheduledToDate?: string | null;
  rescheduledToToken?: number | null;
  refillDueDate?: string | null;
  refillStatus?: "pending" | "sent" | null;
  /** Dose reminders already sent for this prescription: "2026-11-28:morning". */
  doseSent?: string[];
  /** When the one extra follow-up reminder went (a few days after the first, if they did not come). */
  followUpNudgedAt?: string | null;
  patientReply?: PatientReply | null;
  patientReplyAt?: string | null;
  /** The patient booked it themselves on the booking page (not the desk). */
  online?: boolean;
  /** Online bookings: whether the WhatsApp number was checked with a code. null for older rows. */
  phoneVerified?: boolean | null;
  noWhatsApp?: boolean;
  refundOutsideAt?: string | null;
  refundOutsideNote?: string | null;
  refundOutsideBy?: string | null;
  overpayOpenInr?: number | null;
  overpayOpenAt?: string | null;
  overpayClearedAt?: string | null;
  overpayClearedNote?: string | null;
  overpayClearedBy?: string | null;
  billingLines?: BillingLine[] | null;
  creditNoteDocumentId?: string | null;
};

/** What a patient told the clinic with one tap: coming (confirmed), on the way, or running late. */
export type PatientReply = "coming" | "on_way" | "late";

type PatientDoc = {
  address?: string | null;
  birthDate?: string | null;
  guardianName?: string | null;
  _id: string;
  name: string;
  firstName?: string | null;
  lastName?: string | null;
  gender?: "male" | "female" | "other" | null;
  phoneE164: string;
  age: number | null;
  deletedAt: string | null;
};
type DoctorDoc = { _id: string; name: string; avgConsultMinutes: number };
type CounterDoc = { _id: string; seq: number };

// One atomic range per batch, including old appointments. Gaps are expected on retries.
async function reserveCases(count: number) {
  const result = await collection<CounterDoc>("case_counters").findOneAndUpdate(
    { _id: "visit" }, { $inc: { seq: count } }, { upsert: true, returnDocument: "after", ...mongoOptions() },
  );
  if (!result) throw new Error("Could not allocate visit numbers");
  return result.seq - count + 1;
}

async function assignLegacyCases(rows: AppointmentDoc[]) {
  const missing = rows.filter(row => !row.caseId);
  if (!missing.length) return;
  const first = await reserveCases(missing.length);
  const appointments = collection<AppointmentDoc>("appointments");
  await appointments.bulkWrite(missing.map((row, i) => ({ updateOne: {
    filter: { _id: row._id, caseId: { $exists: false } },
    update: { $set: { caseId: visitCaseId(first + i) } },
  } })), mongoOptions());
  // Another reader may have assigned the same visit first. Return the persisted winner.
  const stored = await appointments.find({ _id: { $in: missing.map(row => row._id) } },
    { ...mongoOptions(), projection: { caseId: 1 } }).toArray();
  const ids = new Map(stored.map(row => [row._id, row.caseId]));
  for (const row of missing) row.caseId = ids.get(row._id);
}

async function hydrate(rows: AppointmentDoc[]): Promise<AppointmentRecord[]> {
  const patientIds = [...new Set(rows.map((row) => row.patientId))];
  const doctorIds = [...new Set(rows.map((row) => row.doctorId))];
  if (rows.length === 0) return [];
  await assignLegacyCases(rows);
  const [patients, doctors] = await readTogether(
    () => collection<PatientDoc>("patients").find({ _id: { $in: patientIds } }, mongoOptions()).toArray(),
    () => collection<DoctorDoc>("doctors").find({ _id: { $in: doctorIds } }, mongoOptions()).toArray(),
  );
  const patientById = new Map(patients.map((row) => [row._id, row]));
  const doctorById = new Map(doctors.map((row) => [row._id, row]));
  return rows.flatMap((row) => {
    const patient = patientById.get(row.patientId);
    const doctor = doctorById.get(row.doctorId);
    if (!patient || !doctor) return [];
    // Soft-deleted patients must leave the live queue and must not receive WhatsApp.
    if (patient.deletedAt && ACTIVE_STATUSES.includes(row.status)) return [];
    return [
      {
        id: row._id,
        caseId: row.caseId,
        patientAddress: patient.deletedAt ? null : patient.address ?? null,
        clinicId: row.clinicId,
        doctorId: row.doctorId,
        patientId: row.patientId,
        visitDate: row.visitDate,
        tokenNo: row.tokenNo,
        source: row.source,
        status: row.status,
        createdAt: row.createdAt,
        patientName: patient.deletedAt ? "Deleted patient" : patient.name,
        patientFirstName: patient.deletedAt ? null : (patient.firstName ?? null),
        patientLastName: patient.deletedAt ? null : (patient.lastName ?? null),
        patientGender: patient.deletedAt ? null : (patient.gender ?? null),
        patientPhone: patient.deletedAt ? "" : patient.phoneE164,
        patientAge: patient.deletedAt ? null : (ageFromBirthDate(patient.birthDate, row.visitDate) ?? patient.age),
        patientBirthDate: patient.deletedAt ? null : patient.birthDate ?? null,
        patientGuardian: patient.deletedAt ? null : patient.guardianName ?? null,
        doctorName: doctor.name,
        avgConsultMinutes: doctor.avgConsultMinutes,
        followUpDate: row.followUpDate ?? null,
        followUpNotes: row.followUpNotes ?? null,
        followUpStatus: row.followUpStatus ?? null,
        timeSlot: row.timeSlot ?? null,
        priority: row.priority ?? "normal",
        isHold: row.isHold ?? false,
        holdReason: row.holdReason ?? null,
        consultationFee: row.consultationFee ?? null,
        paymentStatus: row.paymentStatus ?? "pending",
        paymentMode: row.paymentMode ?? null,
        advancePaidInr: row.advancePaidInr ?? null,
        paymentSource: row.paymentSource ?? null,
        referredBy: row.referredBy?.name
          ? { name: row.referredBy.name, phone: row.referredBy.phone ?? null }
          : null,
        vitals: patient.deletedAt ? null : (row.vitals ?? null),
        digitalRx: patient.deletedAt ? null : (row.digitalRx ?? null),
        rxAddress: patient.deletedAt ? null : row.rxAddress ?? null,
        rescheduledFromDate: row.rescheduledFromDate ?? null,
        rescheduledFromToken: row.rescheduledFromToken ?? null,
        rescheduledToDate: row.rescheduledToDate ?? null,
        rescheduledToToken: row.rescheduledToToken ?? null,
        patientReply: row.patientReply ?? null,
        patientReplyAt: row.patientReplyAt ?? null,
        arrivedAt: row.arrivedAt ?? null,
        slotKept: row.slotKept === true,
        cameBackAt: row.cameBackAt ?? null,
        completedAt: row.completedAt ?? null,
        startedAt: row.startedAt ?? null,
        online: row.online === true,
        phoneVerified: row.phoneVerified ?? null,
        noWhatsApp: row.noWhatsApp === true,
        refundOutsideAt: row.refundOutsideAt ?? null,
        refundOutsideNote: row.refundOutsideNote ?? null,
        refundOutsideBy: row.refundOutsideBy ?? null,
        overpayOpenInr: typeof row.overpayOpenInr === "number" && row.overpayOpenInr > 0 ? row.overpayOpenInr : null,
        overpayOpenAt: row.overpayOpenAt ?? null,
        overpayClearedAt: row.overpayClearedAt ?? null,
        overpayClearedNote: row.overpayClearedNote ?? null,
        overpayClearedBy: row.overpayClearedBy ?? null,
        billingLines: mapBillingLines(row.billingLines),
        creditNoteDocumentId: row.creditNoteDocumentId ?? null,
      },
    ];
  });
}

function mapBillingLines(rows: BillingLine[] | null | undefined): BillingLine[] | null {
  if (!Array.isArray(rows) || rows.length === 0) return null;
  const mapped = rows
    .filter((row) => row && typeof row.description === "string" && Number(row.amountInr) >= 0)
    .map((row) => ({
      id: typeof row.id === "string" && row.id ? row.id : randomUUID(),
      kind:
        row.kind === "procedure" || row.kind === "addon" || row.kind === "other" ? row.kind : ("consultation" as const),
      description: row.description.trim().slice(0, 80),
      amountInr: Math.max(0, Math.round(Number(row.amountInr) || 0)),
    }))
    .filter((row) => row.description.length > 0);
  return mapped.length > 0 ? mapped : null;
}

/** Pro+: set itemized bill lines; consultationFee becomes the sum. */
export async function updateBillingLines(appointmentId: string, lines: BillingLine[] | null) {
  const billingLines = mapBillingLines(lines);
  const consultationFee = billingLines ? billingLines.reduce((sum, row) => sum + row.amountInr, 0) : null;
  await collection<AppointmentDoc>("appointments").updateOne(
    { _id: appointmentId },
    { $set: { billingLines, ...(consultationFee != null ? { consultationFee } : {}) } },
    mongoOptions(),
  );
}

export async function setCreditNoteDocumentId(appointmentId: string, creditNoteDocumentId: string | null) {
  await collection<AppointmentDoc>("appointments").updateOne(
    { _id: appointmentId },
    { $set: { creditNoteDocumentId } },
    mongoOptions(),
  );
}

export async function setPatientReply(appointmentId: string, reply: PatientReply) {
  await collection<AppointmentDoc>("appointments").updateOne(
    { _id: appointmentId },
    { $set: { patientReply: reply, patientReplyAt: new Date().toISOString() } },
    mongoOptions(),
  );
}

export async function recordFollowUp(
  appointmentId: string,
  followUpDate: string | null,
  followUpNotes: string | null,
) {
  await collection<AppointmentDoc>("appointments").updateOne(
    { _id: appointmentId },
    {
      $set: {
        followUpDate: followUpDate ?? null,
        // No new note keeps the one on file, such as the reason for a referral.
        ...(followUpNotes ? { followUpNotes } : {}),
        followUpStatus: followUpDate ? "pending" : null,
      },
    },
    mongoOptions(),
  );
}

export async function markFollowUpBooked(appointmentId: string) {
  await collection<AppointmentDoc>("appointments").updateOne(
    { _id: appointmentId },
    { $set: { followUpStatus: "booked" } },
    mongoOptions(),
  );
}

/** True when the patient already holds an open visit with this doctor today or later. */
export async function hasUpcomingVisit(patientId: string, doctorId: string, fromDate: string) {
  const row = await collection<AppointmentDoc>("appointments").findOne(
    { patientId, doctorId, visitDate: { $gte: fromDate }, status: { $in: ACTIVE_STATUSES }, deletedAt: null },
    mongoOptions(),
  );
  return Boolean(row);
}

/**
 * Follow-ups due within the last `catchUpDays` days up to `targetDate`, for one clinic. The short
 * look-back lets a missed cron run catch up without ever mass-messaging very old follow-ups.
 * Patients who were deleted are never contacted.
 */
export async function findPendingFollowUpRecalls(clinicId: string, targetDate: string, fromDate: string) {
  const rows = await collection<AppointmentDoc>("appointments")
    .find(
      { clinicId, followUpDate: { $gte: fromDate, $lte: targetDate }, followUpStatus: "pending" },
      mongoOptions(),
    )
    .toArray();
  if (rows.length === 0) return [];
  const live = await collection<PatientDoc>("patients")
    .find({ _id: { $in: [...new Set(rows.map((row) => row.patientId))] }, deletedAt: null }, mongoOptions())
    .project<{ _id: string }>({ _id: 1 })
    .toArray();
  const liveIds = new Set(live.map((row) => row._id));
  return hydrate(rows.filter((row) => liveIds.has(row.patientId)));
}

export async function markFollowUpRecalled(appointmentId: string) {
  await collection<AppointmentDoc>("appointments").updateOne(
    { _id: appointmentId },
    { $set: { followUpStatus: "recalled" } },
    mongoOptions(),
  );
}

export async function listDayAppointments(doctorId: string, visitDate: string) {
  const rows = await collection<AppointmentDoc>("appointments")
    .find({ doctorId, visitDate, deletedAt: null }, mongoOptions())
    .sort({ tokenNo: 1 })
    .toArray();
  return hydrate(rows);
}

export async function findAppointment(clinicId: string, appointmentId: string) {
  const row = await collection<AppointmentDoc>("appointments").findOne(
    { _id: appointmentId, clinicId, deletedAt: null },
    mongoOptions(),
  );
  const [mapped] = row ? await hydrate([row]) : [];
  return mapped;
}

/** For a signed patient link, which names the visit but not the clinic. */
export async function findAppointmentById(appointmentId: string) {
  const row = await collection<AppointmentDoc>("appointments").findOne(
    { _id: appointmentId, deletedAt: null },
    mongoOptions(),
  );
  const [mapped] = row ? await hydrate([row]) : [];
  return mapped;
}

export async function countActive(doctorId: string, visitDate: string) {
  return collection<AppointmentDoc>("appointments").countDocuments(
    { doctorId, visitDate, status: { $in: ACTIVE_STATUSES }, deletedAt: null },
    mongoOptions(),
  );
}

/** Active visits per day for one doctor between two dates (inclusive), in one query. */
export async function countActiveByDate(doctorId: string, fromDate: string, toDate: string) {
  const rows = await collection<AppointmentDoc>("appointments")
    .aggregate<{ _id: string; count: number }>(
      [
        { $match: { doctorId, visitDate: { $gte: fromDate, $lte: toDate }, status: { $in: ACTIVE_STATUSES }, deletedAt: null } },
        { $group: { _id: "$visitDate", count: { $sum: 1 } } },
      ],
      mongoOptions(),
    )
    .toArray();
  return new Map(rows.map((row) => [row._id, row.count]));
}

/** Every visit ever made, per clinic, in one query (the admin list shows who never got a booking). */
export async function countVisitsByClinic() {
  const rows = await collection<AppointmentDoc>("appointments")
    .aggregate<{ _id: string; count: number }>([{ $match: { deletedAt: null } }, { $group: { _id: "$clinicId", count: { $sum: 1 } } }], mongoOptions())
    .toArray();
  return new Map(rows.map((row) => [row._id, row.count]));
}

/** Open visits still in the queue for this doctor (any day). */
export async function countOpenAppointmentsForDoctor(doctorId: string) {
  return collection<AppointmentDoc>("appointments").countDocuments(
    { doctorId, status: { $in: ACTIVE_STATUSES }, deletedAt: null },
    mongoOptions(),
  );
}

/** Visits from today on that are booked or waiting, for a whole clinic. */
export async function countOpenAppointmentsForClinic(clinicId: string, fromDate: string) {
  return collection<AppointmentDoc>("appointments").countDocuments(
    { clinicId, visitDate: { $gte: fromDate }, status: { $in: ACTIVE_STATUSES }, deletedAt: null },
    mongoOptions(),
  );
}

/** Lifetime completed consultations (`done`) per doctor — not day-scoped. */
export async function countCompletedByDoctorIds(doctorIds: string[]) {
  const counts = new Map<string, number>();
  for (const id of doctorIds) counts.set(id, 0);
  if (doctorIds.length === 0) return counts;

  const rows = await collection<AppointmentDoc>("appointments")
    .aggregate<{ _id: string; count: number }>(
      [
        {
          $match: {
            doctorId: { $in: doctorIds },
            status: "done",
            deletedAt: null,
          },
        },
        { $group: { _id: "$doctorId", count: { $sum: 1 } } },
      ],
      mongoOptions(),
    )
    .toArray();

  for (const row of rows) {
    counts.set(row._id, row.count);
  }
  return counts;
}

export async function autoClosePastAppointments(clinicId: string, todayDate: string) {
  // Automatically rollover/close uncompleted visits from past days when clinic opens today.
  // A visit on its doctor's leave day was the clinic's doing, not a missed visit: it closes as
  // cancelled, so no "you missed your visit" message goes out and the patient's record stays clean.
  const stale = await collection<AppointmentDoc>("appointments")
    .find({ clinicId, visitDate: { $lt: todayDate }, status: { $in: ["booked", "arrived"] }, deletedAt: null }, mongoOptions())
    .project<{ _id: string; doctorId: string; visitDate: string }>({ _id: 1, doctorId: 1, visitDate: 1 })
    .toArray();
  if (stale.length > 0) {
    const leaves = await collection<{ doctorId: string; leaveDate: string }>("leaves")
      .find({ doctorId: { $in: [...new Set(stale.map((row) => row.doctorId))] }, leaveDate: { $in: [...new Set(stale.map((row) => row.visitDate))] } }, mongoOptions())
      .toArray();
    const onLeave = new Set(leaves.map((row) => `${row.doctorId}:${row.leaveDate}`));
    const ids = stale.filter((row) => onLeave.has(`${row.doctorId}:${row.visitDate}`)).map((row) => row._id);
    if (ids.length > 0) {
      await collection<AppointmentDoc>("appointments").updateMany({ _id: { $in: ids } }, { $set: { status: "cancelled" } }, mongoOptions());
    }
  }
  await collection<AppointmentDoc>("appointments").updateMany(
    {
      clinicId,
      visitDate: { $lt: todayDate },
      status: { $in: ["booked", "arrived"] },
    },
    { $set: { status: "no_show" } },
    mongoOptions(),
  );

  await collection<AppointmentDoc>("appointments").updateMany(
    {
      clinicId,
      visitDate: { $lt: todayDate },
      status: "in_consultation",
    },
    { $set: { status: "done" } },
    mongoOptions(),
  );
}

export async function nextToken(doctorId: string, visitDate: string) {
  const counterId = `${doctorId}:${visitDate}`;
  // Align counter with any tokens already on the day, then $inc atomically so concurrent
  // bookings cannot both compute the same Math.max(seq, maxExisting+1).
  const latest = await collection<AppointmentDoc>("appointments")
    .find({ doctorId, visitDate, deletedAt: null }, mongoOptions())
    .sort({ tokenNo: -1 })
    .limit(1)
    .toArray();
  const maxExisting = latest[0]?.tokenNo ?? 0;
  await collection<CounterDoc>("token_counters").updateOne(
    { _id: counterId },
    [{ $set: { seq: { $max: [{ $ifNull: ["$seq", 0] }, maxExisting] } } }],
    { upsert: true, ...mongoOptions() },
  );
  const row = await collection<CounterDoc>("token_counters").findOneAndUpdate(
    { _id: counterId },
    { $inc: { seq: 1 } },
    { upsert: true, returnDocument: "after", ...mongoOptions() },
  );
  return row?.seq ?? maxExisting + 1;
}

export async function insertAppointment(input: {
  id: string;
  clinicId: string;
  doctorId: string;
  patientId: string;
  visitDate: string;
  tokenNo: number;
  priority?: ApptPriority;
  source: ApptSource;
  createdAt: string;
  followUpDate?: string | null;
  followUpNotes?: string | null;
  timeSlot?: string | null;
  isHold?: boolean;
  holdReason?: string | null;
  consultationFee?: number | null;
  paymentStatus?: PaymentStatus;
  paymentMode?: PaymentMode | null;
  referredBy?: { name: string; phone: string | null } | null;
  vitals?: PatientVitals | null;
  online?: boolean;
  phoneVerified?: boolean | null;
  email?: string | null;
  noWhatsApp?: boolean;
}) {
  await collection<AppointmentDoc>("appointments").insertOne(
    {
      ...(input.online ? { online: true, phoneVerified: input.phoneVerified ?? null } : {}),
      ...(input.online && input.email ? { email: input.email } : {}),
      ...(input.noWhatsApp ? { noWhatsApp: true } : {}),
      _id: input.id,
      caseId: visitCaseId(await reserveCases(1)),
      clinicId: input.clinicId,
      doctorId: input.doctorId,
      patientId: input.patientId,
      visitDate: input.visitDate,
      tokenNo: input.tokenNo,
      priority: input.priority ?? "normal",
      source: input.source,
      status: "booked",
      arrivedAt: null,
      startedAt: null,
      completedAt: null,
      createdAt: input.createdAt,
      followUpDate: input.followUpDate ?? null,
      followUpNotes: input.followUpNotes ?? null,
      followUpStatus: input.followUpDate ? "pending" : null,
      timeSlot: input.timeSlot ?? null,
      isHold: input.isHold ?? false,
      holdReason: input.holdReason ?? null,
      consultationFee: input.consultationFee ?? null,
      paymentStatus: input.paymentStatus ?? "pending",
      paymentMode: input.paymentMode ?? null,
      referredBy: input.referredBy ?? null,
      vitals: input.vitals ?? null,
      digitalRx: null,
    },
    mongoOptions(),
  );
}

/** A new time on the same day; the queue number stays. */
export async function updateTimeSlot(appointmentId: string, timeSlot: string | null) {
  await collection<AppointmentDoc>("appointments").updateOne({ _id: appointmentId }, { $set: { timeSlot } }, mongoOptions());
}

export async function updatePriority(appointmentId: string, priority: ApptPriority) {
  await collection<AppointmentDoc>("appointments").updateOne(
    { _id: appointmentId },
    { $set: { priority } },
    mongoOptions(),
  );
}

export async function updateHold(appointmentId: string, isHold: boolean, holdReason?: string | null) {
  await collection<AppointmentDoc>("appointments").updateOne(
    { _id: appointmentId },
    { $set: { isHold, holdReason: holdReason ?? null } },
    mongoOptions(),
  );
}

export async function updateVitals(appointmentId: string, vitals: PatientVitals) {
  await collection<AppointmentDoc>("appointments").updateOne(
    { _id: appointmentId },
    { $set: { vitals } },
    mongoOptions(),
  );
}

export async function updatePayment(
  appointmentId: string,
  payment: {
    consultationFee?: number | null;
    paymentStatus: PaymentStatus;
    paymentMode?: PaymentMode | null;
    advancePaidInr?: number | null;
    paymentSource?: "razorpay" | "desk" | null;
  },
) {
  const set: Record<string, unknown> = {
    paymentStatus: payment.paymentStatus,
    paymentMode: payment.paymentMode ?? null,
  };
  if (payment.consultationFee !== undefined) {
    set.consultationFee = payment.consultationFee;
  }
  if (payment.advancePaidInr !== undefined) {
    set.advancePaidInr = payment.advancePaidInr;
  }
  if (payment.paymentSource !== undefined) {
    set.paymentSource = payment.paymentSource;
  }
  await collection<AppointmentDoc>("appointments").updateOne(
    { _id: appointmentId },
    { $set: set },
    mongoOptions(),
  );
}

/** Desk notes that a cancelled/no-show refund was done outside ClinicTurn (Razorpay/cash). */
export async function markRefundOutside(
  appointmentId: string,
  input: { by: string; note: string | null } | null,
) {
  if (!input) {
    await collection<AppointmentDoc>("appointments").updateOne(
      { _id: appointmentId },
      { $set: { refundOutsideAt: null, refundOutsideNote: null, refundOutsideBy: null } },
      mongoOptions(),
    );
    return;
  }
  await collection<AppointmentDoc>("appointments").updateOne(
    { _id: appointmentId },
    {
      $set: {
        refundOutsideAt: new Date().toISOString(),
        refundOutsideNote: input.note,
        refundOutsideBy: input.by,
      },
    },
    mongoOptions(),
  );
}

/** Razorpay (or desk) paid again after the visit was already Paid — track until cleared outside. */
export async function recordOverpay(appointmentId: string, amountInr: number) {
  const add = Math.max(0, Math.round(amountInr));
  if (add <= 0) return;
  const row = await collection<AppointmentDoc>("appointments").findOne({ _id: appointmentId }, mongoOptions());
  const prior = typeof row?.overpayOpenInr === "number" ? row.overpayOpenInr : 0;
  const open = prior > 0 && !row?.overpayClearedAt ? prior : 0;
  await collection<AppointmentDoc>("appointments").updateOne(
    { _id: appointmentId },
    {
      $set: {
        overpayOpenInr: open + add,
        overpayOpenAt: new Date().toISOString(),
        overpayClearedAt: null,
        overpayClearedNote: null,
        overpayClearedBy: null,
      },
    },
    mongoOptions(),
  );
}

export async function markOverpayCleared(
  appointmentId: string,
  input: { by: string; note: string | null } | null,
) {
  if (!input) {
    await collection<AppointmentDoc>("appointments").updateOne(
      { _id: appointmentId },
      {
        $set: {
          overpayClearedAt: null,
          overpayClearedNote: null,
          overpayClearedBy: null,
        },
      },
      mongoOptions(),
    );
    return;
  }
  await collection<AppointmentDoc>("appointments").updateOne(
    { _id: appointmentId },
    {
      $set: {
        overpayClearedAt: new Date().toISOString(),
        overpayClearedNote: input.note,
        overpayClearedBy: input.by,
      },
    },
    mongoOptions(),
  );
}

/** External referring doctor on an OPD visit (not chamber handoff). */
export async function updateReferredBy(
  appointmentId: string,
  referredBy: { name: string; phone: string | null } | null,
) {
  await collection<AppointmentDoc>("appointments").updateOne(
    { _id: appointmentId },
    { $set: { referredBy } },
    mongoOptions(),
  );
}

export async function savePrescription(appointmentId: string, rx: DigitalRx, rxAddress: string | null = null) {
  await collection<AppointmentDoc>("appointments").updateOne(
    { _id: appointmentId },
    { $set: { digitalRx: rx, rxAddress } },
    mongoOptions(),
  );
}

/**
 * Change a visit status. When `expectedStatus` is given the write only happens if the row still has
 * that status, so two staff members acting at once cannot both win. Returns whether a row changed.
 */
export async function updateStatus(
  appointmentId: string,
  status: ApptStatus,
  timestamps: { arrivedAt?: string | null; startedAt?: string | null; completedAt?: string | null },
  expectedStatus?: ApptStatus,
) {
  const set: Record<string, string> = { status };
  if (timestamps.arrivedAt) set.arrivedAt = timestamps.arrivedAt;
  if (timestamps.startedAt) set.startedAt = timestamps.startedAt;
  if (timestamps.completedAt) set.completedAt = timestamps.completedAt;
  const filter = expectedStatus ? { _id: appointmentId, status: expectedStatus } : { _id: appointmentId };
  const result = await collection<AppointmentDoc>("appointments").updateOne(filter, { $set: set }, mongoOptions());
  return result.matchedCount > 0;
}

/** A missed patient came after all. False when someone else changed the visit meanwhile. */
export async function returnMissedToLine(appointmentId: string, arrivedAt: string, cameBackAt: string | null) {
  const result = await collection<AppointmentDoc>("appointments").updateOne(
    { _id: appointmentId, status: "no_show" },
    { $set: { status: "arrived", arrivedAt, cameBackAt, startedAt: null, completedAt: null, isHold: false, holdReason: null } },
    mongoOptions(),
  );
  return result.matchedCount > 0;
}

export async function markSlotKept(ids: string[]) {
  await collection<AppointmentDoc>("appointments").updateMany({ _id: { $in: ids } }, { $set: { slotKept: true } }, mongoOptions());
}

export async function activeAppointmentsForPhone(phone: string) {
  const digits = phone.replace(/\D/g, "");
  const variants = [...new Set([phone, digits ? `+${digits}` : "", digits].filter(Boolean))];
  const patients = await collection<PatientDoc>("patients")
    .find({ phoneE164: { $in: variants }, deletedAt: null }, mongoOptions())
    .toArray();
  const rows = await collection<AppointmentDoc>("appointments")
    .find({ patientId: { $in: patients.map((row) => row._id) }, status: { $in: ACTIVE_STATUSES }, deletedAt: null }, mongoOptions())
    .sort({ visitDate: 1, tokenNo: 1 })
    .toArray();
  return hydrate(rows);
}

export async function listBookedOnDate(doctorId: string, visitDate: string) {
  const rows = await collection<AppointmentDoc>("appointments")
    .find({ doctorId, visitDate, status: { $in: ACTIVE_STATUSES }, deletedAt: null }, mongoOptions())
    .sort({ tokenNo: 1 })
    .toArray();
  return hydrate(rows);
}

/** A doctor's visits still to come, from a day onward (booked ahead, not yet at the clinic). */
export async function listDoctorBookedFrom(doctorId: string, fromDate: string) {
  const rows = await collection<AppointmentDoc>("appointments")
    .find({ doctorId, visitDate: { $gte: fromDate }, status: "booked", deletedAt: null }, mongoOptions())
    .sort({ visitDate: 1, tokenNo: 1 })
    .toArray();
  return hydrate(rows);
}

/** Visits still to come on these days, across the clinic's doctors (for a closure notice). */
export async function listClinicBookedOnDates(clinicId: string, dates: string[]) {
  if (dates.length === 0) return [];
  const rows = await collection<AppointmentDoc>("appointments")
    .find({ clinicId, visitDate: { $in: dates }, status: "booked", deletedAt: null }, mongoOptions())
    .sort({ visitDate: 1, tokenNo: 1 })
    .toArray();
  return hydrate(rows);
}

export async function listPatientVisits(clinicId: string, patientId: string, phone?: string) {
  const ids = new Set([patientId]);
  if (phone) {
    const sameNumber = await collection<PatientDoc>("patients")
      .find({ clinicId, phoneE164: phone, deletedAt: null }, mongoOptions())
      .project<{ _id: string }>({ _id: 1 })
      .toArray();
    for (const row of sameNumber) ids.add(row._id);
  }
  const rows = await collection<AppointmentDoc>("appointments")
    .find({ clinicId, patientId: { $in: [...ids] } }, mongoOptions())
    .sort({ visitDate: -1, createdAt: -1 })
    .toArray();
  const doctors = await collection<DoctorDoc>("doctors")
    .find({ _id: { $in: rows.map((row) => row.doctorId) } }, mongoOptions())
    .toArray();
  const doctorNames = new Map(doctors.map((row) => [row._id, row.name]));
  const patientRows = await collection<PatientDoc>("patients")
    .find({ _id: { $in: [...ids] } }, mongoOptions())
    .project<{ _id: string; name: string }>({ _id: 1, name: 1 })
    .toArray();
  const patientNames = new Map(patientRows.map((row) => [row._id, row.name]));
  return rows.map((row) => ({
    id: row._id,
    visitDate: row.visitDate,
    tokenNo: row.tokenNo,
    status: row.rescheduledToDate ? "rescheduled" : row.status,
    doctorName: doctorNames.get(row.doctorId) ?? "",
    source: row.source,
    timeSlot: row.timeSlot ?? null,
    consultationFee: row.consultationFee ?? null,
    paymentStatus: row.paymentStatus ?? null,
    paymentMode: row.paymentMode ?? null,
    advancePaidInr: row.advancePaidInr ?? null,
    patientId: row.patientId,
    patientName: patientNames.get(row.patientId) ?? "",
    rescheduledFromDate: row.rescheduledFromDate ?? null,
    rescheduledFromToken: row.rescheduledFromToken ?? null,
    rescheduledToDate: row.rescheduledToDate ?? null,
    rescheduledToToken: row.rescheduledToToken ?? null,
  }));
}

export async function linkReschedule(input: {
  fromId: string;
  toId: string;
  fromDate: string;
  fromToken: number;
  toDate: string;
  toToken: number;
}) {
  await collection<AppointmentDoc>("appointments").updateOne(
    { _id: input.fromId },
    { $set: { rescheduledToDate: input.toDate, rescheduledToToken: input.toToken } },
    mongoOptions(),
  );
  await collection<AppointmentDoc>("appointments").updateOne(
    { _id: input.toId },
    { $set: { rescheduledFromDate: input.fromDate, rescheduledFromToken: input.fromToken } },
    mongoOptions(),
  );
}

export async function findActiveForPatient(doctorId: string, visitDate: string, patientId: string) {
  const row = await collection<AppointmentDoc>("appointments").findOne(
    { doctorId, visitDate, patientId, status: { $in: ACTIVE_STATUSES }, deletedAt: null },
    mongoOptions(),
  );
  const [mapped] = row ? await hydrate([row]) : [];
  return mapped;
}

export const MAX_APPOINTMENT_ROWS = 1000;
/** Pending-payment dues scans (patient ledger / due aging) — pending-only, newest first. */
export const MAX_PENDING_DUE_ROWS = 3000;

export async function listClinicAppointments(
  clinicId: string,
  filter: { doctorId?: string; visitDate?: string; fromDate?: string; toDate?: string },
) {
  // Desk list shows the live booking only. Visits moved via reschedule keep a
  // cancelled row with rescheduledToDate for history — hide that superseded row here.
  const query: Record<string, unknown> = {
    clinicId,
    deletedAt: null,
    $or: [{ rescheduledToDate: { $exists: false } }, { rescheduledToDate: null }],
  };
  if (filter.doctorId && filter.doctorId !== "all") query.doctorId = filter.doctorId;
  if (filter.visitDate) query.visitDate = filter.visitDate;
  else if (filter.fromDate && filter.toDate) {
    query.visitDate = { $gte: filter.fromDate, $lte: filter.toDate };
  }
  const rows = await collection<AppointmentDoc>("appointments")
    .find(query, mongoOptions())
    .sort({ visitDate: 1, tokenNo: 1 })
    .limit(MAX_APPOINTMENT_ROWS)
    .toArray();
  return hydrate(rows);
}

/**
 * Open dues only: payment still pending, live visit statuses, newest first so a busy
 * clinic's recent unpaid visits are never cut off by the oldest-first desk list cap.
 * Labs pass includeBooked — unpaid sample bookings stay status "booked" until collected.
 */
export async function listClinicPendingPaymentAppointments(
  clinicId: string,
  filter: { fromDate: string; toDate: string; includeBooked?: boolean },
  limit = MAX_PENDING_DUE_ROWS,
) {
  const excludedStatuses = filter.includeBooked
    ? ["cancelled", "no_show"]
    : ["cancelled", "no_show", "booked"];
  const query: Record<string, unknown> = {
    clinicId,
    deletedAt: null,
    paymentStatus: "pending",
    status: { $nin: excludedStatuses },
    visitDate: { $gte: filter.fromDate, $lte: filter.toDate },
    $or: [{ rescheduledToDate: { $exists: false } }, { rescheduledToDate: null }],
  };
  const rows = await collection<AppointmentDoc>("appointments")
    .find(query, mongoOptions())
    .sort({ visitDate: -1, tokenNo: -1 })
    .limit(limit)
    .toArray();
  return hydrate(rows);
}

/** Drop finished visits older than the clinic retention window. Active visits are never removed. */
export async function purgeExpiredAppointments(clinicId: string, cutoffDate: string) {
  const result = await collection<AppointmentDoc>("appointments").deleteMany(
    { clinicId, visitDate: { $lt: cutoffDate }, status: { $in: TERMINAL_STATUSES } },
    mongoOptions(),
  );
  return result.deletedCount;
}

export async function listPatientIdsWithAppointments(clinicId: string) {
  return collection<AppointmentDoc>("appointments").distinct("patientId", { clinicId }, mongoOptions());
}

/** Missed visits in the window that were not already moved to a new day. */
export async function findRecentNoShows(clinicId: string, fromDate: string, toDate: string) {
  const rows = await collection<AppointmentDoc>("appointments")
    .find(
      {
        clinicId,
        status: "no_show",
        visitDate: { $gte: fromDate, $lte: toDate },
        deletedAt: null,
        $or: [{ rescheduledToDate: { $exists: false } }, { rescheduledToDate: null }],
      },
      mongoOptions(),
    )
    .toArray();
  return hydrate(rows);
}

/** The visit a REBOOK reply refers to: the patient's latest missed (or clinic-cancelled) visit here. */
export async function latestNoShowForPhone(
  clinicId: string,
  phone: string,
  fromDate: string,
  status: "no_show" | "cancelled" | "done" = "no_show",
) {
  const patients = await collection<PatientDoc>("patients")
    .find({ clinicId, phoneE164: phone, deletedAt: null }, mongoOptions())
    .project<{ _id: string }>({ _id: 1 })
    .toArray();
  const rows = await collection<AppointmentDoc>("appointments")
    .find(
      {
        clinicId,
        patientId: { $in: patients.map((row) => row._id) },
        status,
        visitDate: { $gte: fromDate },
        deletedAt: null,
        $or: [{ rescheduledToDate: { $exists: false } }, { rescheduledToDate: null }],
      },
      mongoOptions(),
    )
    .sort({ visitDate: -1 })
    .limit(1)
    .toArray();
  const [mapped] = await hydrate(rows);
  return mapped;
}

export async function hasAnyUpcomingVisit(patientId: string, fromDate: string) {
  const row = await collection<AppointmentDoc>("appointments").findOne(
    { patientId, visitDate: { $gte: fromDate }, status: { $in: ACTIVE_STATUSES }, deletedAt: null },
    mongoOptions(),
  );
  return Boolean(row);
}

export async function scheduleRefill(appointmentId: string, dueDate: string | null) {
  await collection<AppointmentDoc>("appointments").updateOne(
    { _id: appointmentId },
    { $set: { refillDueDate: dueDate, refillStatus: dueDate ? "pending" : null } },
    mongoOptions(),
  );
}

export async function findDueRefills(clinicId: string, today: string, fromDate: string) {
  const rows = await collection<AppointmentDoc>("appointments")
    .find({ clinicId, refillStatus: "pending", refillDueDate: { $gte: fromDate, $lte: today } }, mongoOptions())
    .toArray();
  return hydrate(rows);
}

export async function markRefillSent(appointmentId: string) {
  await collection<AppointmentDoc>("appointments").updateOne(
    { _id: appointmentId },
    { $set: { refillStatus: "sent" } },
    mongoOptions(),
  );
}

const MIN_LEARNED_SAMPLES = 5;
const MAX_LEARNED_MINUTES = 120;

/**
 * Typical real consultation length for a doctor, from their latest finished visits. Null until there
 * are enough timed visits to trust it. The median ignores a visit left open over lunch.
 */
export async function learnedConsultMinutes(doctorId: string): Promise<number | null> {
  const rows = await collection<AppointmentDoc>("appointments")
    .find({ doctorId, status: "done", startedAt: { $type: "string" }, completedAt: { $type: "string" } }, mongoOptions())
    .sort({ completedAt: -1 })
    .limit(50)
    .project<{ startedAt: string; completedAt: string }>({ startedAt: 1, completedAt: 1 })
    .toArray();
  const minutes = rows
    .map((row) => (new Date(row.completedAt).getTime() - new Date(row.startedAt).getTime()) / 60_000)
    .filter((value) => value >= 1 && value <= MAX_LEARNED_MINUTES)
    .sort((a, b) => a - b);
  if (minutes.length < MIN_LEARNED_SAMPLES) return null;
  return Math.max(1, Math.round(minutes[Math.floor(minutes.length / 2)] ?? 0));
}

/** One clinic day in numbers, for the owner's evening mail. No patient details. */
export async function clinicDayTotals(clinicId: string, date: string, nextDate: string) {
  const rows = await collection<AppointmentDoc>("appointments")
    .find({ clinicId, visitDate: date, deletedAt: null }, mongoOptions())
    .project<{ status: ApptStatus; source: ApptSource; paymentStatus?: PaymentStatus; paymentMode?: PaymentMode | null; consultationFee?: number | null; rescheduledToDate?: string | null }>({
      status: 1,
      source: 1,
      paymentStatus: 1,
      paymentMode: 1,
      consultationFee: 1,
      rescheduledToDate: 1,
    })
    .toArray();
  const visits = rows.filter((row) => !row.rescheduledToDate);
  const collectedByMode: Record<string, number> = {};
  let collected = 0;
  for (const row of visits) {
    if (row.paymentStatus !== "paid" || !row.consultationFee) continue;
    collected += row.consultationFee;
    const mode = row.paymentMode ?? "other";
    collectedByMode[mode] = (collectedByMode[mode] ?? 0) + row.consultationFee;
  }
  const count = (status: ApptStatus) => visits.filter((row) => row.status === status).length;
  return {
    total: visits.length,
    done: count("done"),
    noShow: count("no_show"),
    cancelled: count("cancelled"),
    walkIns: visits.filter((row) => row.source === "walkin").length,
    whatsapp: visits.filter((row) => row.source === "whatsapp").length,
    collected,
    collectedByMode,
    bookedNextDay: await collection<AppointmentDoc>("appointments").countDocuments(
      { clinicId, visitDate: nextDate, status: { $in: ACTIVE_STATUSES }, deletedAt: null },
      mongoOptions(),
    ),
  };
}

export async function updateClinicalNotes(appointmentId: string, notes: string | null) {
  await collection<AppointmentDoc>("appointments").updateOne({ _id: appointmentId }, { $set: { clinicalNotes: notes } }, mongoOptions());
}

/**
 * One patient's medical visits, newest first: only this patient (not others on the same phone),
 * only visits that happened or are happening, with what the doctor recorded.
 */
export async function listMedicalVisits(clinicId: string, patientId: string, limit = 30) {
  const rows = await collection<AppointmentDoc>("appointments")
    .find({ clinicId, patientId, status: { $in: ["done", "in_consultation", "arrived"] } }, mongoOptions())
    .sort({ visitDate: -1, createdAt: -1 })
    .limit(limit)
    .toArray();
  const doctors = await collection<DoctorDoc>("doctors")
    .find({ _id: { $in: [...new Set(rows.map((row) => row.doctorId))] } }, mongoOptions())
    .toArray();
  const names = new Map(doctors.map((row) => [row._id, row.name]));
  return rows.map((row) => ({
    id: row._id,
    visitDate: row.visitDate,
    status: row.status,
    doctorId: row.doctorId,
    doctorName: names.get(row.doctorId) ?? row.digitalRx?.doctorName ?? "",
    vitals: row.vitals ?? null,
    rx: row.digitalRx ?? null,
    notes: row.clinicalNotes ?? null,
  }));
}

/** Finished visits since `fromDate` whose prescription asked for WhatsApp dose reminders. */
export async function listDoseReminderVisits(clinicId: string, fromDate: string) {
  const rows = await collection<AppointmentDoc>("appointments")
    .find({ clinicId, status: "done", visitDate: { $gte: fromDate }, "digitalRx.doseReminders": true, deletedAt: null }, mongoOptions())
    .limit(2000)
    .toArray();
  const sent = new Map(rows.map((row) => [row._id, row.doseSent ?? []]));
  return (await hydrate(rows)).map((visit) => ({ ...visit, doseSent: sent.get(visit.id) ?? [] }));
}

/** Takes one dose slot for sending; false when another run already took it. */
export async function claimDoseSlot(appointmentId: string, key: string) {
  const result = await collection<AppointmentDoc>("appointments").updateOne(
    { _id: appointmentId, doseSent: { $ne: key } },
    { $push: { doseSent: { $each: [key], $slice: -200 } } },
    mongoOptions(),
  );
  return result.modifiedCount > 0;
}

/**
 * Follow-ups already reminded once whose date passed `minDays` to `maxDays` ago, with no second
 * reminder yet. The patient may have come back since; the caller checks that.
 */
export async function findFollowUpNudges(clinicId: string, fromDate: string, toDate: string) {
  const rows = await collection<AppointmentDoc>("appointments")
    .find(
      {
        clinicId,
        followUpStatus: "recalled",
        followUpDate: { $gte: fromDate, $lte: toDate },
        deletedAt: null,
        $or: [{ followUpNudgedAt: { $exists: false } }, { followUpNudgedAt: null }],
      },
      mongoOptions(),
    )
    .limit(500)
    .toArray();
  return hydrate(rows);
}

/** Claims the one extra reminder for this follow-up; false if another run already took it. */
export async function claimFollowUpNudge(appointmentId: string) {
  const result = await collection<AppointmentDoc>("appointments").updateOne(
    { _id: appointmentId, $or: [{ followUpNudgedAt: { $exists: false } }, { followUpNudgedAt: null }] },
    { $set: { followUpNudgedAt: new Date().toISOString() } },
    mongoOptions(),
  );
  return result.modifiedCount > 0;
}

/** True when the patient has any visit after this date (seen, or booked and still open). */
export async function hasVisitAfter(patientId: string, afterDate: string) {
  const row = await collection<AppointmentDoc>("appointments").findOne(
    { patientId, visitDate: { $gt: afterDate }, status: { $in: ["done", ...ACTIVE_STATUSES] }, deletedAt: null },
    mongoOptions(),
  );
  return Boolean(row);
}

/** The patient's latest prescription with dose reminders that has sent at least one, for a "Taken" tap. */
export async function findLatestDoseVisit(clinicId: string, phone: string, sinceDate: string) {
  const patients = await collection<PatientDoc>("patients")
    .find({ clinicId, phoneE164: phone, deletedAt: null }, mongoOptions())
    .project<{ _id: string }>({ _id: 1 })
    .toArray();
  if (!patients.length) return null;
  const row = await collection<AppointmentDoc>("appointments").findOne(
    {
      clinicId,
      patientId: { $in: patients.map((patient) => patient._id) },
      "digitalRx.doseReminders": true,
      visitDate: { $gte: sinceDate },
      "doseSent.0": { $exists: true },
      deletedAt: null,
    },
    { ...mongoOptions(), sort: { visitDate: -1 } },
  );
  return row ? { id: row._id, patientId: row.patientId, lastSlot: row.doseSent?.at(-1) ?? null } : null;
}

/** For a page of patients: how many visits they finished, the last one, and the next one booked. */
export async function visitSummaryFor(clinicId: string, patientIds: string[], today: string) {
  if (patientIds.length === 0) return new Map<string, { visits: number; lastVisit: string | null; nextVisit: string | null }>();
  const rows = await collection<AppointmentDoc>("appointments")
    .aggregate<{ _id: string; visits: number; lastVisit: string | null; nextVisit: string | null }>(
      [
        { $match: { clinicId, patientId: { $in: patientIds } } },
        {
          $group: {
            _id: "$patientId",
            visits: { $sum: { $cond: [{ $eq: ["$status", "done"] }, 1, 0] } },
            lastVisit: { $max: { $cond: [{ $eq: ["$status", "done"] }, "$visitDate", null] } },
            nextVisit: {
              $min: { $cond: [{ $and: [{ $in: ["$status", ["booked", "arrived", "in_consultation"]] }, { $gte: ["$visitDate", today] }] }, "$visitDate", null] },
            },
          },
        },
      ],
      mongoOptions(),
    )
    .toArray();
  return new Map(rows.map((row) => [row._id, { visits: row.visits, lastVisit: row.lastVisit ?? null, nextVisit: row.nextVisit ?? null }]));
}

export type VisitHistoryFilter = {
  fromDate: string;
  toDate: string;
  doctorId?: string;
  status?: ApptStatus;
  source?: ApptSource;
  payment?: PaymentStatus;
  q?: string;
  page: number;
  pageSize: number;
};

/**
 * Every visit in a date range, newest first, one page at a time: the History table. Rows moved by a
 * reschedule are left out (the new booking stands for them). Counts by status and by how the patient
 * came use every other filter, so the chips always add up to what the table can show.
 */
export async function pageVisitHistory(clinicId: string, filter: VisitHistoryFilter) {
  const base: Record<string, unknown> = {
    clinicId,
    deletedAt: null,
    visitDate: { $gte: filter.fromDate, $lte: filter.toDate },
    $or: [{ rescheduledToDate: { $exists: false } }, { rescheduledToDate: null }],
  };
  if (filter.doctorId && filter.doctorId !== "all") base.doctorId = filter.doctorId;
  if (filter.payment) base.paymentStatus = filter.payment === "pending" ? { $nin: ["paid", "free"] } : filter.payment;
  const text = (filter.q ?? "").trim();
  const byCase = caseLookup(text);
  const shortId = shortCaseLookup(text);
  if (shortId) {
    delete base.visitDate;
    base.caseId = shortId;
  } else if (byCase) {
    // Lookup can find an old prescription outside the visible date range.
    // Clinic, doctor, status and deletion filters are still enforced.
    delete base.visitDate;
    base._id = byCase;
  } else if (text) {
    const { patientSearchFilter } = await import("./patient.repository.ts");
    const matched = await collection<PatientDoc>("patients")
      .find(patientSearchFilter(clinicId, text) as never, { ...mongoOptions(), projection: { _id: 1 } })
      .limit(2000)
      .toArray();
    const or: object[] = [{ patientId: { $in: matched.map((row) => row._id) } }];
    // A short number is also a queue number ("12").
    if (/^#?\d{1,4}$/.test(text)) or.push({ tokenNo: Number(text.replace("#", "")) });
    base.$and = [{ $or: or }];
  }
  const query = { ...base };
  if (filter.status) query.status = filter.status;
  if (filter.source) query.source = filter.source;
  const withoutStatus = { ...base, ...(filter.source ? { source: filter.source } : {}) };
  const withoutSource = { ...base, ...(filter.status ? { status: filter.status } : {}) };
  const appointments = collection<AppointmentDoc>("appointments");
  const [rows, total, byStatus, bySource] = await Promise.all([
    appointments
      .find(query, mongoOptions())
      .sort({ visitDate: -1, tokenNo: -1 })
      .skip((filter.page - 1) * filter.pageSize)
      .limit(filter.pageSize)
      .toArray(),
    appointments.countDocuments(query, mongoOptions()),
    appointments.aggregate<{ _id: string; count: number }>([{ $match: withoutStatus }, { $group: { _id: "$status", count: { $sum: 1 } } }], mongoOptions()).toArray(),
    appointments.aggregate<{ _id: string; count: number }>([{ $match: withoutSource }, { $group: { _id: "$source", count: { $sum: 1 } } }], mongoOptions()).toArray(),
  ]);
  const tally = (list: Array<{ _id: string; count: number }>) => Object.fromEntries(list.map((row) => [row._id, row.count])) as Record<string, number>;
  return { rows: await hydrate(rows), total, byStatus: tally(byStatus), bySource: tally(bySource) };
}
