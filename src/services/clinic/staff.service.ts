import { randomUUID } from "node:crypto";
import { assertSeatFree } from "../../lib/seat-use.ts";
import { type RoleAccess, type StaffRecord, planLimitsFor } from "../../domain.ts";
import { clinicOf } from "../../lib/access.ts";
import { AppError } from "../../lib/errors.ts";
import { hashPassword, temporaryPassword } from "../../lib/password.ts";
import { writeAudit } from "../../repositories/audit.repository.ts";
import { sendLoginResetEmail } from "../email/mail.service.ts";
import { clinicPasswordError } from "../../lib/validation.ts";
import { findClinicById, updateClinic } from "../../repositories/clinic.repository.ts";
import { findStaffByEmail, findStaffById, insertStaff, listClinicStaff, rotatePassword, setStaffPermissions, softDeleteStaff, updateStaffDetails } from "../../repositories/staff.repository.ts";
import { cleanStaffProfile, type StaffProfile, type StaffProfileInput } from "../../lib/staff-profile.ts";
import { emailProblem, nameProblem } from "../../lib/signup-checks.ts";
import { getClinicToday } from "../../lib/dates.ts";
import { runsDeskAlone } from "./auth.service.ts";
import { PERMISSIONS, ROLE_DEFAULTS, clinicRoleDefaults, effectivePermissions, isPermission, roleDefaults, type Permission } from "../../lib/permissions.ts";
import { forgetCachedLogins } from "../../lib/login-cache.ts";

function assertOwner(staff: StaffRecord) {
  if (staff.role !== "owner") throw new AppError(403, "Only the clinic owner can manage reception logins");
}

/** The same checks as sign-up: a real name and a real, non-throwaway email. */
function checkPerson(name: string, email: string) {
  const nameIssue = nameProblem(name, "person");
  if (nameIssue) throw new AppError(400, nameIssue);
  const emailIssue = emailProblem(email);
  if (emailIssue) throw new AppError(400, emailIssue);
}

/** A reception or collector login of this clinic, with its stored details. */
async function deskLogin(clinicId: string, staffId: string) {
  const person = await findStaffById(staffId);
  if (!person || person.clinicId !== clinicId || person.deletedAt || (person.role !== "receptionist" && person.role !== "collector")) {
    throw new AppError(404, "Login not found");
  }
  const row = (await listClinicStaff(clinicId)).find((entry) => entry.id === person.id);
  return { ...person, profile: row?.profile ?? null };
}

export function createStaffService() {
  return {
    /**
     * Owner-issued temporary password for a doctor or receptionist.
     * Reception cannot email-reset themselves — this is their only recovery path.
     * Doctors may also use forgot-password by email; this is the backup when they cannot.
     */
    async resetLogin(staff: StaffRecord, staffId: string) {
      assertOwner(staff);
      const clinicId = clinicOf(staff);
      const person = await findStaffById(staffId);
      if (!person || person.clinicId !== clinicId || person.deletedAt || (person.role !== "doctor" && person.role !== "receptionist" && person.role !== "collector")) {
        throw new AppError(404, "Login not found");
      }
      const password = temporaryPassword();
      await rotatePassword(person.id, hashPassword(password));
      await writeAudit({ clinicId, actor: staff.id, action: "reset_staff_password", entity: "staff", entityId: person.id });
      const clinic = await findClinicById(clinicId);
      const loginUrl = `${(process.env.CLINIC_APP_URL || "http://localhost:3002").replace(/\/$/, "")}/login`;
      const emailed = await sendLoginResetEmail({
        to: person.email,
        name: person.name,
        clinicName: clinic?.name || "your clinic",
        password,
        loginUrl,
        role: person.role,
      });
      return { ok: true as const, email: person.email, temporaryPassword: password, emailed };
    },
    /** Reception and doctor logins with what each may open, for the owner's Access switches. */
    async access(staff: StaffRecord) {
      assertOwner(staff);
      const people = (await listClinicStaff(clinicOf(staff))).filter((person) => person.role === "receptionist" || person.role === "doctor");
      // A doctor running the clinic alone has the desk's pages too: show the same defaults the API uses.
      const solo = await runsDeskAlone(clinicOf(staff));
      const roleAccess = (await findClinicById(clinicOf(staff)))?.roleAccess ?? null;
      const rows = [];
      for (const person of people) {
        const stored = await findStaffById(person.id);
        if (!stored) continue;
        const full = { ...stored, roleAccess, soloDesk: stored.role === "doctor" && solo };
        rows.push({
          id: person.id,
          name: person.name,
          email: person.email,
          role: person.role as "receptionist" | "doctor",
          doctorId: full.doctorId,
          custom: Array.isArray(full.permissions),
          permissions: effectivePermissions(full) ?? [...PERMISSIONS],
          defaults: roleDefaults(full.role, full.soloDesk, roleAccess) ?? [...PERMISSIONS],
          soloDesk: full.soloDesk,
        });
      }
      return {
        permissions: [...PERMISSIONS],
        logins: rows,
        // Each role's pages in this clinic, ClinicTurn's own list, and whether the owner changed it.
        roles: (["receptionist", "doctor"] as const).map((role) => ({
          role,
          permissions: clinicRoleDefaults(role, roleAccess),
          builtIn: [...ROLE_DEFAULTS[role]],
          custom: Array.isArray(roleAccess?.[role]),
        })),
      };
    },

    /**
     * The owner sets what every reception or doctor login opens by default; null goes back to
     * ClinicTurn's list. Logins the owner changed one by one keep their own list.
     */
    async setRoleAccess(staff: StaffRecord, role: "receptionist" | "doctor", permissions: string[] | null) {
      assertOwner(staff);
      const clinicId = clinicOf(staff);
      const clinic = await findClinicById(clinicId);
      if (!clinic) throw new AppError(404, "Clinic not found");
      let list: Permission[] | null = null;
      if (permissions !== null) {
        const unknown = permissions.filter((key) => !isPermission(key));
        if (unknown.length) throw new AppError(400, `Unknown access: ${unknown.join(", ")}`);
        list = PERMISSIONS.filter((key) => permissions.includes(key));
      }
      const next: RoleAccess = { ...(clinic.roleAccess ?? {}), [role]: list };
      await updateClinic(clinicId, { roleAccess: next });
      // Every signed-in login picks the new defaults up on its next request.
      forgetCachedLogins();
      await writeAudit({ clinicId, actor: staff.id, action: "set_role_access", entity: "clinic", entityId: clinicId });
      return { ok: true as const, role, custom: list !== null, permissions: clinicRoleDefaults(role, next) };
    },

    /** The owner turns pages on or off for one reception or doctor login; null goes back to the defaults. */
    async setPermissions(staff: StaffRecord, staffId: string, permissions: string[] | null) {
      assertOwner(staff);
      const clinicId = clinicOf(staff);
      const person = await findStaffById(staffId);
      if (!person || person.clinicId !== clinicId || person.deletedAt || (person.role !== "receptionist" && person.role !== "doctor")) {
        throw new AppError(404, "Login not found");
      }
      let list: Permission[] | null = null;
      if (permissions !== null) {
        const unknown = permissions.filter((key) => !isPermission(key));
        if (unknown.length) throw new AppError(400, `Unknown access: ${unknown.join(", ")}`);
        // Kept in the fixed order, no repeats.
        list = PERMISSIONS.filter((key) => permissions.includes(key));
      }
      await setStaffPermissions(person.id, list);
      await writeAudit({ clinicId, actor: staff.id, action: "set_staff_permissions", entity: "staff", entityId: person.id });
      const updated = {
        ...(await findStaffById(person.id))!,
        roleAccess: (await findClinicById(clinicId))?.roleAccess ?? null,
        soloDesk: person.role === "doctor" && (await runsDeskAlone(clinicId)),
      };
      return { ok: true as const, id: person.id, custom: list !== null, permissions: effectivePermissions(updated) ?? [...PERMISSIONS] };
    },

    async list(staff: StaffRecord) {
      assertOwner(staff);
      const people = await listClinicStaff(clinicOf(staff));
      return people
        .filter((person) => person.role === "receptionist" || person.role === "collector")
        .map((person) => ({
          id: person.id,
          name: person.name,
          email: person.email,
          role: person.role as "receptionist" | "collector",
          // The owner's own record of this person (this list is owner only).
          profile: person.profile ?? null,
          createdAt: person.createdAt,
        }));
    },

    /** A reception login, or for a lab on Pro, a collector who only sees the home visits it is sent on. */
    async createReceptionist(
      staff: StaffRecord,
      input: { name: string; email: string; password: string; role?: "receptionist" | "collector"; profile?: StaffProfileInput | null },
    ) {
      const role = input.role ?? "receptionist";
      assertOwner(staff);
      const clinicId = clinicOf(staff);
      const clinic = await findClinicById(clinicId);
      if (!clinic) throw new AppError(404, "Clinic not found");
      if (clinic.status && clinic.status !== "active") {
        throw new AppError(403, `Clinic is currently ${clinic.status}. New reception logins are blocked.`);
      }
      const limits = planLimitsFor(clinic);
      if (role === "collector" && clinic.kind !== "lab") throw new AppError(400, "Collector logins are for labs.");
      if (role === "collector" && !limits.allowHomeCollection) throw new AppError(400, "Collector logins come with home collection on Pro.");
      // Seats are shared by all of the owner's branches, with any extra or free seats.
      if (role === "collector") await assertSeatFree(clinicId, "collectors");
      // Solo is one doctor and no reception: growing a team is a plan change, not an extra seat.
      if (role === "receptionist" && clinic.plan === "solo") throw new AppError(400, "Solo has no reception login. Ask for Starter or Pro in Settings → Plan to add reception.");
      if (role === "receptionist") await assertSeatFree(clinicId, "reception");
      // The same rules as the owner's password: a reception login can see every patient.
      const weak = clinicPasswordError(input.password);
      if (weak) throw new AppError(400, weak);
      checkPerson(input.name, input.email);
      const email = input.email.trim().toLowerCase();
      if (await findStaffByEmail(email)) throw new AppError(409, "That email is already used");
      // Reception is someone the clinic employs: their details are needed. A lab collector may add them later.
      if (role === "receptionist" && !input.profile) throw new AppError(400, "Add their mobile number and joining date.");
      const profile: StaffProfile | null = input.profile ? { ...cleanStaffProfile(input.profile, getClinicToday(clinic.timezone || "Asia/Kolkata")), photoUrl: null } : null;
      const id = randomUUID();
      await insertStaff({
        id,
        clinicId,
        role,
        name: input.name.trim(),
        email,
        passwordHash: hashPassword(input.password),
        profile,
      });
      await writeAudit({ clinicId, actor: staff.id, action: "create_staff", entity: "staff", entityId: id });
      return { id, name: input.name.trim(), email, role, profile, createdAt: new Date().toISOString() };
    },

    /** The owner edits a reception or collector login's name, email and details. */
    async updateReceptionist(staff: StaffRecord, staffId: string, input: { name: string; email: string; profile: StaffProfileInput }) {
      assertOwner(staff);
      const clinicId = clinicOf(staff);
      const person = await deskLogin(clinicId, staffId);
      checkPerson(input.name, input.email);
      const email = input.email.trim().toLowerCase();
      const clash = await findStaffByEmail(email);
      if (clash && clash.id !== person.id) throw new AppError(409, "That email is already used");
      const clinic = await findClinicById(clinicId);
      const before = person.profile ?? null;
      const cleaned = cleanStaffProfile(input.profile, getClinicToday(clinic?.timezone || "Asia/Kolkata"), before ? { idProofType: before.idProofType, idProofNumber: before.idProofNumber } : undefined);
      const profile: StaffProfile = { ...cleaned, photoUrl: before?.photoUrl ?? null };
      await updateStaffDetails(person.id, { name: input.name, email, profile });
      await writeAudit({ clinicId, actor: staff.id, action: "update_staff", entity: "staff", entityId: person.id });
      return { id: person.id, name: input.name.trim(), email, role: person.role as "receptionist" | "collector", profile, emailChanged: email !== person.email };
    },

    /** The owner removes a reception or collector login. Past records keep their name; the login stops at once. */
    async removeReceptionist(staff: StaffRecord, staffId: string) {
      assertOwner(staff);
      const clinicId = clinicOf(staff);
      const person = await deskLogin(clinicId, staffId);
      await softDeleteStaff(person.id, new Date().toISOString());
      await writeAudit({ clinicId, actor: staff.id, action: "delete_staff", entity: "staff", entityId: person.id });
      return { ok: true as const };
    },
  };
}
