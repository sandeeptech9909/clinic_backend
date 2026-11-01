import { collection, mongoOptions } from "../db/database.ts";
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
  id: string;
  clinicId: string;
  doctorId: string;
  patientId: string;
  visitDate: string;
  tokenNo: number;
  source: ApptSource;
  status: ApptStatus;
  patientName: string;
  patientFirstName?: string | null;
  patientLastName?: string | null;
  patientGender?: "male" | "female" | "other" | null;
  patientPhone: string;
  patientAge: number | null;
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
  vitals?: PatientVitals | null;
  digitalRx?: DigitalRx | null;
  rescheduledFromDate?: string | null;
  rescheduledFromToken?: number | null;
  rescheduledToDate?: string | null;
  rescheduledToToken?: number | null;
};

type AppointmentDoc = {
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
  vitals?: PatientVitals | null;
  digitalRx?: DigitalRx | null;
  rescheduledFromDate?: string | null;
  rescheduledFromToken?: number | null;
  rescheduledToDate?: string | null;
  rescheduledToToken?: number | null;
};

type PatientDoc = {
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

async function hydrate(rows: AppointmentDoc[]): Promise<AppointmentRecord[]> {
  const patientIds = [...new Set(rows.map((row) => row.patientId))];
  const doctorIds = [...new Set(rows.map((row) => row.doctorId))];
  const patients = await collection<PatientDoc>("patients")
    .find({ _id: { $in: patientIds } }, mongoOptions())
    .toArray();
  const doctors = await collection<DoctorDoc>("doctors")
    .find({ _id: { $in: doctorIds } }, mongoOptions())
    .toArray();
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
        clinicId: row.clinicId,
        doctorId: row.doctorId,
        patientId: row.patientId,
        visitDate: row.visitDate,
        tokenNo: row.tokenNo,
        source: row.source,
        status: row.status,
        patientName: patient.name,
        patientFirstName: patient.firstName ?? null,
        patientLastName: patient.lastName ?? null,
        patientGender: patient.gender ?? null,
        patientPhone: patient.deletedAt ? "" : patient.phoneE164,
        patientAge: patient.age,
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
        vitals: row.vitals ?? null,
        digitalRx: row.digitalRx ?? null,
        rescheduledFromDate: row.rescheduledFromDate ?? null,
        rescheduledFromToken: row.rescheduledFromToken ?? null,
        rescheduledToDate: row.rescheduledToDate ?? null,
        rescheduledToToken: row.rescheduledToToken ?? null,
      },
    ];
  });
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
        followUpNotes: followUpNotes ?? null,
        followUpStatus: followUpDate ? "pending" : null,
      },
    },
    mongoOptions(),
  );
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

export async function countActive(doctorId: string, visitDate: string) {
  return collection<AppointmentDoc>("appointments").countDocuments(
    { doctorId, visitDate, status: { $in: ACTIVE_STATUSES }, deletedAt: null },
    mongoOptions(),
  );
}

/** Open visits still in the queue for this doctor (any day). */
export async function countOpenAppointmentsForDoctor(doctorId: string) {
  return collection<AppointmentDoc>("appointments").countDocuments(
    { doctorId, status: { $in: ACTIVE_STATUSES }, deletedAt: null },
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
  // Automatically rollover/close uncompleted visits from past days when clinic opens today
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
  vitals?: PatientVitals | null;
}) {
  await collection<AppointmentDoc>("appointments").insertOne(
    {
      _id: input.id,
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
      vitals: input.vitals ?? null,
      digitalRx: null,
    },
    mongoOptions(),
  );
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
  payment: { consultationFee?: number | null; paymentStatus: PaymentStatus; paymentMode?: PaymentMode | null },
) {
  const set: Record<string, unknown> = {
    paymentStatus: payment.paymentStatus,
    paymentMode: payment.paymentMode ?? null,
  };
  if (payment.consultationFee !== undefined) {
    set.consultationFee = payment.consultationFee;
  }
  await collection<AppointmentDoc>("appointments").updateOne(
    { _id: appointmentId },
    { $set: set },
    mongoOptions(),
  );
}

export async function savePrescription(appointmentId: string, rx: DigitalRx) {
  await collection<AppointmentDoc>("appointments").updateOne(
    { _id: appointmentId },
    { $set: { digitalRx: rx } },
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

export async function activeAppointmentsForPhone(phone: string) {
  const patients = await collection<PatientDoc>("patients")
    .find({ phoneE164: phone, deletedAt: null }, mongoOptions())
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
  const names = new Map(doctors.map((row) => [row._id, row.name]));
  return rows.map((row) => ({
    visitDate: row.visitDate,
    tokenNo: row.tokenNo,
    status: row.rescheduledToDate ? "rescheduled" : row.status,
    doctorName: names.get(row.doctorId) ?? "",
    source: row.source,
    timeSlot: row.timeSlot ?? null,
    consultationFee: row.consultationFee ?? null,
    paymentStatus: row.paymentStatus ?? null,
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

