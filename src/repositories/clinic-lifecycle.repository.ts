import { collection, getDatabase, mongoOptions, transaction } from "../db/database.ts";
import { forgetCachedLogins } from "../lib/login-cache.ts";
import { AppError } from "../lib/errors.ts";
import { forgetClinic } from "../lib/sync-cache.ts";
import type { ClinicStatus } from "../domain.ts";
import { dropMessageJobs, stopClinicWork, stopEmailRetries, stopWaitingMessages, waitingMessageIds } from "./stop-work.repository.ts";

function db(name: string) {
  return collection(name) as any;
}

const LIVE = ["booked", "arrived", "in_consultation"];

function notDeleted() {
  return { deletedAt: null };
}

/** Pause doctors, sign every clinic login out and stop what was waiting to be sent when a clinic leaves Active. Turning Active again restores only the doctors this pause stopped. */
export async function applyClinicAccessHold(clinicId: string, next: ClinicStatus, previous: ClinicStatus) {
  if (next === "active" && previous !== "active") {
    await db("doctors").updateMany(
      { clinicId, heldByClinic: true, ...notDeleted() },
      { $set: { isActive: true, heldByClinic: false } },
      mongoOptions(),
    );
    return;
  }
  if (next !== "active" && previous === "active") {
    await db("doctors").updateMany(
      { clinicId, isActive: true, ...notDeleted() },
      { $set: { isActive: false, heldByClinic: true } },
      mongoOptions(),
    );
    forgetCachedLogins();
    await db("staff").updateMany({ clinicId }, { $inc: { tokenVersion: 1 } }, mongoOptions());
    await stopClinicWork(clinicId, "the account was suspended");
  }
}

export async function softDeleteClinic(clinicId: string, reason: string) {
  const now = new Date().toISOString();
  await transaction(async () => {
    const clinic = await db("clinics").findOne(
      { _id: clinicId },
      mongoOptions(),
    );
    if (!clinic) throw new AppError(404, "Clinic not found");
    if (clinic.deletedAt) throw new AppError(409, "This clinic is already archived");
    await db("clinics").updateOne(
      { _id: clinicId },
      {
        $set: {
          deletedAt: now,
          status: "inactive",
          statusReason: reason.trim() || "Archived by ClinicTurn",
        },
      },
      mongoOptions(),
    );
    await db("doctors").updateMany(
      { clinicId, ...notDeleted() },
      [
        {
          $set: {
            wasActiveBeforeArchive: { $or: ["$isActive", { $eq: ["$heldByClinic", true] }] },
            isActive: false,
            heldByClinic: false,
            deletedAt: now,
            archivedWithClinic: now,
          },
        },
      ],
      mongoOptions(),
    );
    // Keep the org owner login alive — they may still need to switch to a sibling branch.
    forgetCachedLogins();
    await db("staff").updateMany(
      { clinicId, role: { $ne: "owner" }, ...notDeleted() },
      { $set: { deletedAt: now, archivedWithClinic: now }, $inc: { tokenVersion: 1 } },
      mongoOptions(),
    );
    await archiveAppointments({ clinicId }, "archivedWithClinic", now);
    await db("patients").updateMany(
      { clinicId, ...notDeleted() },
      { $set: { deletedAt: now, archivedWithClinic: now } },
      mongoOptions(),
    );
    await stampClinicRows(clinicId, now);
  });
  await stopClinicWork(clinicId, "the account was closed");
  await forgetClinic(clinicId);
  // If this was the org primary, promote another live sibling so plan/billing still have a home.
  try {
    const { promoteOrgPrimaryAfterArchive } = await import("../lib/org-branches.ts");
    await promoteOrgPrimaryAfterArchive(clinicId);
  } catch {
    // Archive already committed; promotion is best-effort.
  }
}

export async function restoreClinic(clinicId: string) {
  await transaction(async () => {
    const clinic = await db("clinics").findOne({ _id: clinicId }, mongoOptions());
    if (!clinic) throw new AppError(404, "Clinic not found");
    if (!clinic.deletedAt) throw new AppError(409, "This clinic is not archived");
    const stamp = clinic.deletedAt;
    await db("clinics").updateOne(
      { _id: clinicId },
      { $set: { deletedAt: null, status: "active", statusReason: null } },
      mongoOptions(),
    );
    await db("doctors").updateMany(
      { clinicId, archivedWithClinic: stamp },
      [
        {
          $set: {
            isActive: { $eq: ["$wasActiveBeforeArchive", true] },
            wasActiveBeforeArchive: false,
            heldByClinic: false,
            deletedAt: null,
            archivedWithClinic: null,
          },
        },
      ],
      mongoOptions(),
    );
    forgetCachedLogins();
    await db("staff").updateMany(
      { clinicId, archivedWithClinic: stamp },
      { $set: { deletedAt: null, archivedWithClinic: null } },
      mongoOptions(),
    );
    await restoreAppointments({ clinicId, archivedWithClinic: stamp }, "archivedWithClinic");
    await db("patients").updateMany(
      { clinicId, archivedWithClinic: stamp },
      { $set: { deletedAt: null, archivedWithClinic: null } },
      mongoOptions(),
    );
    await clearClinicStamp(clinicId, stamp);
  });
}

/**
 * Kept when a clinic is deleted for good:
 * - payments: ClinicTurn's own sales records (plan, credits, seats). No patient name or phone.
 * - tax_documents: the clinic's GST invoices and receipts, which tax law asks to keep. The
 *   patient's name is removed from them below.
 * Dental-lab collections are handled on their own (see below).
 */
const KEPT_ON_CLINIC_DELETE = new Set(["payments", "tax_documents"]);

/** Removes a clinic's stored files (logo, banner, photos). Set once at startup by the app. */
let removeClinicFiles: ((clinicId: string) => Promise<void>) | null = null;
export function setClinicFileRemover(remove: (clinicId: string) => Promise<void>) {
  removeClinicFiles = remove;
}

function escapeRegex(text: string) {
  return text.replace(/[.*+?^${}()|[\]\\]/g, "\\$&");
}

/**
 * Deletes a clinic and everything it owns: patients, visits, messages, lab reports, care records,
 * consent log, files, and every other collection that carries its clinicId. The collections are
 * listed from the database at run time, so a collection added later is never left behind.
 * The clinic row goes last: if anything fails part-way, the clinic is still there and the
 * delete can simply be run again.
 */
export async function hardDeleteClinic(clinicId: string) {
  const clinic = await db("clinics").findOne({ _id: clinicId }, mongoOptions());
  if (!clinic) throw new AppError(404, "Clinic not found");

  // Closed first, so no booking, reminder or message starts while its data is being removed.
  await db("clinics").updateOne(
    { _id: clinicId },
    { $set: { status: "inactive", deletedAt: clinic.deletedAt ?? new Date().toISOString() } },
    mongoOptions(),
  );
  const waiting = await waitingMessageIds({ clinicId });

  // Rows keyed by doctor or login rather than by clinic.
  const doctors = await db("doctors").find({ clinicId }, mongoOptions()).toArray();
  const staff = await db("staff").find({ clinicId }, mongoOptions()).toArray();
  await removeDoctorGraph(doctors.map((row: { _id: string }) => row._id));
  const staffIds = staff.map((row: { _id: string }) => row._id);
  if (staffIds.length > 0) {
    await db("password_resets").deleteMany({ staffId: { $in: staffIds } }, mongoOptions());
    await db("email_verifications").deleteMany({ staffId: { $in: staffIds } }, mongoOptions());
    // Only mails about this account: the same person may run another clinic.
    await stopEmailRetries({ clinicId: { $in: ["", clinicId] }, to: { $in: staff.map((row: { email?: string }) => row.email).filter(Boolean) } });
  }

  const names = (await getDatabase().listCollections({}, { nameOnly: true }).toArray())
    .map((row) => row.name)
    .filter((name) => !name.startsWith("system."));
  for (const name of names) {
    if (name === "clinics" || KEPT_ON_CLINIC_DELETE.has(name) || name.startsWith("dental_lab_")) continue;
    await db(name).deleteMany({ clinicId }, mongoOptions());
  }

  // Rows that carry the clinic only in their id or inside another field.
  const ownPrefix = { $regex: `^${escapeRegex(clinicId)}:` };
  await db("booking_otps").deleteMany({ _id: ownPrefix }, mongoOptions());
  await db("payment_intents").deleteMany({ "order.clinicId": clinicId }, mongoOptions());

  // A dental lab's own work: cases, case files, invoices, rates, its clients list, profile and
  // number counters. Another lab's records about this clinic as its customer stay with that lab.
  for (const name of names.filter((row) => row.startsWith("dental_lab_"))) {
    await db(name).deleteMany({ labId: clinicId }, mongoOptions());
  }
  await db("dental_lab_profiles").deleteMany({ _id: clinicId }, mongoOptions());
  await db("dental_lab_counters").deleteMany({ _id: ownPrefix }, mongoOptions());

  // Tax records stay for the law, but no longer name the patient.
  await db("tax_documents").updateMany({ clinicId }, { $set: { patientName: "Deleted patient" } }, mongoOptions());

  await db("clinics").deleteOne({ _id: clinicId }, mongoOptions());
  forgetCachedLogins();
  // A message being sent as the delete ran may have written one more row.
  waiting.push(...(await waitingMessageIds({ clinicId })));
  for (const name of ["messages", "conversations", "inbox_items", "mail_outbox"]) await db(name).deleteMany({ clinicId }, mongoOptions());
  await dropMessageJobs([...new Set(waiting)]);
  await forgetClinic(clinicId);

  // Files last: the data is already gone, so a storage hiccup is logged, not shown as a failed delete.
  if (removeClinicFiles) {
    await removeClinicFiles(clinicId).catch((error) => {
      console.error(`clinic files not removed ${clinicId}: ${error instanceof Error ? error.message : "unknown"}`);
    });
  }
}

export async function softDeleteDoctor(clinicId: string, doctorId: string) {
  const now = new Date().toISOString();
  const visits = await visitIds(clinicId, doctorId);
  await transaction(async () => {
    const doctor = await db("doctors").findOne(
      { _id: doctorId, clinicId },
      mongoOptions(),
    );
    if (!doctor) throw new AppError(404, "Doctor not found");
    if (doctor.deletedAt) throw new AppError(409, "This doctor is already archived");
    await db("doctors").updateOne(
      { _id: doctorId },
      [
        {
          $set: {
            wasActiveBeforeArchive: "$isActive",
            isActive: false,
            heldByClinic: false,
            deletedAt: now,
            archivedWithDoctor: now,
          },
        },
      ],
      mongoOptions(),
    );
    if (doctor.staffId) {
      const linked = await db("staff").findOne({ _id: doctor.staffId, clinicId }, mongoOptions());
      if (linked && linked.role !== "owner") {
        forgetCachedLogins();
        await db("staff").updateOne(
          { _id: doctor.staffId, clinicId, ...notDeleted() },
          { $set: { deletedAt: now, archivedWithDoctor: now }, $inc: { tokenVersion: 1 } },
          mongoOptions(),
        );
      }
    }
    await archiveAppointments({ clinicId, doctorId }, "archivedWithDoctor", now);
  });
  await stopWaitingMessages({ clinicId, appointmentId: { $in: visits } }, "the doctor was removed");
}

export async function restoreDoctor(clinicId: string, doctorId: string) {
  await transaction(async () => {
    const doctor = await db(
      "doctors",
    ).findOne({ _id: doctorId, clinicId }, mongoOptions());
    if (!doctor?.deletedAt) throw new AppError(404, "Archived doctor not found");
    if (doctor.archivedWithClinic) throw new AppError(409, "Restore the clinic first");
    const stamp = doctor.archivedWithDoctor || doctor.deletedAt;
    await db("doctors").updateOne(
      { _id: doctorId },
      [
        {
          $set: {
            isActive: { $eq: ["$wasActiveBeforeArchive", true] },
            wasActiveBeforeArchive: false,
            deletedAt: null,
            archivedWithDoctor: null,
          },
        },
      ],
      mongoOptions(),
    );
    if (doctor.staffId) {
      const linked = await db("staff").findOne({ _id: doctor.staffId, clinicId }, mongoOptions());
      if (linked && linked.role !== "owner" && linked.archivedWithDoctor === stamp) {
        forgetCachedLogins();
        await db("staff").updateOne(
          { _id: doctor.staffId },
          { $set: { deletedAt: null, archivedWithDoctor: null } },
          mongoOptions(),
        );
      }
    }
    await restoreAppointments({ clinicId, doctorId, archivedWithDoctor: stamp }, "archivedWithDoctor");
  });
}

export async function hardDeleteDoctor(clinicId: string, doctorId: string) {
  const visits = await visitIds(clinicId, doctorId);
  await transaction(async () => {
    const doctor = await db("doctors").findOne(
      { _id: doctorId, clinicId },
      mongoOptions(),
    );
    if (!doctor) throw new AppError(404, "Doctor not found");
    const linked = doctor.staffId
      ? await db("staff").findOne({ _id: doctor.staffId, clinicId }, mongoOptions())
      : null;
    if (linked?.role === "owner") {
      throw new AppError(400, "This login is the clinic owner. Archive or delete the clinic instead.");
    }
    await removeDoctorGraph([doctorId]);
    await db("appointments").deleteMany({ clinicId, doctorId }, mongoOptions());
    if (linked) await removeStaffRow(doctor.staffId);
    await db("doctors").deleteOne({ _id: doctorId, clinicId }, mongoOptions());
  });
  await stopWaitingMessages({ clinicId, appointmentId: { $in: visits } }, "the doctor was removed");
}

export async function softDeleteStaff(clinicId: string, staffId: string) {
  const now = new Date().toISOString();
  const visits = await staffVisitIds(clinicId, staffId);
  await transaction(async () => {
    const staff = await db("staff").findOne(
      { _id: staffId, clinicId },
      mongoOptions(),
    );
    if (!staff) throw new AppError(404, "Staff login not found");
    if (staff.role === "superadmin") throw new AppError(403, "That account cannot be removed here");
    if (staff.deletedAt) throw new AppError(409, "This login is already archived");
    const doctor = await db("doctors").findOne(
      { staffId, clinicId, ...notDeleted() },
      mongoOptions(),
    );
    forgetCachedLogins();
    await db("staff").updateOne(
      { _id: staffId },
      { $set: { deletedAt: now, archivedWithDoctor: doctor ? now : null }, $inc: { tokenVersion: 1 } },
      mongoOptions(),
    );
    if (doctor) {
      await db("doctors").updateOne(
        { _id: doctor._id },
        [
          {
            $set: {
              wasActiveBeforeArchive: "$isActive",
              isActive: false,
              heldByClinic: false,
              deletedAt: now,
              archivedWithDoctor: now,
            },
          },
        ],
        mongoOptions(),
      );
      await archiveAppointments({ clinicId, doctorId: doctor._id }, "archivedWithDoctor", now);
    }
  });
  await stopWaitingMessages({ clinicId, appointmentId: { $in: visits } }, "the doctor was removed");
}

export async function restoreStaff(clinicId: string, staffId: string) {
  await transaction(async () => {
    const staff = await db(
      "staff",
    ).findOne({ _id: staffId, clinicId }, mongoOptions());
    if (!staff?.deletedAt) throw new AppError(404, "Archived login not found");
    if (staff.archivedWithClinic) throw new AppError(409, "Restore the clinic first");
    const stamp = staff.archivedWithDoctor;
    forgetCachedLogins();
    await db("staff").updateOne(
      { _id: staffId },
      { $set: { deletedAt: null, archivedWithDoctor: null } },
      mongoOptions(),
    );
    if (!stamp) return;
    const doctor = await db("doctors").findOne(
      { staffId, clinicId, archivedWithDoctor: stamp },
      mongoOptions(),
    );
    if (!doctor) return;
    await db("doctors").updateOne(
      { _id: doctor._id },
      [
        {
          $set: {
            isActive: { $eq: ["$wasActiveBeforeArchive", true] },
            wasActiveBeforeArchive: false,
            deletedAt: null,
            archivedWithDoctor: null,
          },
        },
      ],
      mongoOptions(),
    );
    await restoreAppointments({ clinicId, doctorId: doctor._id, archivedWithDoctor: stamp }, "archivedWithDoctor");
  });
}

export async function hardDeleteStaff(clinicId: string, staffId: string) {
  const visits = await staffVisitIds(clinicId, staffId);
  await transaction(async () => {
    const staff = await db("staff").findOne({ _id: staffId, clinicId }, mongoOptions());
    if (!staff) throw new AppError(404, "Staff login not found");
    if (staff.role === "superadmin") throw new AppError(403, "That account cannot be removed here");
    if (staff.role === "owner") {
      const owners = await db("staff").find({ clinicId, role: "owner", deletedAt: null }, mongoOptions()).toArray();
      if (owners.length <= 1) {
        throw new AppError(400, "Keep at least one clinic owner. Archive the clinic if the practice should close.");
      }
    }
    const doctor = await db("doctors").findOne({ staffId, clinicId }, mongoOptions());
    if (doctor) {
      await removeDoctorGraph([doctor._id]);
      await db("appointments").deleteMany({ clinicId, doctorId: doctor._id }, mongoOptions());
      await db("doctors").deleteOne({ _id: doctor._id }, mongoOptions());
    }
    await removeStaffRow(staffId);
  });
  await stopWaitingMessages({ clinicId, appointmentId: { $in: visits } }, "the doctor was removed");
}

/** Visits whose messages may still be waiting to go out. */
async function visitIds(clinicId: string, doctorId: string): Promise<string[]> {
  const waiting: string[] = await db("messages").distinct("appointmentId", { clinicId, direction: "out", status: "queued", appointmentId: { $ne: null } }, mongoOptions());
  if (waiting.length === 0) return [];
  return db("appointments").distinct("_id", { _id: { $in: waiting }, clinicId, doctorId }, mongoOptions());
}

async function staffVisitIds(clinicId: string, staffId: string): Promise<string[]> {
  const doctor = await db("doctors").findOne({ staffId, clinicId }, mongoOptions());
  return doctor ? visitIds(clinicId, doctor._id) : [];
}

async function archiveAppointments(filter: Record<string, unknown>, stampField: "archivedWithClinic" | "archivedWithDoctor", now: string) {
  await db("appointments").updateMany(
    { ...filter, ...notDeleted(), status: { $in: LIVE } },
    [{ $set: { previousStatus: "$status", status: "cancelled", deletedAt: now, [stampField]: now } }],
    mongoOptions(),
  );
  await db("appointments").updateMany(
    { ...filter, ...notDeleted() },
    { $set: { deletedAt: now, [stampField]: now } },
    mongoOptions(),
  );
}

async function restoreAppointments(filter: Record<string, unknown>, stampField: "archivedWithClinic" | "archivedWithDoctor") {
  await db("appointments").updateMany(
    filter,
    [
      {
        $set: {
          status: {
            $cond: [
              { $in: ["$previousStatus", ["booked", "arrived", "in_consultation", "done", "no_show", "cancelled"]] },
              "$previousStatus",
              "$status",
            ],
          },
          previousStatus: null,
          deletedAt: null,
          [stampField]: null,
        },
      },
    ],
    mongoOptions(),
  );
}

async function stampClinicRows(clinicId: string, now: string) {
  const names = ["conversations", "messages", "support_tickets", "inbox_items", "mail_outbox"] as const;
  for (const name of names) {
    await db(name).updateMany(
      { clinicId, archivedWithClinic: null },
      { $set: { archivedWithClinic: now } },
      mongoOptions(),
    );
  }
}

async function clearClinicStamp(clinicId: string, stamp: string) {
  const names = ["conversations", "messages", "support_tickets", "inbox_items", "mail_outbox"] as const;
  for (const name of names) {
    await db(name).updateMany(
      { clinicId, archivedWithClinic: stamp },
      { $set: { archivedWithClinic: null } },
      mongoOptions(),
    );
  }
}

async function removeDoctorGraph(doctorIds: string[]) {
  if (doctorIds.length === 0) return;
  await db("schedules").deleteMany({ doctorId: { $in: doctorIds } }, mongoOptions());
  await db("leaves").deleteMany({ doctorId: { $in: doctorIds } }, mongoOptions());
  await db("day_status").deleteMany({ doctorId: { $in: doctorIds } }, mongoOptions());
  await db("token_counters").deleteMany(
    { $or: doctorIds.map((id) => ({ _id: { $regex: `^${id}:` } })) },
    mongoOptions(),
  );
}

async function removeStaffRow(staffId: string) {
  const staff = await db("staff").findOne({ _id: staffId }, mongoOptions());
  if (staff?.email) await stopEmailRetries({ clinicId: { $in: ["", staff.clinicId] }, to: staff.email });
  await db("password_resets").deleteMany({ staffId }, mongoOptions());
  await db("email_verifications").deleteMany({ staffId }, mongoOptions());
  await db("staff").deleteOne({ _id: staffId }, mongoOptions());
}
