import { collection, mongoOptions } from "../db/database.ts";
import type { Role } from "../domain.ts";
import type { StaffRecord } from "../domain.ts";

type StaffDoc = {
  _id: string;
  clinicId: string | null;
  role: Role;
  name: string;
  email: string;
  passwordHash: string;
  tokenVersion?: number;
};

type DoctorLink = { _id: string; staffId: string | null };

async function mapStaff(row: StaffDoc): Promise<StaffRecord> {
  const doctor = await collection<DoctorLink>("doctors").findOne({ staffId: row._id }, mongoOptions());
  return {
    id: row._id,
    clinicId: row.clinicId,
    role: row.role,
    name: row.name,
    email: row.email,
    passwordHash: row.passwordHash,
    tokenVersion: row.tokenVersion ?? 0,
    doctorId: doctor?._id ?? null,
  };
}

export async function findStaffByEmail(email: string): Promise<StaffRecord | undefined> {
  const row = await collection<StaffDoc>("staff").findOne({ emailKey: email.trim().toLowerCase() }, mongoOptions());
  return row ? mapStaff(row) : undefined;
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
      tokenVersion: 0,
    },
    mongoOptions(),
  );
}

export async function rotatePassword(staffId: string, passwordHash: string): Promise<number> {
  await collection<StaffDoc>("staff").updateOne(
    { _id: staffId },
    { $set: { passwordHash }, $inc: { tokenVersion: 1 } },
    mongoOptions(),
  );
  const updated = await findStaffById(staffId);
  return updated?.tokenVersion ?? 1;
}

export async function listClinicStaff(clinicId: string) {
  const rows = await collection<StaffDoc>("staff").find({ clinicId }, mongoOptions()).toArray();
  return rows.map((row) => ({
    id: row._id,
    name: row.name,
    email: row.email,
    role: row.role,
  }));
}

export async function listDirectory() {
  const rows = await collection<StaffDoc>("staff").find({}, mongoOptions()).toArray();
  return rows.map((row) => ({
    id: row._id,
    clinicId: row.clinicId,
    role: row.role,
    name: row.name,
    email: row.email,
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

