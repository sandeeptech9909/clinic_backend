import { randomUUID } from "node:crypto";
import { PLAN_LIMITS, type StaffRecord, planLimitsFor } from "../../domain.ts";
import { clinicOf } from "../../lib/access.ts";
import { AppError } from "../../lib/errors.ts";
import { hashPassword, temporaryPassword } from "../../lib/password.ts";
import { writeAudit } from "../../repositories/audit.repository.ts";
import { sendLoginResetEmail } from "../email/mail.service.ts";
import { clinicPasswordError } from "../../lib/validation.ts";
import { findClinicById } from "../../repositories/clinic.repository.ts";
import { findStaffByEmail, findStaffById, insertStaff, listClinicStaff, rotatePassword } from "../../repositories/staff.repository.ts";

function assertOwner(staff: StaffRecord) {
  if (staff.role !== "owner") throw new AppError(403, "Only the clinic owner can manage reception logins");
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
        }));
    },

    /** A reception login, or for a lab on Pro, a collector who only sees the home visits it is sent on. */
    async createReceptionist(staff: StaffRecord, input: { name: string; email: string; password: string; role?: "receptionist" | "collector" }) {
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
      if (role === "collector") {
        const collectors = (await listClinicStaff(clinicId)).filter((person) => person.role === "collector").length;
        if (collectors >= limits.maxCollectors) {
          throw new AppError(400, `Your plan includes ${limits.maxCollectors} collector logins. Move to Enterprise for more.`);
        }
      }
      if (role === "receptionist") {
        const reception = (await listClinicStaff(clinicId)).filter((person) => person.role === "receptionist").length;
        if (reception >= limits.maxReceptionists) {
          throw new AppError(
            400,
            `Your ${limits.label} plan includes ${limits.maxReceptionists} reception login${limits.maxReceptionists === 1 ? "" : "s"}. ${
              clinicPlanUpgradeHint(clinic.plan || "starter")
            }`,
          );
        }
      }
      // The same rules as the owner's password: a reception login can see every patient.
      const weak = clinicPasswordError(input.password);
      if (weak) throw new AppError(400, weak);
      const email = input.email.trim().toLowerCase();
      if (await findStaffByEmail(email)) throw new AppError(409, "That email is already used");
      const id = randomUUID();
      await insertStaff({
        id,
        clinicId,
        role,
        name: input.name.trim(),
        email,
        passwordHash: hashPassword(input.password),
      });
      return { id, name: input.name.trim(), email, role };
    },
  };
}

function clinicPlanUpgradeHint(plan: string) {
  if (plan === "starter") return "Move to Pro for up to 5.";
  if (plan === "pro") return "Move to Enterprise for up to 20.";
  return "Remove one in Team to add another.";
}
