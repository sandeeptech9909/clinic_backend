import type { StaffRecord } from "../domain.ts";
import { AppError } from "./errors.ts";

export function clinicOf(staff: StaffRecord): string {
  if (staff.role === "superadmin" || !staff.clinicId) {
    throw new AppError(403, "A clinic account is required");
  }
  return staff.clinicId;
}
