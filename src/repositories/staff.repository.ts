import { collection, mongoOptions } from "../db/database.ts";
import { forgetCachedLogins } from "../lib/login-cache.ts";
import type { Role } from "../domain.ts";
import type { StaffRecord } from "../domain.ts";
import type { StaffProfile } from "../lib/staff-profile.ts";

type StaffDoc = {
  _id: string;
  clinicId: string | null;
  role: Role;
  name: string;
  email: string;
  passwordHash: string;
  tokenVersion?: number;
  passwordSet?: boolean;
  deletedAt?: string | null;
  /** When the login was made. Older rows have none. */
  createdAt?: string;
  /** Pages the owner gave this login; missing or null uses the role's defaults. */
  permissions?: string[] | null;
  /** Reception details the owner keeps (mobile, address, ID, joining, shift, pay). */
  profile?: StaffProfile | null;
};

type DoctorLink = { _id: string; staffId: string | null };

async function mapStaff(row: StaffDoc): Promise<StaffRecord> {
  const doctor = await collection<DoctorLink>("doctors").findOne({ staffId: row._id, deletedAt: null }, mongoOptions());
  return {
    id: row._id,
    clinicId: row.clinicId,
    role: row.role,
    name: row.name,
    email: row.email,
    passwordHash: row.passwordHash,
    tokenVersion: row.tokenVersion ?? 0,
    passwordSet: row.passwordSet !== false,
    doctorId: doctor?._id ?? null,
    deletedAt: row.deletedAt ?? null,
    permissions: Array.isArray(row.permissions) ? row.permissions : null,
  };
}

/** The owner's choice of pages for a login (null goes back to the role's defaults). Applies at once. */
export async function setStaffPermissions(staffId: string, permissions: string[] | null) {
  forgetCachedLogins(staffId);
  await collection<StaffDoc>("staff").updateOne({ _id: staffId, deletedAt: null }, { $set: { permissions } }, mongoOptions());
}

export async function findStaffByEmail(
  email: string,
  options?: { includeDeleted?: boolean },
): Promise<StaffRecord | undefined> {
  const row = await collection<StaffDoc>("staff").findOne(
    {
      emailKey: email.trim().toLowerCase(),
      ...(options?.includeDeleted ? {} : { deletedAt: null }),
    },
    mongoOptions(),
  );
  return row ? mapStaff(row) : undefined;
}

/** Soft-deleted login still occupying an email — needed to revive or permanently free the address. */
export async function findDeletedStaffByEmail(email: string): Promise<StaffRecord | undefined> {
  const row = await collection<StaffDoc>("staff").findOne(
    { emailKey: email.trim().toLowerCase(), deletedAt: { $ne: null } },
    mongoOptions(),
  );
  return row ? mapStaff(row) : undefined;
}

export async function restoreStaffLogin(staffId: string, input: { name: string; passwordHash: string }) {
  forgetCachedLogins(staffId);
  await collection<StaffDoc>("staff").updateOne(
    { _id: staffId },
    {
      $set: {
        name: input.name.trim(),
        passwordHash: input.passwordHash,
        passwordSet: true,
        deletedAt: null,
      },
      $inc: { tokenVersion: 1 },
    },
    mongoOptions(),
  );
}

export async function findStaffById(id: string): Promise<StaffRecord | undefined> {
  const row = await collection<StaffDoc>("staff").findOne({ _id: id }, mongoOptions());
  return row ? mapStaff(row) : undefined;
}

export async function insertStaff(input: {
  id: string;
  clinicId: string | null;
  role: Role;
  name: string;
  email: string;
  passwordHash: string;
  passwordSet?: boolean;
  profile?: StaffProfile | null;
}) {
  const email = input.email.trim().toLowerCase();
  await collection<StaffDoc & { emailKey: string }>("staff").insertOne(
    {
      _id: input.id,
      clinicId: input.clinicId,
      role: input.role,
      name: input.name.trim(),
      email,
      emailKey: email,
      passwordHash: input.passwordHash,
      // Explicit true/false so doctor logins are never stuck in "registration pending".
      passwordSet: input.passwordSet !== false,
      tokenVersion: 0,
      createdAt: new Date().toISOString(),
      ...(input.profile ? { profile: input.profile } : {}),
    },
    mongoOptions(),
  );
}

export async function softDeleteStaff(staffId: string, deletedAt: string) {
  forgetCachedLogins(staffId);
  const result = await collection<StaffDoc>("staff").updateOne(
    { _id: staffId, deletedAt: null },
    { $set: { deletedAt }, $inc: { tokenVersion: 1 } },
    mongoOptions(),
  );
  return result.matchedCount > 0;
}

export async function rotatePassword(staffId: string, passwordHash: string): Promise<number> {
  forgetCachedLogins(staffId);
  await collection<StaffDoc>("staff").updateOne(
    { _id: staffId },
    { $set: { passwordHash, passwordSet: true }, $inc: { tokenVersion: 1 } },
    mongoOptions(),
  );
  const updated = await findStaffById(staffId);
  return updated?.tokenVersion ?? 1;
}

/** Owner branch switch: point the same login at another clinic in the org. */
export async function setStaffClinicId(staffId: string, clinicId: string) {
  forgetCachedLogins(staffId);
  await collection<StaffDoc>("staff").updateOne(
    { _id: staffId, deletedAt: null },
    { $set: { clinicId } },
    mongoOptions(),
  );
}

export async function listClinicStaff(clinicId: string) {
  const rows = await collection<StaffDoc>("staff").find({ clinicId, deletedAt: null }, mongoOptions()).toArray();
  return rows.map((row) => ({
    id: row._id,
    name: row.name,
    email: row.email,
    role: row.role,
    /** False until an invited or newly registered owner chooses their password. */
    passwordSet: row.passwordSet !== false,
    permissions: Array.isArray(row.permissions) ? row.permissions : null,
    profile: row.profile ?? null,
    createdAt: row.createdAt ?? null,
  }));
}

export async function listDirectory(options?: { includeArchived?: boolean }) {
  const rows = await collection<StaffDoc>("staff")
    .find(options?.includeArchived ? {} : { deletedAt: null }, mongoOptions())
    .toArray();
  return rows.map((row) => ({
    id: row._id,
    clinicId: row.clinicId,
    role: row.role,
    name: row.name,
    email: row.email,
    deletedAt: row.deletedAt ?? null,
    /** False until an invited or newly registered owner chooses their password. */
    passwordSet: row.passwordSet !== false,
    createdAt: row.createdAt ?? null,
  }));
}

export async function listOwners() {
  const rows = await collection<StaffDoc>("staff").find({ role: "owner" }, mongoOptions()).toArray();
  return rows.map((row) => ({
    clinicId: row.clinicId,
    name: row.name,
    email: row.email,
  }));
}


/** The owner's edit of a reception login: name, sign-in email and details. Signs them in again on an email change. */
export async function updateStaffDetails(staffId: string, input: { name: string; email: string; profile: StaffProfile }) {
  forgetCachedLogins(staffId);
  const email = input.email.trim().toLowerCase();
  const before = await collection<StaffDoc>("staff").findOne({ _id: staffId }, mongoOptions());
  await collection<StaffDoc & { emailKey: string }>("staff").updateOne(
    { _id: staffId, deletedAt: null },
    {
      $set: { name: input.name.trim(), email, emailKey: email, profile: input.profile },
      ...(before && before.email !== email ? { $inc: { tokenVersion: 1 } } : {}),
    },
    mongoOptions(),
  );
}

export async function setStaffPhoto(staffId: string, photoUrl: string) {
  const result = await collection<StaffDoc>("staff").updateOne({ _id: staffId, deletedAt: null, profile: { $type: "object" } } as never, { $set: { "profile.photoUrl": photoUrl } } as never, mongoOptions());
  return result.matchedCount > 0;
}
