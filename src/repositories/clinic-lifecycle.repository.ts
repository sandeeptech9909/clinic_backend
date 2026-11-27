import { collection, mongoOptions, transaction } from "../db/database.ts";
import { forgetCachedLogins } from "../lib/login-cache.ts";
import { AppError } from "../lib/errors.ts";
import type { ClinicStatus } from "../domain.ts";

function db(name: string) {
  return collection(name) as any;
}

const LIVE = ["booked", "arrived", "in_consultation"];

function notDeleted() {
  return { deletedAt: null };
}

/** Pause doctors and sign every clinic login out when a clinic leaves Active. Turning Active again restores only the doctors this pause stopped. */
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

export async function hardDeleteClinic(clinicId: string) {
  await transaction(async () => {
    const clinic = await db("clinics").findOne({ _id: clinicId }, mongoOptions());
    if (!clinic) throw new AppError(404, "Clinic not found");
    const doctors = await db("doctors").find({ clinicId }, mongoOptions()).toArray();
    const staff = await db("staff").find({ clinicId }, mongoOptions()).toArray();
    await removeDoctorGraph(doctors.map((row: { _id: string }) => row._id));
    const staffIds = staff.map((row: { _id: string }) => row._id);
    if (staffIds.length > 0) {
      await db("password_resets").deleteMany({ staffId: { $in: staffIds } }, mongoOptions());
      await db("email_verifications").deleteMany({ staffId: { $in: staffIds } }, mongoOptions());
    }
    await db("staff").deleteMany({ clinicId }, mongoOptions());
    await db("patients").deleteMany({ clinicId }, mongoOptions());
    await db("appointments").deleteMany({ clinicId }, mongoOptions());
    await db("conversations").deleteMany({ clinicId }, mongoOptions());
    await db("messages").deleteMany({ clinicId }, mongoOptions());
    await db("support_tickets").deleteMany({ clinicId }, mongoOptions());
    await db("inbox_items").deleteMany({ clinicId }, mongoOptions());
    await db("mail_outbox").deleteMany({ clinicId }, mongoOptions());
    await db("audits").deleteMany({ clinicId }, mongoOptions());
    await db("doctors").deleteMany({ clinicId }, mongoOptions());
    await db("clinics").deleteOne({ _id: clinicId }, mongoOptions());
  });
}

export async function softDeleteDoctor(clinicId: string, doctorId: string) {
  const now = new Date().toISOString();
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
}

export async function softDeleteStaff(clinicId: string, staffId: string) {
  const now = new Date().toISOString();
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
  await db("password_resets").deleteMany({ staffId }, mongoOptions());
  await db("email_verifications").deleteMany({ staffId }, mongoOptions());
  await db("staff").deleteOne({ _id: staffId }, mongoOptions());
}
