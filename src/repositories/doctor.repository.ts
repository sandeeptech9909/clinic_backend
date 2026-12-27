import { collection, isDuplicateKey, mongoOptions, readTogether } from "../db/database.ts";
import { AppError } from "../lib/errors.ts";

export type DoctorRecord = {
  id: string;
  clinicId: string;
  /** When the doctor was added; null for rows from before dates were kept. */
  createdAt: string | null;
  staffId: string | null;
  /** On a lab: this "doctor" is a collection counter, at the lab or at the patient's home. */
  labCounter: "visit" | "home" | null;
  name: string;
  specialty: string | null;
  avgConsultMinutes: number;
  isActive: boolean;
  /** The doctor (or owner) turned duty on. Off duty: patients cannot book them on WhatsApp or the QR page. */
  onDuty: boolean;
  whatsappPhone: string | null;
  qualification: string | null;
  experienceYears: number | null;
  registrationNumber: string | null;
  consultationFee: number | null;
  followUpFee: number | null;
  /** Enterprise: doctor's share of collected fees (0–100). Null = not set. */
  payoutSharePercent: number | null;
  roomNumber: string | null;
  bio: string | null;
  photoUrl: string | null;
  deletedAt: string | null;
};

export type ScheduleRecord = {
  id: string;
  doctorId: string;
  weekday: number;
  startTime: string;
  endTime: string;
  maxTokens: number;
};

type DoctorDoc = {
  _id: string;
  clinicId: string;
  /** When the doctor was added. Older rows have none. */
  createdAt?: string;
  staffId: string | null;
  labCounter?: "visit" | "home" | null;
  name: string;
  specialty: string | null;
  avgConsultMinutes: number;
  isActive: boolean;
  onDuty?: boolean;
  whatsappPhone?: string | null;
  qualification?: string | null;
  experienceYears?: number | null;
  registrationNumber?: string | null;
  consultationFee?: number | null;
  followUpFee?: number | null;
  payoutSharePercent?: number | null;
  roomNumber?: string | null;
  bio?: string | null;
  photoUrl?: string | null;
  deletedAt?: string | null;
};

type ScheduleDoc = {
  _id: string;
  doctorId: string;
  weekday: number;
  startTime: string;
  endTime: string;
  maxTokens: number;
};

type LeaveDoc = { _id: string; doctorId: string; leaveDate: string; reason: string | null };
type DelayDoc = {
  _id: string;
  doctorId: string;
  visitDate: string;
  delayMinutes: number;
  /** Set while the doctor has paused calling patients (rounds, a break), for this day only. */
  pausedAt?: string | null;
  pauseNote?: string | null;
};

function mapDoctor(row: DoctorDoc): DoctorRecord {
  return {
    id: row._id,
    clinicId: row.clinicId,
    createdAt: row.createdAt ?? null,
    staffId: row.staffId,
    labCounter: row.labCounter ?? null,
    name: row.name,
    specialty: row.specialty,
    avgConsultMinutes: row.avgConsultMinutes,
    isActive: row.isActive,
    onDuty: row.onDuty !== false,
    whatsappPhone: row.whatsappPhone ?? null,
    qualification: row.qualification ?? null,
    experienceYears: row.experienceYears ?? null,
    registrationNumber: row.registrationNumber ?? null,
    consultationFee: row.consultationFee ?? null,
    followUpFee: row.followUpFee ?? null,
    payoutSharePercent:
      typeof row.payoutSharePercent === "number" && row.payoutSharePercent >= 0 && row.payoutSharePercent <= 100
        ? Math.round(row.payoutSharePercent * 100) / 100
        : null,
    roomNumber: row.roomNumber ?? null,
    bio: row.bio ?? null,
    photoUrl: row.photoUrl ?? null,
    deletedAt: row.deletedAt ?? null,
  };
}

export async function listDoctors(clinicId: string, options?: { includeArchived?: boolean }): Promise<DoctorRecord[]> {
  const rows = await collection<DoctorDoc>("doctors")
    .find(options?.includeArchived ? { clinicId } : { clinicId, deletedAt: null }, mongoOptions())
    .sort({ name: 1 })
    .toArray();
  return rows.map(mapDoctor);
}

/** The same person as a doctor, in every branch they work at. */
export async function listDoctorsOfStaff(staffId: string): Promise<DoctorRecord[]> {
  const rows = await collection<DoctorDoc>("doctors").find({ staffId, deletedAt: null }, mongoOptions()).toArray();
  return rows.map(mapDoctor);
}

export async function listAllDoctors(options?: { includeArchived?: boolean }): Promise<DoctorRecord[]> {
  const rows = await collection<DoctorDoc>("doctors")
    .find(options?.includeArchived ? {} : { deletedAt: null }, mongoOptions())
    .sort({ name: 1 })
    .toArray();
  return rows.map(mapDoctor);
}

export async function findDoctorByRegistration(
  clinicId: string,
  registrationNumber: string,
  options?: { excludeDoctorId?: string },
): Promise<DoctorRecord | undefined> {
  const reg = registrationNumber.trim();
  if (!reg) return undefined;
  const row = await collection<DoctorDoc>("doctors").findOne(
    {
      clinicId,
      deletedAt: null,
      registrationNumber: reg,
      ...(options?.excludeDoctorId ? { _id: { $ne: options.excludeDoctorId } } : {}),
    },
    mongoOptions(),
  );
  return row ? mapDoctor(row) : undefined;
}

export async function findDoctor(clinicId: string, doctorId: string): Promise<DoctorRecord | undefined> {
  const row = await collection<DoctorDoc>("doctors").findOne({ _id: doctorId, clinicId, deletedAt: null }, mongoOptions());
  return row ? mapDoctor(row) : undefined;
}

export async function insertDoctorForStaff(input: {
  id: string;
  clinicId: string;
  staffId: string;
  name: string;
  specialty: string | null;
  avgConsultMinutes?: number;
  isActive?: boolean;
  whatsappPhone?: string | null;
  qualification?: string | null;
  experienceYears?: number | null;
  registrationNumber?: string | null;
  consultationFee?: number | null;
  followUpFee?: number | null;
  roomNumber?: string | null;
  bio?: string | null;
  photoUrl?: string | null;
}) {
  await collection<DoctorDoc>("doctors").insertOne(
    {
      _id: input.id,
      clinicId: input.clinicId,
      createdAt: new Date().toISOString(),
      staffId: input.staffId,
      name: input.name.trim(),
      specialty: input.specialty,
      avgConsultMinutes: input.avgConsultMinutes ?? 8,
      isActive: input.isActive ?? true,
      // A new doctor starts on duty, so a clinic can take bookings as soon as the doctor has hours.
      // Their hours still limit when patients can book; off duty is for leave or rounds.
      onDuty: true,
      whatsappPhone: input.whatsappPhone ?? null,
      qualification: input.qualification ?? null,
      experienceYears: input.experienceYears ?? null,
      registrationNumber: input.registrationNumber ?? null,
      consultationFee: input.consultationFee ?? null,
      followUpFee: input.followUpFee ?? null,
      roomNumber: input.roomNumber ?? null,
      bio: input.bio ?? null,
      photoUrl: input.photoUrl ?? null,
    },
    mongoOptions(),
  );
}

export async function insertDoctor(input: {
  id: string;
  clinicId: string;
  name: string;
  specialty: string | null;
  avgConsultMinutes: number;
  whatsappPhone?: string | null;
  qualification?: string | null;
  experienceYears?: number | null;
  registrationNumber?: string | null;
  consultationFee?: number | null;
  followUpFee?: number | null;
  roomNumber?: string | null;
  bio?: string | null;
  photoUrl?: string | null;
  labCounter?: "visit" | "home" | null;
}) {
  await collection<DoctorDoc>("doctors").insertOne(
    {
      _id: input.id,
      clinicId: input.clinicId,
      createdAt: new Date().toISOString(),
      staffId: null,
      name: input.name,
      specialty: input.specialty,
      avgConsultMinutes: input.avgConsultMinutes,
      isActive: true,
      // Lab counters and doctors added by admin start on duty too; only the hours limit booking.
      onDuty: true,
      whatsappPhone: input.whatsappPhone ?? null,
      qualification: input.qualification ?? null,
      experienceYears: input.experienceYears ?? null,
      registrationNumber: input.registrationNumber ?? null,
      consultationFee: input.consultationFee ?? null,
      followUpFee: input.followUpFee ?? null,
      roomNumber: input.roomNumber ?? null,
      bio: input.bio ?? null,
      photoUrl: input.photoUrl ?? null,
      labCounter: input.labCounter ?? null,
    },
    mongoOptions(),
  );
}

export async function softDeleteDoctor(clinicId: string, doctorId: string, deletedAt: string) {
  const result = await collection<DoctorDoc>("doctors").updateOne(
    { _id: doctorId, clinicId, deletedAt: null },
    { $set: { deletedAt, isActive: false } },
    mongoOptions(),
  );
  return result.matchedCount > 0;
}

export async function updateDoctor(input: {
  clinicId: string;
  doctorId: string;
  name: string;
  specialty: string | null;
  avgConsultMinutes: number;
  isActive: boolean;
  whatsappPhone?: string | null;
  qualification?: string | null;
  experienceYears?: number | null;
  registrationNumber?: string | null;
  consultationFee?: number | null;
  followUpFee?: number | null;
  payoutSharePercent?: number | null;
  roomNumber?: string | null;
  bio?: string | null;
  photoUrl?: string | null;
}) {
  const updateFields: Record<string, unknown> = {
    name: input.name,
    specialty: input.specialty,
    avgConsultMinutes: input.avgConsultMinutes,
    isActive: input.isActive,
  };
  if (input.whatsappPhone !== undefined) updateFields.whatsappPhone = input.whatsappPhone;
  if (input.qualification !== undefined) updateFields.qualification = input.qualification;
  if (input.experienceYears !== undefined) updateFields.experienceYears = input.experienceYears;
  if (input.registrationNumber !== undefined) updateFields.registrationNumber = input.registrationNumber;
  if (input.consultationFee !== undefined) updateFields.consultationFee = input.consultationFee;
  if (input.followUpFee !== undefined) updateFields.followUpFee = input.followUpFee;
  if (input.payoutSharePercent !== undefined) updateFields.payoutSharePercent = input.payoutSharePercent;
  if (input.roomNumber !== undefined) updateFields.roomNumber = input.roomNumber;
  if (input.bio !== undefined) updateFields.bio = input.bio;
  if (input.photoUrl !== undefined) updateFields.photoUrl = input.photoUrl;

  await collection<DoctorDoc>("doctors").updateOne(
    { _id: input.doctorId, clinicId: input.clinicId },
    { $set: updateFields },
    mongoOptions(),
  );
}

/** Saves the medical council number typed while writing a prescription; never replaces one already there. */
export async function setDoctorRegistration(clinicId: string, doctorId: string, registrationNumber: string) {
  await collection<DoctorDoc>("doctors").updateOne(
    { _id: doctorId, clinicId, $or: [{ registrationNumber: null }, { registrationNumber: "" }] },
    { $set: { registrationNumber } },
    mongoOptions(),
  );
}

/** Keep selected doctors active; deactivate every other doctor in the clinic. */
export async function enforceDoctorActiveSeats(clinicId: string, keepActiveIds: string[]) {
  const keep = new Set(keepActiveIds);
  const doctors = await listDoctors(clinicId);
  await Promise.all(
    doctors.map((doctor) =>
      collection<DoctorDoc>("doctors").updateOne(
        { _id: doctor.id, clinicId },
        { $set: { isActive: keep.has(doctor.id) } },
        mongoOptions(),
      ),
    ),
  );
}

/** Clear dedicated doctor WhatsApp lines (Starter / shared-desk plans). */
export async function clearDoctorWhatsappPhones(clinicId: string): Promise<number> {
  const result = await collection<DoctorDoc>("doctors").updateMany(
    { clinicId, whatsappPhone: { $nin: [null, ""] } },
    { $set: { whatsappPhone: null } },
    mongoOptions(),
  );
  return result.modifiedCount;
}

export async function listSchedules(doctorId: string): Promise<ScheduleRecord[]> {
  const rows = await collection<ScheduleDoc>("schedules").find({ doctorId }, mongoOptions()).sort({ weekday: 1 }).toArray();
  return rows.map((row) => ({
    id: row._id,
    doctorId: row.doctorId,
    weekday: row.weekday,
    startTime: row.startTime,
    endTime: row.endTime,
    maxTokens: row.maxTokens,
  }));
}

export async function replaceSchedules(
  doctorId: string,
  rows: Array<{ weekday: number; startTime: string; endTime: string; maxTokens: number }>,
) {
  await collection<ScheduleDoc>("schedules").deleteMany({ doctorId }, mongoOptions());
  if (rows.length === 0) return;
  await collection<ScheduleDoc>("schedules").insertMany(
    rows.map((row) => ({
      _id: crypto.randomUUID(),
      doctorId,
      weekday: row.weekday,
      startTime: row.startTime,
      endTime: row.endTime,
      maxTokens: row.maxTokens,
    })),
    mongoOptions(),
  );
}

export async function listLeaves(doctorId: string) {
  const rows = await collection<LeaveDoc>("leaves").find({ doctorId }, mongoOptions()).sort({ leaveDate: 1 }).toArray();
  return rows.map((row) => ({ id: row._id, doctorId: row.doctorId, leaveDate: row.leaveDate, reason: row.reason }));
}

/** Schedules and leaves for many doctors in two queries, instead of two per doctor. */
export async function schedulesAndLeavesFor(doctorIds: string[]) {
  const schedules = new Map<string, ScheduleRecord[]>(doctorIds.map((id) => [id, []]));
  const leaves = new Map<string, Array<{ id: string; doctorId: string; leaveDate: string; reason: string | null }>>(
    doctorIds.map((id) => [id, []]),
  );
  if (doctorIds.length === 0) return { schedules, leaves };
  const [scheduleRows, leaveRows] = await readTogether(
    () => collection<ScheduleDoc>("schedules").find({ doctorId: { $in: doctorIds } }, mongoOptions()).sort({ weekday: 1, startTime: 1 }).toArray(),
    () => collection<LeaveDoc>("leaves").find({ doctorId: { $in: doctorIds } }, mongoOptions()).sort({ leaveDate: 1 }).toArray(),
  );
  for (const row of scheduleRows) {
    schedules.get(row.doctorId)?.push({
      id: row._id,
      doctorId: row.doctorId,
      weekday: row.weekday,
      startTime: row.startTime,
      endTime: row.endTime,
      maxTokens: row.maxTokens,
    });
  }
  for (const row of leaveRows) {
    leaves.get(row.doctorId)?.push({ id: row._id, doctorId: row.doctorId, leaveDate: row.leaveDate, reason: row.reason });
  }
  return { schedules, leaves };
}

export async function findLeave(doctorId: string, leaveDate: string) {
  const row = await collection<LeaveDoc>("leaves").findOne({ doctorId, leaveDate }, mongoOptions());
  return row ? { id: row._id, leaveDate: row.leaveDate, reason: row.reason } : undefined;
}

export async function insertLeave(doctorId: string, leaveDate: string, reason: string | null) {
  const id = crypto.randomUUID();
  try {
    await collection<LeaveDoc>("leaves").insertOne({ _id: id, doctorId, leaveDate, reason }, mongoOptions());
  } catch (error) {
    if (isDuplicateKey(error)) throw new AppError(409, "That leave date is already saved");
    throw error;
  }
  return id;
}

export async function deleteLeave(doctorId: string, leaveDate: string) {
  await collection<LeaveDoc>("leaves").deleteOne({ doctorId, leaveDate }, mongoOptions());
}

export async function getDelay(doctorId: string, visitDate: string): Promise<number> {
  const row = await collection<DelayDoc>("day_status").findOne({ doctorId, visitDate }, mongoOptions());
  return row?.delayMinutes ?? 0;
}

/** The doctor's pause for a day, or null while patients are being called. */
export async function getPause(doctorId: string, visitDate: string): Promise<{ since: string; note: string | null } | null> {
  const row = await collection<DelayDoc>("day_status").findOne({ doctorId, visitDate }, mongoOptions());
  return row?.pausedAt ? { since: row.pausedAt, note: row.pauseNote ?? null } : null;
}

export async function setPause(doctorId: string, visitDate: string, pause: { since: string; note: string | null } | null) {
  await collection<DelayDoc>("day_status").updateOne(
    { doctorId, visitDate },
    {
      $set: { doctorId, visitDate, pausedAt: pause?.since ?? null, pauseNote: pause?.note ?? null },
      $setOnInsert: { _id: `${doctorId}:${visitDate}`, delayMinutes: 0 },
    },
    { upsert: true, ...mongoOptions() },
  );
}

export async function setDelay(doctorId: string, visitDate: string, minutes: number) {
  await collection<DelayDoc>("day_status").updateOne(
    { doctorId, visitDate },
    { $set: { doctorId, visitDate, delayMinutes: minutes }, $setOnInsert: { _id: `${doctorId}:${visitDate}` } },
    { upsert: true, ...mongoOptions() },
  );
}

/** On or off duty, from the doctor's own desk or the owner's roster. */
export async function setDoctorDuty(clinicId: string, doctorId: string, onDuty: boolean) {
  const result = await collection<DoctorDoc>("doctors").updateOne(
    { _id: doctorId, clinicId } as never,
    { $set: { onDuty, onDutyChangedAt: new Date().toISOString() } } as never,
    mongoOptions(),
  );
  return result.matchedCount > 0;
}
