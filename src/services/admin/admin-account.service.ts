import { randomUUID } from "node:crypto";
import type { StaffRecord } from "../../domain.ts";
import { isDuplicateKey } from "../../db/database.ts";
import { AppError } from "../../lib/errors.ts";
import { hashPassword } from "../../lib/password.ts";
import { findStaffByEmail, insertStaff, listDirectory } from "../../repositories/staff.repository.ts";
import { requireSuperadmin } from "./admin-clinic.service.ts";

export function createAdminAccountService() {
  return {
    async accounts(staff: StaffRecord) {
      requireSuperadmin(staff);
      const directory = await listDirectory();
      return {
        accounts: directory
          .filter((row) => row.role === "superadmin")
          .map((row) => ({ id: row.id, name: row.name, email: row.email })),
      };
    },
    async createSuperadmin(staff: StaffRecord, input: { name: string; email: string; password: string }) {
      requireSuperadmin(staff);
      if (input.password.length < 8) throw new AppError(400, "Password needs at least 8 characters");
      const email = input.email.trim().toLowerCase();
      if (await findStaffByEmail(email)) throw new AppError(409, "That email is already used");
      const id = randomUUID();
      try {
        await insertStaff({
          id,
          clinicId: null,
          role: "superadmin",
          name: input.name,
          email,
          passwordHash: hashPassword(input.password),
        });
      } catch (error) {
        if (isDuplicateKey(error)) throw new AppError(409, "That email is already used");
        throw error;
      }
      return { id, email };
    },
  };
}
